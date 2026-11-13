import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AggregateTradeInput,
  Candle,
  CandleInterval,
  CandleUpdate,
  DataSource,
} from "@contracts/trading";
import { CandleAggregator } from "./candleAggregator";
import { MarketMonitor } from "./marketMonitor";
import type {
  CandleRecoveryCursor,
  CandleRepository,
} from "./candleRepository";
import {
  CandleNotReadyError,
  CandleService,
  type CandleRestClient,
  type CandleServiceOptions,
} from "./candleService";

const T0 = Date.UTC(2026, 0, 1);
const INTERVALS: CandleInterval[] = ["1m", "5m", "15m", "1h", "4h"];
const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
};
const HISTORY_LIMITS = Object.fromEntries(INTERVALS.map(interval => [interval, 3])) as Record<CandleInterval, number>;

interface RangeCall {
  symbol: string;
  interval: CandleInterval;
  startTime: number;
  endTime: number;
  limit?: number;
}

type RangeHandler = (
  symbol: string,
  interval: CandleInterval,
  startTime: number,
  endTime: number,
  limit?: number,
) => Promise<Candle[]>;

function clone<T>(value: T): T {
  return structuredClone(value);
}

class MemoryCandleRepository implements CandleRepository {
  private readonly bars = new Map<string, CandleUpdate[]>();
  private readonly cursors = new Map<string, CandleRecoveryCursor>();
  cursorWrites = 0;
  saveAttempts = 0;
  saveFailures = 0;
  readonly savedUpdates: CandleUpdate[] = [];
  saveGate: Promise<void> | null = null;
  saveWaiting = false;

  private key(source: DataSource, symbol: string, interval: CandleInterval) {
    return `${source}:${symbol}:${interval}`;
  }

  async loadBars(source: DataSource, symbol: string, interval: CandleInterval, limit: number) {
    return clone((this.bars.get(this.key(source, symbol, interval)) ?? []).slice(-limit));
  }

  async saveClosedBars(source: DataSource, symbol: string, interval: CandleInterval, bars: CandleUpdate[]) {
    await this.writeBars(source, symbol, bars.filter(bar => bar.interval === interval));
  }

  async loadCursor(source: DataSource, symbol: string) {
    return clone(this.cursors.get(`${source}:${symbol}`) ?? null);
  }

  async saveCursorAndBars(source: DataSource, symbol: string, cursor: CandleRecoveryCursor, bars: CandleUpdate[]) {
    this.saveAttempts += 1;
    if (this.saveFailures > 0) {
      this.saveFailures -= 1;
      throw new Error("injected candle persistence failure");
    }
    const gate = this.saveGate;
    this.saveGate = null;
    if (gate) {
      this.saveWaiting = true;
      try {
        await gate;
      } finally {
        this.saveWaiting = false;
      }
    }
    this.cursorWrites += 1;
    this.cursors.set(`${source}:${symbol}`, clone(cursor));
    this.savedUpdates.push(...clone(bars));
    await this.writeBars(source, symbol, bars);
  }

  private async writeBars(source: DataSource, symbol: string, updates: CandleUpdate[]) {
    for (const update of updates) {
      const key = this.key(source, symbol, update.interval);
      const byOpenTime = new Map((this.bars.get(key) ?? []).map(bar => [bar.candle.time, bar]));
      byOpenTime.set(update.candle.time, clone(update));
      this.bars.set(key, [...byOpenTime.values()].sort((left, right) => left.candle.time - right.candle.time));
    }
  }
}

class FakeRestClient implements CandleRestClient {
  dataSource: DataSource = "MAINNET";
  sourceGeneration = 7;
  readonly calls: RangeCall[] = [];
  handler: RangeHandler = async (symbol, interval, startTime, endTime) => {
    const rows: Candle[] = [];
    for (let openTime = startTime; openTime + INTERVAL_MS[interval] - 1 <= endTime; openTime += INTERVAL_MS[interval]) {
      rows.push(candle(openTime, interval, this.dataSource === "MAINNET" ? 100 : 200));
    }
    return rows;
  };

  async getCandlesRange(symbol: string, interval: CandleInterval, startTime: number, endTime: number, limit?: number) {
    this.calls.push({ symbol, interval, startTime, endTime, limit });
    return clone(await this.handler(symbol, interval, startTime, endTime, limit));
  }
}

function candleOpenTime(candle: Candle): number {
  return candle.time * 1000;
}

function candle(openTime: number, interval: CandleInterval, price = 100, volume = 1): Candle {
  return {
    time: openTime / 1000,
    closeTime: openTime + INTERVAL_MS[interval] - 1,
    open: price,
    high: price,
    low: price,
    close: price,
    volume,
  };
}

function update(openTime: number, interval: CandleInterval, price = 100, volume = 1): CandleUpdate {
  return {
    symbol: "BTCUSDT",
    interval,
    closed: true,
    synthetic: false,
    candle: candle(openTime, interval, price, volume),
  };
}

function trade(overrides: Partial<AggregateTradeInput> = {}): AggregateTradeInput {
  return {
    source: "MAINNET",
    sourceGeneration: 7,
    symbol: "BTCUSDT",
    aggregateTradeId: 1000,
    tradeTime: T0 + 12 * 3_600_000 + 1000,
    eventTime: T0 + 12 * 3_600_000 + 1001,
    price: 100,
    quantity: 2,
    ...overrides,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const running: CandleService[] = [];
let now = T0 + 12 * 3_600_000 + 30_000;

function setup(options: Partial<CandleServiceOptions> = {}) {
  now = T0 + 12 * 3_600_000 + 30_000;
  const repository = new MemoryCandleRepository();
  const client = new FakeRestClient();
  const service = new CandleService({
    client,
    repository,
    now: () => now,
    historyLimits: HISTORY_LIMITS,
    comparisonTolerance: 1e-8,
    ...options,
  });
  running.push(service);
  return { service, repository, client };
}

async function seedCompleteHistory(repository: MemoryCandleRepository, source: DataSource = "MAINNET") {
  for (const interval of INTERVALS) {
    const latestOpen = Math.floor(now / INTERVAL_MS[interval]) * INTERVAL_MS[interval] - INTERVAL_MS[interval];
    const bars = Array.from({ length: 3 }, (_, index) => update(latestOpen - (2 - index) * INTERVAL_MS[interval], interval));
    await repository.saveClosedBars(source, "BTCUSDT", interval, bars);
  }
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(running.splice(0).map(service => service.stop()));
});

describe("CandleService startup seam", () => {
  it("buffers WS trades before REST, rejects unready reads, and enables signals without replaying stale closes", async () => {
    const { service, client, repository } = setup();
    const gate = deferred();
    const original = client.handler;
    let first = true;
    client.handler = async (...args) => {
      if (first) {
        first = false;
        await gate.promise;
      }
      return original(...args);
    };
    const closed = vi.fn();
    service.onClosed(closed);

    const starting = service.start(["BTCUSDT"], 7);
    await service.ingest(trade());
    await service.ingest(trade());
    await expect(service.getCandles("BTCUSDT", "1m", 3)).rejects.toMatchObject({
      name: "CandleNotReadyError",
      state: "BOOTSTRAPPING",
    });

    gate.resolve();
    await starting;

    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", errorReason: null });
    expect((await service.getCandles("BTCUSDT", "1m", 3)).at(-1)?.volume).toBe(1);
    expect(service.getFormingCandle("BTCUSDT", "1m")?.volume).toBe(2);
    expect(closed).not.toHaveBeenCalled();
    expect((await repository.loadCursor("MAINNET", "BTCUSDT"))?.state).toBe("LIVE_STREAMING");
  });

  it("Task 5 review rapid overlapping starts keep one timer and one current-runtime restore", async () => {
    vi.useFakeTimers();
    const { service, client } = setup();
    const original = client.handler;
    let restores = 0;
    client.handler = async (...args) => {
      if (args[1] === "4h") restores += 1;
      return original(...args);
    };

    const first = service.start(["BTCUSDT"], 7);
    const second = service.start(["BTCUSDT"], 7);
    await Promise.all([first, second]);

    expect(vi.getTimerCount()).toBe(1);
    expect(restores).toBe(1);
    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", sourceGeneration: 7 });
  });

  it("loads durable history before controlled REST and repairs a local/REST seam disagreement", async () => {
    const { service, repository, client } = setup();
    await seedCompleteHistory(repository);
    const wrong = update(Math.floor(now / 60_000) * 60_000 - 60_000, "1m", 999);
    await repository.saveClosedBars("MAINNET", "BTCUSDT", "1m", [wrong]);

    await expect(service.start(["BTCUSDT"], 7)).resolves.toBeDefined();

    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect((await service.getCandles("BTCUSDT", "1m", 3)).at(-1)?.close).toBe(100);
    expect(client.calls.some(call => call.interval === "1m")).toBe(true);
  });

  it("fails closed after stop instead of returning stale history", async () => {
    const { service } = setup();
    await service.start(["BTCUSDT"], 7);
    await service.stop();

    expect(service.getHealth("BTCUSDT").state).toBe("STOPPED");
    await expect(service.getCandles("BTCUSDT", "1m", 3)).rejects.toMatchObject({ state: "STOPPED" });
  });
});

describe("CandleService live close and recovery", () => {
  it("closes and persists from wall-clock trades without steady-state K-line REST", async () => {
    const { service, client, repository } = setup();
    await service.start(["BTCUSDT"], 7);
    const closed = vi.fn();
    service.onClosed(closed);
    await service.ingest(trade());
    const restCalls = client.calls.length;

    now += 60_000;
    await service.ingest(trade({
      aggregateTradeId: 1001,
      tradeTime: trade().tradeTime + 60_000,
      eventTime: trade().eventTime + 60_000,
    }));

    expect(client.calls).toHaveLength(restCalls);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(closed.mock.calls[0][0]).toMatchObject({ interval: "1m", closed: true, synthetic: false });
    expect((await repository.loadBars("MAINNET", "BTCUSDT", "1m", 4)).at(-1)?.candle.volume).toBe(2);
  });

  it("uses only the missing range after reconnect and blocks reads while recovery is pending", async () => {
    const { service, client } = setup();
    await service.start(["BTCUSDT"], 7);
    now += 120_000;
    const gate = deferred();
    const original = client.handler;
    let blocked = true;
    client.handler = async (...args) => {
      if (blocked && args[1] === "1m") await gate.promise;
      return original(...args);
    };

    const recovering = service.handleReconnect("BTCUSDT");
    await vi.waitFor(() => expect(service.getHealth("BTCUSDT").state).toBe("RECOVERING"));
    await expect(service.getCandles("BTCUSDT", "1m", 3)).rejects.toMatchObject({ state: "RECOVERING" });
    blocked = false;
    gate.resolve();
    await recovering;

    const recovery = client.calls.filter(call => call.interval === "1m").at(-1)!;
    expect(recovery.startTime).toBe(T0 + 12 * 3_600_000);
    expect(recovery.endTime).toBe(T0 + 12 * 3_600_000 + 119_999);
    expect((await service.getCandles("BTCUSDT", "1m", 3)).map(bar => bar.time)).toEqual([
      (T0 + 11 * 3_600_000 + 59 * 60_000) / 1000,
      (T0 + 12 * 3_600_000) / 1000,
      (T0 + 12 * 3_600_000 + 60_000) / 1000,
    ]);
  });

  it("does not rewrite a closed bar for a late trade before controlled REST recovery", async () => {
    const { service, client } = setup();
    await service.start(["BTCUSDT"], 7);
    const gate = deferred();
    const original = client.handler;
    client.handler = async (...args) => {
      if (args[1] === "1m") await gate.promise;
      return original(...args);
    };

    const recovering = service.ingest(trade({
      aggregateTradeId: 999,
      tradeTime: T0 + 11 * 3_600_000 + 59 * 60_000 + 1000,
      eventTime: now,
      price: 500,
    }));
    await vi.waitFor(() => expect(service.getHealth("BTCUSDT").state).toBe("RECOVERING"));
    await expect(service.getCandles("BTCUSDT", "1m", 3)).rejects.toMatchObject({ state: "RECOVERING" });

    gate.resolve();
    await recovering;
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect((await service.getCandles("BTCUSDT", "1m", 3)).at(-1)?.close).toBe(100);
  });

  it("treats event-time regression as a sequence anomaly and recovers the affected symbol", async () => {
    const { service } = setup();
    await service.start(["BTCUSDT"], 7);
    await service.ingest(trade());

    await service.ingest(trade({
      aggregateTradeId: 1001,
      tradeTime: trade().tradeTime + 1000,
      eventTime: trade().eventTime - 1,
    }));

    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", recoveryCount: 1 });
  });
});

describe("CandleService exact empty intervals", () => {
  it("persists SYNTHETIC_EMPTY only after exact empty proof and valid neighboring history", async () => {
    const { service, client, repository } = setup();
    const emptyOpen = T0 + 11 * 3_600_000 + 58 * 60_000;
    const original = client.handler;
    client.handler = async (symbol, interval, startTime, endTime, limit) => {
      const rows = await original(symbol, interval, startTime, endTime, limit);
      return rows.filter(bar => !(interval === "1m" && bar.time === emptyOpen / 1000));
    };
    const closed = vi.fn();
    service.onClosed(closed);

    await service.start(["BTCUSDT"], 7);

    const bars = await repository.loadBars("MAINNET", "BTCUSDT", "1m", 3);
    expect(bars.map(bar => bar.synthetic)).toEqual([false, true, false]);
    expect(bars[1].candle).toEqual(candle(emptyOpen, "1m", 100, 0));
    expect(client.calls).toContainEqual({
      symbol: "BTCUSDT", interval: "1m", startTime: emptyOpen, endTime: emptyOpen + 59_999, limit: undefined,
    });
    expect(closed).not.toHaveBeenCalled();
  });

  it("remains RECOVERING when the latest empty interval has no verified next neighbor", async () => {
    const { service, client, repository } = setup();
    const emptyOpen = T0 + 11 * 3_600_000 + 59 * 60_000;
    const original = client.handler;
    client.handler = async (symbol, interval, startTime, endTime, limit) => {
      const rows = await original(symbol, interval, startTime, endTime, limit);
      return rows.filter(bar => !(interval === "1m" && bar.time === emptyOpen / 1000));
    };

    await expect(service.start(["BTCUSDT"], 7)).resolves.toBeDefined();

    expect(service.getHealth("BTCUSDT").state).toBe("RECOVERING");
    expect(service.getHealth("BTCUSDT").errorReason).toMatch(/empty/i);
    expect((await repository.loadBars("MAINNET", "BTCUSDT", "1m", 3)).some(bar => bar.synthetic)).toBe(false);
  });
});

describe("CandleService historical REST parity", () => {
  async function startAggregatedHistory() {
    const fixture = setup();
    const aggregator = new CandleAggregator("MAINNET", 7);
    for (let index = 0; index < 3; index += 1) {
      aggregator.apply(trade({
        aggregateTradeId: 100 + index,
        tradeTime: T0 + 11 * 3_600_000 + (57 + index) * 60_000 + 1000,
        eventTime: T0 + 11 * 3_600_000 + (57 + index) * 60_000 + 1001,
        quantity: 0.5,
      }));
    }
    const closed = aggregator.closeDue(T0 + 12 * 3_600_000).filter(bar => bar.interval === "1m");
    await fixture.repository.saveClosedBars("MAINNET", "BTCUSDT", "1m", closed);
    for (const interval of INTERVALS.filter(value => value !== "1m")) {
      const latestOpen = Math.floor(now / INTERVAL_MS[interval]) * INTERVAL_MS[interval] - INTERVAL_MS[interval];
      await fixture.repository.saveClosedBars("MAINNET", "BTCUSDT", interval,
        Array.from({ length: 3 }, (_, index) => update(latestOpen - (2 - index) * INTERVAL_MS[interval], interval)));
    }
    fixture.client.handler = async (symbol, interval, startTime, endTime) => {
      const rows: Candle[] = [];
      for (let openTime = startTime; openTime + INTERVAL_MS[interval] - 1 <= endTime; openTime += INTERVAL_MS[interval]) {
        rows.push(candle(openTime, interval, 100, interval === "1m" ? 0.5 : 1));
      }
      return rows;
    };
    await fixture.service.start(["BTCUSDT"], 7);
    return fixture;
  }

  it("accepts a three-bar aggregated/REST window within explicit 1e-8 relative tolerance", async () => {
    const { service, client } = await startAggregatedHistory();
    const original = client.handler;
    client.handler = async (...args) => (await original(...args)).map(bar => ({
      ...bar,
      open: bar.open + 5e-9,
      high: bar.high + 5e-9,
      low: bar.low + 5e-9,
      close: bar.close + 5e-9,
      volume: bar.volume - 5e-9,
    }));
    const startTime = T0 + 11 * 3_600_000 + 57 * 60_000;
    const endTime = T0 + 12 * 3_600_000 - 1;

    await expect(service.reconcile("BTCUSDT", "1m", startTime, endTime)).resolves.toBeUndefined();

    expect(client.calls.at(-1)).toMatchObject({ interval: "1m", startTime, endTime });
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
  });

  it("repairs a historical-window mismatch from authoritative REST and reopens only after verification", async () => {
    const { service, client } = await startAggregatedHistory();
    const original = client.handler;
    client.handler = async (...args) => (await original(...args)).map((bar, index) => ({
      ...bar,
      high: index === 1 ? bar.high + 0.001 : bar.high,
    }));

    await expect(service.reconcile(
      "BTCUSDT", "1m", T0 + 11 * 3_600_000 + 57 * 60_000, T0 + 12 * 3_600_000 - 1,
    )).resolves.toBeUndefined();

    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect((await service.getCandles("BTCUSDT", "1m", 3))[1].high).toBeGreaterThan(100);
  });
});

describe("CandleService source generation", () => {
  it("isolates a source switch and ignores a trade from the old generation without corrupting valid state", async () => {
    const { service, client } = setup();
    await service.start(["BTCUSDT"], 7);
    client.dataSource = "TESTNET";
    client.sourceGeneration = 8;
    await service.start(["BTCUSDT"], 8);

    expect((await service.getCandles("BTCUSDT", "1m", 1))[0].close).toBe(200);
    await expect(service.ingest(trade())).rejects.toThrow(/source|generation/i);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect((await service.getCandles("BTCUSDT", "1m", 1))[0].close).toBe(200);
  });
});

describe("CandleService review failure atomicity", () => {
  it("reports timer persistence rejection, blocks partial reads, and recovers without replaying the close", async () => {
    const { service, repository } = setup({ closeCheckIntervalMs: 5 });
    await service.start(["BTCUSDT"], 7);
    const closed = vi.fn();
    service.onClosed(closed);
    await service.ingest(trade());
    repository.saveFailures = 1;

    now += 60_000;
    await vi.waitFor(() => expect(service.getHealth("BTCUSDT").state).toBe("RECOVERING"));

    expect(service.getHealth("BTCUSDT").errorReason).toMatch(/injected candle persistence failure/);
    await expect(service.getCandles("BTCUSDT", "1m", 4)).rejects.toMatchObject({ state: "RECOVERING" });
    expect(closed).not.toHaveBeenCalled();
    expect((await repository.loadBars("MAINNET", "BTCUSDT", "1m", 4)).at(-1)?.candle.volume).toBe(1);

    now += 5_000;
    await service.handleReconnect("BTCUSDT");
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(closed).not.toHaveBeenCalled();
    expect((await service.getCandles("BTCUSDT", "1m", 4)).at(-1)?.volume).toBe(1);
  });

  it("serializes reconnect behind bootstrap without a concurrent or stale restore", async () => {
    const { service, client } = setup();
    const gate = deferred();
    const original = client.handler;
    let activeRestores = 0;
    let maximumActiveRestores = 0;
    let first = true;
    client.handler = async (...args) => {
      activeRestores += 1;
      maximumActiveRestores = Math.max(maximumActiveRestores, activeRestores);
      try {
        if (first) {
          first = false;
          await gate.promise;
        }
        return await original(...args);
      } finally {
        activeRestores -= 1;
      }
    };
    const closed = vi.fn();
    service.onClosed(closed);

    const starting = service.start(["BTCUSDT"], 7);
    await vi.waitFor(() => expect(client.calls).toHaveLength(1));
    const reconnecting = service.handleReconnect("BTCUSDT");
    await service.ingest(trade());
    gate.resolve();
    await Promise.all([starting, reconnecting]);

    expect(maximumActiveRestores).toBe(1);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(service.getFormingCandle("BTCUSDT", "1m")?.volume).toBe(2);
    expect(closed).not.toHaveBeenCalled();
  });

  it("drains an in-flight close on stop without publishing stale events or deadlocking restart", async () => {
    const { service, client, repository } = setup();
    await service.start(["BTCUSDT"], 7);
    const closed = vi.fn();
    service.onClosed(closed);
    await service.ingest(trade());
    const gate = deferred();
    repository.saveGate = gate.promise;
    now += 60_000;

    const closing = service.ingest(trade({
      aggregateTradeId: 1001,
      tradeTime: trade().tradeTime + 60_000,
      eventTime: trade().eventTime + 60_000,
    }));
    await vi.waitFor(() => expect(repository.saveWaiting).toBe(true));
    const stopping = service.stop();
    gate.resolve();

    await expect(closing).rejects.toMatchObject({ state: "STOPPED" });
    await stopping;
    expect(closed).not.toHaveBeenCalled();
    await expect(service.getCandles("BTCUSDT", "1m", 4)).rejects.toMatchObject({ state: "STOPPED" });

    const original = client.handler;
    client.handler = async (...args) => (await original(...args)).map(bar =>
      args[1] === "1m" && bar.time === (T0 + 12 * 3_600_000) / 1000 ? { ...bar, volume: 2 } : bar
    );
    await service.start(["BTCUSDT"], 7);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(closed).not.toHaveBeenCalled();
  });

  it("applies event-time sequence checks to buffered replay and never goes live with partial forming candles", async () => {
    const { service, client } = setup();
    const gate = deferred();
    const original = client.handler;
    let first = true;
    client.handler = async (...args) => {
      if (first) {
        first = false;
        await gate.promise;
      }
      return original(...args);
    };
    const starting = service.start(["BTCUSDT"], 7);
    await service.ingest(trade());
    await service.ingest(trade({
      aggregateTradeId: 1001,
      tradeTime: trade().tradeTime + 1000,
      eventTime: trade().eventTime - 1,
      quantity: 4,
    }));
    gate.resolve();

    await expect(starting).resolves.toBeDefined();
    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "RECOVERING", bufferedTrades: 2 });
    await expect(service.getCandles("BTCUSDT", "1m", 3)).rejects.toMatchObject({ state: "RECOVERING" });
    now += 5_000;
    await expect(service.handleReconnect("BTCUSDT")).rejects.toThrow(/event time regressed/i);
    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "RECOVERING", bufferedTrades: 2 });
  });

  it("retains buffered inputs after a failed replay commit and deduplicates the complete retry", async () => {
    const { service, client, repository } = setup();
    const gate = deferred();
    const original = client.handler;
    let first = true;
    client.handler = async (...args) => {
      if (first) {
        first = false;
        await gate.promise;
      }
      return original(...args);
    };
    const closed = vi.fn();
    service.onClosed(closed);
    const starting = service.start(["BTCUSDT"], 7);
    await service.ingest(trade());
    await service.ingest(trade({
      aggregateTradeId: 1001,
      tradeTime: trade().tradeTime + 1000,
      eventTime: trade().eventTime + 1000,
      quantity: 4,
    }));
    repository.saveFailures = 1;
    gate.resolve();

    await expect(starting).resolves.toBeDefined();
    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "RECOVERING", bufferedTrades: 2 });
    expect(service.getHealth("BTCUSDT").errorReason).toMatch(/injected candle persistence failure/);
    await expect(service.getCandles("BTCUSDT", "1m", 3)).rejects.toMatchObject({ state: "RECOVERING" });

    now += 5_000;
    await service.handleReconnect("BTCUSDT");
    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", bufferedTrades: 0 });
    expect(service.getFormingCandle("BTCUSDT", "1m")?.volume).toBe(6);
    expect(closed).not.toHaveBeenCalled();
  });

  it("settles every listener and records consumer failure without automatic candle REST recovery", async () => {
    const { service, client } = setup({ closeCheckIntervalMs: 5 });
    await service.start(["BTCUSDT"], 7);
    const first = vi.fn();
    const third = vi.fn();
    service.onClosed(first);
    service.onClosed(() => { throw new Error("listener exploded"); });
    service.onClosed(third);
    await service.ingest(trade());
    const callsBeforeClose = client.calls.length;
    now += 60_000;

    await expect(service.ingest(trade({
      aggregateTradeId: 1001,
      tradeTime: trade().tradeTime + 60_000,
      eventTime: trade().eventTime + 60_000,
    }))).rejects.toThrow(/closed listener/i);

    expect(first).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledTimes(1);
    expect(service.getHealth("BTCUSDT")).toMatchObject({
      state: "LIVE_STREAMING",
      errorReason: null,
      consumerError: expect.stringMatching(/closed listener.*1 failed/i),
    });
    expect((await service.getCandles("BTCUSDT", "1m", 4)).at(-1)?.volume).toBe(2);

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(client.calls).toHaveLength(callsBeforeClose);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(first).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledTimes(1);
  });
});

describe("CandleService re-review lifecycle regressions", () => {
  it("keeps the committed event-time watermark when nested replay rejects a newly appended regression", async () => {
    const { service, repository } = setup();
    const gate = deferred();
    const starting = service.start(["BTCUSDT"], 7);
    await service.ingest(trade());
    repository.saveGate = gate.promise;
    await vi.waitFor(() => expect(repository.saveWaiting).toBe(true));
    await service.ingest(trade({
      aggregateTradeId: 1001,
      tradeTime: trade().tradeTime + 1000,
      eventTime: trade().eventTime - 1,
      quantity: 4,
    }));
    gate.resolve();

    await expect(starting).resolves.toBeDefined();
    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "RECOVERING", bufferedTrades: 1 });

    now += 5_000;
    await expect(service.handleReconnect("BTCUSDT")).rejects.toThrow(/event time regressed/i);
    expect(service.getHealth("BTCUSDT")).toMatchObject({
      state: "RECOVERING",
      bufferedTrades: 1,
      lastTradeTime: trade().tradeTime,
    });
    await expect(service.getCandles("BTCUSDT", "1m", 3)).rejects.toMatchObject({ state: "RECOVERING" });
  });

  it("lets a listener stop without deadlock and restarts without stale close publication", async () => {
    const { service, client } = setup();
    let completed = false;
    try {
      await service.start(["BTCUSDT"], 7);
      const closed = vi.fn();
      service.onClosed(async () => {
        closed();
        await service.stop();
      });
      await service.ingest(trade());
      now += 60_000;

      const closing = service.ingest(trade({
        aggregateTradeId: 1001,
        tradeTime: trade().tradeTime + 60_000,
        eventTime: trade().eventTime + 60_000,
      }));
      const outcome = await Promise.race([
        closing.then(
          () => "resolved" as const,
          error => error instanceof Error ? error : new Error(String(error)),
        ),
        new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 100)),
      ]);

      expect(outcome).toBeInstanceOf(CandleNotReadyError);
      expect(outcome).toMatchObject({ state: "STOPPED" });
      expect(closed).toHaveBeenCalledTimes(1);

      const original = client.handler;
      client.handler = async (...args) => (await original(...args)).map(bar =>
        args[1] === "1m" && bar.time === (T0 + 12 * 3_600_000) / 1000 ? { ...bar, volume: 2 } : bar
      );
      await service.start(["BTCUSDT"], 7);
      expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
      expect(closed).toHaveBeenCalledTimes(1);
      completed = true;
    } finally {
      if (!completed) {
        const index = running.indexOf(service);
        if (index >= 0) running.splice(index, 1);
      }
    }
  });
});

describe("CandleService shutdown async context", () => {
  it("drains listener self-stop with queued same-symbol work without deadlock or stale publication", async () => {
    const { service, client } = setup();
    let completed = false;
    try {
      await service.start(["BTCUSDT"], 7);
      const closed = vi.fn();
      const listenerStarted = deferred();
      const allowStop = deferred();
      service.onClosed(async () => {
        closed();
        listenerStarted.resolve();
        await allowStop.promise;
        await service.stop();
      });
      await service.ingest(trade());
      now += 60_000;

      const closing = service.ingest(trade({
        aggregateTradeId: 1001,
        tradeTime: trade().tradeTime + 60_000,
        eventTime: trade().eventTime + 60_000,
      }));
      await listenerStarted.promise;
      const queued = service.ingest(trade({
        aggregateTradeId: 1002,
        tradeTime: trade().tradeTime + 61_000,
        eventTime: trade().eventTime + 61_000,
      }));
      allowStop.resolve();
      const outcome = await Promise.race([
        Promise.allSettled([closing, queued]),
        new Promise<"timeout">(resolve => setTimeout(() => resolve("timeout"), 100)),
      ]);
      if (outcome === "timeout") throw new Error("listener self-stop deadlocked behind queued same-symbol work");

      for (const result of outcome) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect(result.reason).toMatchObject({ state: "STOPPED" });
      }
      expect(closed).toHaveBeenCalledTimes(1);

      const original = client.handler;
      client.handler = async (...args) => (await original(...args)).map(bar =>
        args[1] === "1m" && bar.time === (T0 + 12 * 3_600_000) / 1000 ? { ...bar, volume: 2 } : bar
      );
      await service.start(["BTCUSDT"], 7);
      expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
      expect(closed).toHaveBeenCalledTimes(1);
      completed = true;
    } finally {
      if (!completed) {
        const index = running.indexOf(service);
        if (index >= 0) running.splice(index, 1);
      }
    }
  });

  it("keeps external stop and restart pending until the active listener completes", async () => {
    const { service, client } = setup();
    await service.start(["BTCUSDT"], 7);
    const closed = vi.fn();
    const listenerStarted = deferred();
    const finishListener = deferred();
    service.onClosed(async () => {
      closed();
      listenerStarted.resolve();
      await finishListener.promise;
    });
    await service.ingest(trade());
    now += 60_000;

    const closing = service.ingest(trade({
      aggregateTradeId: 1001,
      tradeTime: trade().tradeTime + 60_000,
      eventTime: trade().eventTime + 60_000,
    }));
    await listenerStarted.promise;
    let stopSettled = false;
    let restarted = false;
    const stopping = service.stop().then(() => { stopSettled = true; });
    const original = client.handler;
    client.handler = async (...args) => (await original(...args)).map(bar =>
      args[1] === "1m" && bar.time === (T0 + 12 * 3_600_000) / 1000 ? { ...bar, volume: 2 } : bar
    );
    const restarting = (async () => {
      await stopping;
      await service.start(["BTCUSDT"], 7);
      restarted = true;
    })();

    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(stopSettled).toBe(false);
      expect(restarted).toBe(false);
    } finally {
      finishListener.resolve();
      await Promise.allSettled([closing, stopping, restarting]);
    }

    await expect(closing).rejects.toMatchObject({ state: "STOPPED" });
    await restarting;
    expect(stopSettled).toBe(true);
    expect(restarted).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
  });
});

describe("CandleService final review regressions", () => {
  it("never persists or emits a restart-reconstructed partial 5M close without exact REST parity", async () => {
    const { service, client, repository } = setup({ closeCheckIntervalMs: 5 });
    now = T0 + 12 * 3_600_000 + 120_000;
    const gate = deferred();
    const original = client.handler;
    let first = true;
    client.handler = async (...args) => {
      if (first) {
        first = false;
        await gate.promise;
      }
      return original(...args);
    };
    const closed = vi.fn();
    service.onClosed(closed);

    const starting = service.start(["BTCUSDT"], 7);
    await service.ingest(trade({
      aggregateTradeId: 2000,
      tradeTime: T0 + 12 * 3_600_000 + 150_000,
      eventTime: T0 + 12 * 3_600_000 + 150_001,
      price: 500,
      quantity: 9,
    }));
    gate.resolve();
    await starting;
    now = T0 + 12 * 3_600_000 + 330_000;
    await service.ingest(trade({
      aggregateTradeId: 2001,
      tradeTime: T0 + 12 * 3_600_000 + 301_000,
      eventTime: T0 + 12 * 3_600_000 + 301_001,
      price: 101,
    }));

    const fiveMinute = await repository.loadBars("MAINNET", "BTCUSDT", "5m", 4);
    expect(fiveMinute.at(-1)?.candle).toMatchObject({ close: 100, volume: 1 });
    expect(fiveMinute.some(bar => bar.candle.close === 500 || bar.candle.volume === 9)).toBe(false);
    expect(closed.mock.calls.filter(([update]) => update.interval === "5m" && update.candle.close === 500)).toHaveLength(0);
  });

  it("corrects a previously persisted mismatch from authoritative REST and verifies it before going live", async () => {
    const { service, repository, client } = setup();
    await seedCompleteHistory(repository);
    const wrong = update(Math.floor(now / 60_000) * 60_000 - 60_000, "1m", 999);
    await repository.saveClosedBars("MAINNET", "BTCUSDT", "1m", [wrong]);

    await expect(service.start(["BTCUSDT"], 7)).resolves.toBeDefined();

    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect((await service.getCandles("BTCUSDT", "1m", 3)).at(-1)?.close).toBe(100);
    expect((await repository.loadBars("MAINNET", "BTCUSDT", "1m", 3)).at(-1)?.candle.close).toBe(100);
    expect(client.calls.filter(call => call.interval === "1m").length).toBeGreaterThanOrEqual(2);
  });

  it("retries recovery after the actual cooldown expires without a reconnect", async () => {
    vi.useFakeTimers();
    const { service, client } = setup({ closeCheckIntervalMs: 10 });
    await service.start(["BTCUSDT"], 7);
    const original = client.handler;
    let cooldownFailures = 0;
    client.handler = async (...args) => {
      if (cooldownFailures === 0) {
        cooldownFailures += 1;
        const { BinanceCooldownError } = await import("./binanceRequestBudget");
        throw new BinanceCooldownError("MAINNET", { blockedUntil: now + 5_000, reason: "HTTP 429" });
      }
      return original(...args);
    };

    await expect(service.handleReconnect("BTCUSDT")).rejects.toMatchObject({ name: "BinanceCooldownError" });
    expect(service.getHealth("BTCUSDT").state).toBe("RECOVERING");
    const callsAfterFailure = client.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(client.calls.length).toBe(callsAfterFailure);

    now += 5_000;
    await vi.advanceTimersByTimeAsync(20);

    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(client.calls.length).toBeGreaterThan(callsAfterFailure);
  });

  it("ignores stale and invalid trades without degrading valid live state", async () => {
    const { service } = setup();
    await service.start(["BTCUSDT"], 7);
    await service.ingest(trade());

    await expect(service.ingest(trade({ aggregateTradeId: 1002, price: Number.NaN }))).rejects.toThrow(/invalid/i);
    await expect(service.ingest(trade({ sourceGeneration: 6, aggregateTradeId: 1001 }))).rejects.toThrow(/source|generation/i);

    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", recoveryCount: 0 });
    expect(service.getFormingCandle("BTCUSDT", "1m")?.volume).toBe(2);
  });

  it("bounds recovery buffering and isolates per-symbol startup failures", async () => {
    const { service, client } = setup({ maxBufferedTrades: 2 } as Partial<CandleServiceOptions>);
    const original = client.handler;
    client.handler = async (symbol, ...args) => {
      if (symbol === "ETHUSDT") throw new Error("ETH startup failed");
      return original(symbol, ...args);
    };

    await expect(service.start(["BTCUSDT", "ETHUSDT"], 7)).resolves.toBeDefined();
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(service.getHealth("ETHUSDT").state).toBe("RECOVERING");

    const gate = deferred();
    client.handler = async (symbol, ...args) => {
      if (symbol === "BTCUSDT") await gate.promise;
      return original(symbol, ...args);
    };
    const recovering = service.handleReconnect("BTCUSDT");
    await service.ingest(trade({ aggregateTradeId: 3001 }));
    await service.ingest(trade({ aggregateTradeId: 3002, tradeTime: trade().tradeTime + 1, eventTime: trade().eventTime + 1 }));
    await service.ingest(trade({ aggregateTradeId: 3003, tradeTime: trade().tradeTime + 2, eventTime: trade().eventTime + 2 }));
    expect(service.getHealth("BTCUSDT").bufferedTrades).toBeLessThanOrEqual(2);
    gate.resolve();
    await recovering;
  });

  it("adds and removes only changed candle runtimes without rebuilding unchanged history", async () => {
    const { service, client } = setup();
    await service.start(["BTCUSDT", "ETHUSDT"], 7);
    const unchangedCalls = client.calls.filter(call => call.symbol !== "SOLUSDT").length;

    await service.start(["BTCUSDT", "ETHUSDT", "SOLUSDT"], 7);
    expect(client.calls.filter(call => call.symbol !== "SOLUSDT")).toHaveLength(unchangedCalls);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(service.getHealth("ETHUSDT").state).toBe("LIVE_STREAMING");

    const callsBeforeRemoval = client.calls.length;
    await service.start(["BTCUSDT", "SOLUSDT"], 7);
    expect(service.getHealth("ETHUSDT").state).toBe("STOPPED");
    expect(client.calls.length).toBe(callsBeforeRemoval);
  });

  it("never persists or emits a mid-forming overflow suffix as an authoritative close", async () => {
    const { service, client, repository } = setup({ maxBufferedTrades: 2, closeCheckIntervalMs: 5 });
    await service.start(["BTCUSDT"], 7);
    const closed = vi.fn();
    service.onClosed(closed);
    await service.ingest(trade({ aggregateTradeId: 4000, price: 500, quantity: 9 }));
    const gate = deferred();
    const original = client.handler;
    let blocked = true;
    client.handler = async (...args) => {
      if (blocked) await gate.promise;
      return original(...args);
    };

    const recovering = service.handleReconnect("BTCUSDT");
    for (let index = 1; index <= 3; index += 1) {
      await service.ingest(trade({
        aggregateTradeId: 4000 + index,
        tradeTime: trade().tradeTime + index * 1000,
        eventTime: trade().eventTime + index * 1000,
        price: 500 + index,
        quantity: 1,
      }));
    }
    blocked = false;
    gate.resolve();
    await recovering;
    expect(service.getFormingCandle("BTCUSDT", "5m")).toBeNull();
    now += 300_000;
    await service.ingest(trade({
      aggregateTradeId: 4004,
      tradeTime: trade().tradeTime + 300_000,
      eventTime: trade().eventTime + 300_000,
    }));

    const overflowOpen = trade().tradeTime;
    expect(repository.savedUpdates.filter(update => update.interval === "5m"
      && candleOpenTime(update.candle) === overflowOpen && update.candle.volume >= 9)).toEqual([]);
    expect(closed.mock.calls.filter(([update]) => update.interval === "5m"
      && candleOpenTime(update.candle) === overflowOpen && update.candle.volume >= 9)).toEqual([]);
  });

  it("retains the original targeted repair range across a failed scheduled retry", async () => {
    vi.useFakeTimers();
    const { service, client } = setup({ closeCheckIntervalMs: 10 });
    await service.start(["BTCUSDT"], 7);
    const target = T0 + 12 * 3_600_000 - 120_000;
    const original = client.handler;
    let attempts = 0;
    client.handler = async (...args) => {
      if (args[1] === "1m") {
        attempts += 1;
        const rows = await original(...args);
        if (attempts <= 2) return rows.map(bar => candleOpenTime(bar) === target ? { ...bar, high: 999 } : bar);
        if (attempts === 3) throw new Error("targeted repair verification failed");
        return rows;
      }
      return original(...args);
    };

    await expect(service.reconcile("BTCUSDT", "1m", target, T0 + 12 * 3_600_000 - 1))
      .rejects.toThrow(/targeted repair verification failed/);
    const callsAfterFailure = client.calls.length;
    now += 5_000;
    await vi.advanceTimersByTimeAsync(20);

    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(client.calls.slice(callsAfterFailure).some(call => call.interval === "1m" && call.startTime === target)).toBe(true);
  });

  it("never shortens an existing recovery cooldown when the buffer overflows", async () => {
    vi.useFakeTimers();
    const { service, client } = setup({ closeCheckIntervalMs: 10, maxBufferedTrades: 1 });
    await service.start(["BTCUSDT"], 7);
    const original = client.handler;
    let cooling = true;
    client.handler = async (...args) => {
      if (cooling) {
        cooling = false;
        const { BinanceCooldownError } = await import("./binanceRequestBudget");
        throw new BinanceCooldownError("MAINNET", { blockedUntil: now + 5_000, reason: "HTTP 418" });
      }
      return original(...args);
    };
    await expect(service.handleReconnect("BTCUSDT")).rejects.toMatchObject({ name: "BinanceCooldownError" });
    const callsAfterFailure = client.calls.length;

    await service.ingest(trade({ aggregateTradeId: 5001 }));
    await service.ingest(trade({ aggregateTradeId: 5002 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(client.calls.length).toBe(callsAfterFailure);

    now += 5_000;
    await vi.advanceTimersByTimeAsync(20);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(client.calls.length).toBeGreaterThan(callsAfterFailure);
  });

  it("combined-group removal never accelerates a survivor's active 418 recovery", async () => {
    vi.useFakeTimers();
    const { service, client } = setup({ closeCheckIntervalMs: 10 });
    await service.start(["BTCUSDT", "ETHUSDT"], 7);
    const sockets: { url: string; closed: boolean }[] = [];
    const monitor = new MarketMonitor({
      client: client as never,
      candleService: service,
      now: () => now,
      maxStreamsPerConnection: 6,
      restPollIntervalMs: 0,
      webSocketFactory: url => {
        const listeners = new Map<string, ((event: unknown) => void)[]>();
        const socket = {
          url,
          closed: false,
          addEventListener(type: string, listener: (event: unknown) => void) {
            listeners.set(type, [...(listeners.get(type) ?? []), listener]);
          },
          close() { socket.closed = true; },
        };
        sockets.push(socket);
        return socket;
      },
    });
    monitor.start(["BTCUSDT", "ETHUSDT"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    expect(sockets.every(socket => socket.url.includes("btcusdt") && socket.url.includes("ethusdt"))).toBe(true);

    const original = client.handler;
    let cooling = true;
    client.handler = async (...args) => {
      if (cooling) {
        cooling = false;
        const { BinanceCooldownError } = await import("./binanceRequestBudget");
        throw new BinanceCooldownError("MAINNET", { blockedUntil: now + 5_000, reason: "HTTP 418" });
      }
      return original(...args);
    };
    await expect(service.handleReconnect("BTCUSDT")).rejects.toMatchObject({ name: "BinanceCooldownError" });
    const callsAfterCooldown = client.calls.length;

    monitor.start(["BTCUSDT"]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(client.calls.length).toBe(callsAfterCooldown);
    expect(service.getHealth("BTCUSDT").state).toBe("RECOVERING");

    now += 5_000;
    await vi.advanceTimersByTimeAsync(20);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(client.calls.length).toBeGreaterThan(callsAfterCooldown);
    monitor.stop();
  });
});

describe("CandleService recovery convergence", () => {
  it("drains a post-commit gated arrival without another authoritative restore", async () => {
    const { service, client, repository } = setup();
    await service.start(["BTCUSDT"], 7);
    await service.ingest(trade());
    const gate = deferred();
    repository.saveGate = gate.promise;

    const recovering = service.handleReconnect("BTCUSDT");
    await vi.waitFor(() => expect(repository.saveWaiting).toBe(true));
    const callsAtCommit = client.calls.length;
    await service.ingest(trade({
      aggregateTradeId: 6001,
      tradeTime: trade().tradeTime + 1000,
      eventTime: trade().eventTime + 1000,
      quantity: 3,
    }));
    gate.resolve();
    await recovering;

    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", bufferedTrades: 0 });
    expect(service.getFormingCandle("BTCUSDT", "1m")?.volume).toBe(5);
    expect(client.calls).toHaveLength(callsAtCommit);
  });

  it("converges with arrivals on consecutive commits without requiring a quiescent buffer", async () => {
    const { service, client, repository } = setup();
    await service.start(["BTCUSDT"], 7);
    const save = repository.saveCursorAndBars.bind(repository);
    let enabled = true;
    let arrivals = 0;
    repository.saveCursorAndBars = async (...args) => {
      if (!enabled) return save(...args);
      const gate = deferred();
      repository.saveGate = gate.promise;
      const saving = save(...args);
      await vi.waitFor(() => expect(repository.saveWaiting).toBe(true));
      if (arrivals < 3) {
        arrivals += 1;
        void service.ingest(trade({
          aggregateTradeId: 6100 + arrivals,
          tradeTime: trade().tradeTime + arrivals * 1000,
          eventTime: trade().eventTime + arrivals * 1000,
        }));
      }
      gate.resolve();
      await saving;
    };
    const callsBeforeRecovery = client.calls.length;
    try {
      await service.handleReconnect("BTCUSDT");
    } finally {
      enabled = false;
      repository.saveCursorAndBars = save;
    }

    expect(arrivals).toBe(1);
    expect(client.calls).toHaveLength(callsBeforeRecovery + 5);
    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", bufferedTrades: 0 });
    expect(service.getFormingCandle("BTCUSDT", "1m")?.volume).toBe(2);
  });

  it("does not rewrite an unchanged loaded history window after a successful commit", async () => {
    const { service, repository } = setup();
    await seedCompleteHistory(repository);

    await service.start(["BTCUSDT"], 7);

    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
    expect(repository.savedUpdates).toEqual([]);
  });

  it("converges after overflow while preserving exact parity for unverified forming closes", async () => {
    const { service, client, repository } = setup({ maxBufferedTrades: 2 });
    await service.start(["BTCUSDT"], 7);
    await service.ingest(trade({ aggregateTradeId: 6200, price: 500, quantity: 9 }));
    const restGate = deferred();
    const commitGate = deferred();
    const original = client.handler;
    let blockRest = true;
    client.handler = async (...args) => {
      if (blockRest) await restGate.promise;
      return original(...args);
    };
    repository.saveGate = commitGate.promise;

    const recovering = service.handleReconnect("BTCUSDT");
    for (let index = 1; index <= 3; index += 1) {
      await service.ingest(trade({
        aggregateTradeId: 6200 + index,
        tradeTime: trade().tradeTime + index * 1000,
        eventTime: trade().eventTime + index * 1000,
        price: 500 + index,
      }));
    }
    blockRest = false;
    restGate.resolve();
    await vi.waitFor(() => expect(repository.saveWaiting).toBe(true));
    const callsAtCommit = client.calls.length;
    await service.ingest(trade({
      aggregateTradeId: 6204,
      tradeTime: trade().tradeTime + 4000,
      eventTime: trade().eventTime + 4000,
      price: 504,
    }));
    commitGate.resolve();
    await recovering;

    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", bufferedTrades: 0 });
    expect(client.calls).toHaveLength(callsAtCommit);
    expect(service.getFormingCandle("BTCUSDT", "5m")?.close).toBe(504);

    now += 300_000;
    await service.ingest(trade({
      aggregateTradeId: 6205,
      tradeTime: trade().tradeTime + 300_000,
      eventTime: trade().eventTime + 300_000,
    }));

    expect(service.getHealth("BTCUSDT")).toMatchObject({ state: "LIVE_STREAMING", bufferedTrades: 0 });
    const repaired = await repository.loadBars("MAINNET", "BTCUSDT", "5m", 4);
    expect(repaired.at(-2)?.candle).toMatchObject({ close: 100, volume: 1 });
    expect(repaired.some(bar => bar.candle.close === 500 || bar.candle.volume >= 9)).toBe(false);
  });

  it("bounds global recovery concurrency and request count across a symbol pool", async () => {
    const { service, client } = setup({ recoveryConcurrency: 2 } as Partial<CandleServiceOptions>);
    const gate = deferred();
    const original = client.handler;
    let active = 0;
    let maximumActive = 0;
    client.handler = async (...args) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      try {
        await gate.promise;
        return await original(...args);
      } finally {
        active -= 1;
      }
    };
    const symbols = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT"];
    const starting = service.start(symbols, 7);
    await vi.waitFor(() => expect(client.calls.length).toBeGreaterThan(0));
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await starting;

    expect(maximumActive).toBe(2);
    expect(client.calls).toHaveLength(symbols.length * INTERVALS.length);
    expect(service.getHealth().every(health => health.state === "LIVE_STREAMING")).toBe(true);
  });

  it("coalesces scheduled retries while an earlier recovery is still in flight", async () => {
    vi.useFakeTimers();
    const { service, client } = setup({ closeCheckIntervalMs: 10, recoveryBackoffMs: 50 });
    await service.start(["BTCUSDT"], 7);
    const callsBeforeRecovery = client.calls.length;
    const gate = deferred();
    const original = client.handler;
    let blocked = true;
    client.handler = async (...args) => {
      if (blocked) await gate.promise;
      return original(...args);
    };

    const recovering = service.handleReconnect("BTCUSDT");
    await vi.waitFor(() => expect(client.calls.length).toBeGreaterThan(callsBeforeRecovery));
    now += 60;
    await vi.advanceTimersByTimeAsync(60);
    const countWhileBlocked = service.getHealth("BTCUSDT").recoveryCount;
    blocked = false;
    gate.resolve();
    await recovering;
    await vi.advanceTimersByTimeAsync(0);

    expect(countWhileBlocked).toBe(1);
    expect(client.calls).toHaveLength(callsBeforeRecovery + 5);
    expect(service.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
  });

  it("cancels pooled recovery waiters on stop without post-stop requests", async () => {
    const { service, client } = setup({ recoveryConcurrency: 1 } as Partial<CandleServiceOptions>);
    const gate = deferred();
    const original = client.handler;
    client.handler = async (...args) => {
      await gate.promise;
      return original(...args);
    };

    const starting = service.start(["BTCUSDT", "ETHUSDT"], 7);
    await vi.waitFor(() => expect(client.calls.length).toBeGreaterThan(0));
    const stopping = service.stop();
    gate.resolve();
    await Promise.all([starting, stopping]);

    expect(client.calls.some(call => call.symbol === "ETHUSDT")).toBe(false);
    expect(service.getHealth("ETHUSDT").state).toBe("STOPPED");
  });
});
