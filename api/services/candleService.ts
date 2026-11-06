import type {
  AggregateTradeInput,
  Candle,
  CandleInterval,
  CandleUpdate,
  DataSource,
} from "@contracts/trading";
import { binance } from "./binance";
import { CandleAggregationError, CandleAggregator } from "./candleAggregator";
import {
  DrizzleCandleRepository,
  type CandleRecoveryCursor,
  type CandleRecoveryState,
  type CandleRepository,
} from "./candleRepository";

const INTERVALS: CandleInterval[] = ["1m", "5m", "15m", "1h", "4h"];
const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
};
const DEFAULT_HISTORY_LIMITS: Record<CandleInterval, number> = {
  "1m": 220,
  "5m": 2016,
  "15m": 220,
  "1h": 220,
  "4h": 220,
};

export interface CandleRestClient {
  readonly dataSource: DataSource;
  readonly sourceGeneration: number;
  getCandlesRange(
    symbol: string,
    interval: CandleInterval,
    startTime: number,
    endTime: number,
    limit?: number,
  ): Promise<Candle[]>;
}

export interface CandleServiceOptions {
  client?: CandleRestClient;
  repository?: CandleRepository;
  now?: () => number;
  historyLimits?: Partial<Record<CandleInterval, number>>;
  comparisonTolerance?: number;
  closeCheckIntervalMs?: number;
}

export interface CandleHealth {
  symbol: string;
  source: DataSource;
  sourceGeneration: number;
  state: CandleRecoveryState;
  errorReason: string | null;
  lastAggregateTradeId: number | null;
  lastTradeTime: number | null;
  lastClosedTime: number | null;
  lastReconciledTime: number | null;
  recoveryCount: number;
  bufferedTrades: number;
}

export type ClosedCandleListener = (update: CandleUpdate) => void | Promise<void>;

export class CandleNotReadyError extends Error {
  readonly symbol: string;
  readonly state: CandleRecoveryState;

  constructor(symbol: string, state: CandleRecoveryState) {
    super(`Candles for ${symbol} are not ready while ${state}`);
    this.name = "CandleNotReadyError";
    this.symbol = symbol;
    this.state = state;
  }
}

interface SymbolRuntime {
  readonly symbol: string;
  readonly source: DataSource;
  readonly sourceGeneration: number;
  readonly runId: number;
  state: CandleRecoveryState;
  errorReason: string | null;
  aggregator: CandleAggregator;
  closed: Record<CandleInterval, Map<number, CandleUpdate>>;
  forming: Map<CandleInterval, Candle>;
  buffered: AggregateTradeInput[];
  lastTrade: AggregateTradeInput | null;
  lastClosedTime: number | null;
  lastReconciledTime: number | null;
  recoveryCount: number;
  queue: Promise<void>;
}

function emptyClosed(): Record<CandleInterval, Map<number, CandleUpdate>> {
  return Object.fromEntries(INTERVALS.map(interval => [interval, new Map()])) as Record<CandleInterval, Map<number, CandleUpdate>>;
}

function openTime(candle: Candle): number {
  return candle.time * 1000;
}

function latestClosedOpen(now: number, interval: CandleInterval): number {
  return Math.floor(now / INTERVAL_MS[interval]) * INTERVAL_MS[interval] - INTERVAL_MS[interval];
}

function copyCandle(candle: Candle): Candle {
  return { ...candle };
}

function copyUpdate(update: CandleUpdate): CandleUpdate {
  return { ...update, candle: copyCandle(update.candle) };
}

export class CandleService {
  private readonly client: CandleRestClient;
  private readonly repository: CandleRepository;
  private readonly now: () => number;
  private readonly historyLimits: Record<CandleInterval, number>;
  private readonly comparisonTolerance: number;
  private readonly closeCheckIntervalMs: number;
  private readonly runtimes = new Map<string, SymbolRuntime>();
  private readonly listeners = new Set<ClosedCandleListener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private runId = 0;

  constructor(options: CandleServiceOptions = {}) {
    this.client = options.client ?? binance;
    this.repository = options.repository ?? new DrizzleCandleRepository();
    this.now = options.now ?? Date.now;
    this.historyLimits = { ...DEFAULT_HISTORY_LIMITS, ...options.historyLimits };
    this.comparisonTolerance = options.comparisonTolerance ?? 1e-8;
    this.closeCheckIntervalMs = options.closeCheckIntervalMs ?? 1000;
    for (const limit of Object.values(this.historyLimits)) {
      if (!Number.isSafeInteger(limit) || limit < 2) throw new Error("Candle history limits must be at least two");
    }
    if (!Number.isFinite(this.comparisonTolerance) || this.comparisonTolerance < 0) {
      throw new Error("Candle comparison tolerance must be non-negative");
    }
    if (!Number.isSafeInteger(this.closeCheckIntervalMs) || this.closeCheckIntervalMs < 1) {
      throw new Error("Candle close check interval must be positive");
    }
  }

  async start(symbols: string[], sourceGeneration: number): Promise<void> {
    const uniqueSymbols = [...new Set(symbols)];
    if (uniqueSymbols.some(symbol => !symbol || symbol.length > 24)) throw new Error("Invalid candle symbol");
    if (!Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0
      || sourceGeneration !== this.client.sourceGeneration) {
      throw new Error("Candle source generation does not match the REST client");
    }

    const stopping = this.stop();
    const runId = this.runId;
    for (const symbol of uniqueSymbols) {
      this.runtimes.set(symbol, {
        symbol,
        source: this.client.dataSource,
        sourceGeneration,
        runId,
        state: "BOOTSTRAPPING",
        errorReason: null,
        aggregator: new CandleAggregator(this.client.dataSource, sourceGeneration),
        closed: emptyClosed(),
        forming: new Map(),
        buffered: [],
        lastTrade: null,
        lastClosedTime: null,
        lastReconciledTime: null,
        recoveryCount: 0,
        queue: Promise.resolve(),
      });
    }
    await stopping;
    this.timer = setInterval(() => {
      for (const runtime of this.runtimes.values()) {
        if (runtime.state === "LIVE_STREAMING") void this.synchronize(runtime).catch(() => undefined);
      }
    }, this.closeCheckIntervalMs);
    this.timer.unref?.();

    const results = await Promise.allSettled(uniqueSymbols.map(symbol =>
      this.restore(this.runtimes.get(symbol)!, null, true)
    ));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  async stop(): Promise<void> {
    this.runId += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const stopping = [...this.runtimes.values()];
    for (const runtime of stopping) {
      runtime.state = "STOPPED";
      runtime.errorReason = null;
      runtime.buffered = [];
    }
    await Promise.all(stopping.map(runtime =>
      this.repository.saveCursorAndBars(runtime.source, runtime.symbol, this.cursor(runtime, "STOPPED"), []).catch(() => undefined)
    ));
    if (stopping.length > 0 && this.runtimes.size === stopping.length
      && stopping.every(runtime => this.runtimes.get(runtime.symbol) === runtime)) {
      this.runtimes.clear();
    }
  }

  async ingest(trade: AggregateTradeInput): Promise<void> {
    const runtime = this.runtimes.get(trade.symbol);
    if (!runtime) throw new Error(`Candle symbol ${trade.symbol} is not started`);
    if (runtime.state === "STOPPED") throw new CandleNotReadyError(trade.symbol, "STOPPED");
    if (trade.source !== runtime.source || trade.sourceGeneration !== runtime.sourceGeneration) {
      const error = new Error("Trade source or generation does not match the active candle source");
      await this.fail(runtime, error);
      throw error;
    }
    if (runtime.state === "BOOTSTRAPPING" || runtime.state === "RECOVERING") {
      runtime.buffered.push({ ...trade });
      return;
    }

    await this.enqueue(runtime, async () => {
      if (runtime.state !== "LIVE_STREAMING") {
        runtime.buffered.push({ ...trade });
        return;
      }
      if (runtime.lastClosedTime !== null && trade.tradeTime <= runtime.lastClosedTime) {
        await this.recoverInline(runtime, "Trade targets an already closed candle", trade.tradeTime);
        return;
      }
      if (runtime.lastTrade && trade.eventTime < runtime.lastTrade.eventTime) {
        await this.recoverInline(runtime, "Trade event time regressed", trade.tradeTime);
        return;
      }
      try {
        const updates = runtime.aggregator.apply(trade);
        if (updates.length > 0) {
          runtime.lastTrade = { ...trade };
          for (const update of updates) runtime.forming.set(update.interval, copyCandle(update.candle));
        }
        await this.synchronizeInline(runtime);
      } catch (error) {
        if (error instanceof CandleAggregationError
          && (error.code === "LATE_TRADE" || error.code === "DUPLICATE_CONFLICT")) {
          await this.recoverInline(runtime, error.message, trade.tradeTime);
          return;
        }
        if (error instanceof CandleAggregationError) {
          await this.fail(runtime, error);
          throw error;
        }
        await this.fail(runtime, error);
        throw error;
      }
    });
  }

  async handleReconnect(symbol: string): Promise<void> {
    const runtime = this.requireRuntime(symbol);
    if (runtime.state === "STOPPED") throw new CandleNotReadyError(symbol, "STOPPED");
    runtime.state = "RECOVERING";
    runtime.errorReason = "WebSocket reconnected; validating the candle seam";
    runtime.recoveryCount += 1;
    const from = runtime.lastClosedTime === null ? null : runtime.lastClosedTime + 1;
    await this.enqueue(runtime, () => this.restore(runtime, from, false));
  }

  async getCandles(symbol: string, interval: CandleInterval, limit: number): Promise<Candle[]> {
    const runtime = this.requireRuntime(symbol);
    if (runtime.state !== "LIVE_STREAMING") throw new CandleNotReadyError(symbol, runtime.state);
    if (!INTERVALS.includes(interval) || !Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("Invalid local candle request");
    }
    return [...runtime.closed[interval].values()]
      .sort((left, right) => left.candle.time - right.candle.time)
      .slice(-limit)
      .map(update => copyCandle(update.candle));
  }

  getFormingCandle(symbol: string, interval: CandleInterval): Candle | null {
    const runtime = this.requireRuntime(symbol);
    if (runtime.state !== "LIVE_STREAMING") throw new CandleNotReadyError(symbol, runtime.state);
    const candle = runtime.forming.get(interval);
    return candle ? copyCandle(candle) : null;
  }

  onClosed(listener: ClosedCandleListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getHealth(): CandleHealth[];
  getHealth(symbol: string): CandleHealth;
  getHealth(symbol?: string): CandleHealth | CandleHealth[] {
    if (symbol === undefined) return [...this.runtimes.values()].map(runtime => this.health(runtime));
    const runtime = this.runtimes.get(symbol);
    if (runtime) return this.health(runtime);
    return {
      symbol,
      source: this.client.dataSource,
      sourceGeneration: this.client.sourceGeneration,
      state: "STOPPED",
      errorReason: "Symbol is not started",
      lastAggregateTradeId: null,
      lastTradeTime: null,
      lastClosedTime: null,
      lastReconciledTime: null,
      recoveryCount: 0,
      bufferedTrades: 0,
    };
  }

  async reconcile(symbol: string, interval: CandleInterval, startTime: number, endTime: number): Promise<void> {
    const runtime = this.requireRuntime(symbol);
    if (runtime.state !== "LIVE_STREAMING") throw new CandleNotReadyError(symbol, runtime.state);
    if (!INTERVALS.includes(interval) || !Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime)
      || startTime < 0 || startTime % INTERVAL_MS[interval] !== 0 || endTime < startTime) {
      throw new Error("Invalid candle reconciliation range");
    }
    await this.enqueue(runtime, async () => {
      try {
        const rest = await this.readConfirmedRange(symbol, interval, startTime, endTime);
        const local = runtime.closed[interval];
        const first = startTime;
        const last = Math.min(endTime, latestClosedOpen(this.now(), interval) + INTERVAL_MS[interval] - 1);
        for (let open = first; open + INTERVAL_MS[interval] - 1 <= last; open += INTERVAL_MS[interval]) {
          const localBar = local.get(open);
          const restBar = rest.get(open);
          if (localBar?.synthetic) {
            if (restBar) throw new Error(`Candle mismatch at ${symbol} ${interval} ${open}: synthetic local bar has REST trades`);
            continue;
          }
          if (!localBar || !restBar || !this.sameCandle(localBar.candle, restBar)) {
            throw new Error(`Candle mismatch at ${symbol} ${interval} ${open}`);
          }
        }
        for (const [open, restBar] of rest) {
          if (!local.has(open) && restBar.closeTime <= last) {
            throw new Error(`Candle mismatch at ${symbol} ${interval} ${open}: local bar is missing`);
          }
        }
        runtime.lastReconciledTime = this.now();
      } catch (error) {
        await this.fail(runtime, error);
        throw error;
      }
    });
  }

  private requireRuntime(symbol: string): SymbolRuntime {
    const runtime = this.runtimes.get(symbol);
    if (!runtime) throw new CandleNotReadyError(symbol, "STOPPED");
    return runtime;
  }

  private health(runtime: SymbolRuntime): CandleHealth {
    return {
      symbol: runtime.symbol,
      source: runtime.source,
      sourceGeneration: runtime.sourceGeneration,
      state: runtime.state,
      errorReason: runtime.errorReason,
      lastAggregateTradeId: runtime.lastTrade?.aggregateTradeId ?? null,
      lastTradeTime: runtime.lastTrade?.tradeTime ?? null,
      lastClosedTime: runtime.lastClosedTime,
      lastReconciledTime: runtime.lastReconciledTime,
      recoveryCount: runtime.recoveryCount,
      bufferedTrades: runtime.buffered.length,
    };
  }

  private cursor(runtime: SymbolRuntime, state: CandleRecoveryState, errorReason = runtime.errorReason): CandleRecoveryCursor {
    return {
      sourceGeneration: runtime.sourceGeneration,
      lastAggregateTradeId: runtime.lastTrade?.aggregateTradeId ?? null,
      lastTradeTime: runtime.lastTrade?.tradeTime ?? null,
      lastClosedTime: runtime.lastClosedTime,
      state,
      errorReason,
    };
  }

  private enqueue(runtime: SymbolRuntime, task: () => Promise<void>): Promise<void> {
    const current = runtime.queue.catch(() => undefined).then(task);
    runtime.queue = current.catch(() => undefined);
    return current;
  }

  private assertActive(runtime: SymbolRuntime): void {
    if (runtime.runId !== this.runId || this.runtimes.get(runtime.symbol) !== runtime
      || runtime.state === "STOPPED") {
      throw new CandleNotReadyError(runtime.symbol, "STOPPED");
    }
  }

  private async fail(runtime: SymbolRuntime, error: unknown): Promise<void> {
    runtime.state = "RECOVERING";
    runtime.errorReason = error instanceof Error ? error.message : String(error);
    await this.repository.saveCursorAndBars(
      runtime.source, runtime.symbol, this.cursor(runtime, "RECOVERING"), [],
    ).catch(() => undefined);
  }

  private async recoverInline(runtime: SymbolRuntime, reason: string, from: number): Promise<void> {
    runtime.state = "RECOVERING";
    runtime.errorReason = reason;
    runtime.recoveryCount += 1;
    await this.restore(runtime, from, false);
  }

  private async synchronize(runtime: SymbolRuntime): Promise<void> {
    await this.enqueue(runtime, () => this.synchronizeInline(runtime));
  }

  private async synchronizeInline(runtime: SymbolRuntime): Promise<void> {
    if (runtime.state !== "LIVE_STREAMING") return;
    const due = runtime.aggregator.closeDue(this.now());
    for (const update of due) {
      runtime.closed[update.interval].set(openTime(update.candle), copyUpdate(update));
      runtime.forming.delete(update.interval);
    }
    this.updateLastClosed(runtime);

    let recoveryFrom: number | null = null;
    for (const interval of INTERVALS) {
      const bars = [...runtime.closed[interval].keys()].sort((left, right) => left - right);
      const latest = bars.at(-1);
      const expected = latestClosedOpen(this.now(), interval);
      if (latest === undefined || latest < expected) {
        recoveryFrom = latest === undefined ? expected : latest + INTERVAL_MS[interval];
        break;
      }
    }

    if (recoveryFrom !== null) {
      runtime.state = "RECOVERING";
      runtime.errorReason = "Candle gap requires controlled REST recovery";
      runtime.recoveryCount += 1;
      await this.repository.saveCursorAndBars(
        runtime.source, runtime.symbol, this.cursor(runtime, "RECOVERING"), due,
      );
      await this.restore(runtime, recoveryFrom, false);
      return;
    }

    if (due.length > 0) {
      await this.repository.saveCursorAndBars(runtime.source, runtime.symbol, this.cursor(runtime, "LIVE_STREAMING"), due);
      if (runtime.lastClosedTime !== null) runtime.aggregator.prune(runtime.lastClosedTime);
      for (const update of due) {
        if (update.synthetic) continue;
        for (const listener of this.listeners) await listener(copyUpdate(update));
      }
    }
  }

  private async restore(runtime: SymbolRuntime, recoveryFrom: number | null, initial: boolean): Promise<void> {
    try {
      this.assertActive(runtime);
      const nextClosed = emptyClosed();
      const now = this.now();
      const savedBars: CandleUpdate[] = [];

      for (const interval of INTERVALS) {
        const intervalMs = INTERVAL_MS[interval];
        const limit = this.historyLimits[interval];
        const latest = latestClosedOpen(now, interval);
        const first = latest - (limit - 1) * intervalMs;
        const loaded = await this.repository.loadBars(runtime.source, runtime.symbol, interval, limit);
        const local = new Map<number, CandleUpdate>();
        for (const update of loaded) {
          this.assertLocalUpdate(runtime, interval, update, now);
          local.set(openTime(update.candle), copyUpdate(update));
        }

        let fetchFrom: number | null = null;
        if (recoveryFrom !== null) {
          const affected = Math.floor(recoveryFrom / intervalMs) * intervalMs;
          if (affected <= latest) fetchFrom = Math.max(first, affected);
        } else {
          for (let open = first; open <= latest; open += intervalMs) {
            if (!local.has(open)) {
              fetchFrom = open;
              break;
            }
          }
        }

        if (fetchFrom !== null) {
          const rest = await this.readConfirmedRange(
            runtime.symbol, interval, fetchFrom, latest + intervalMs - 1,
          );
          const available = new Map(local);
          for (const [open, candle] of rest) {
            available.set(open, {
              symbol: runtime.symbol, interval, closed: true, synthetic: false, candle,
            });
          }
          for (let open = fetchFrom; open <= latest; open += intervalMs) {
            const localBar = local.get(open);
            const restBar = rest.get(open);
            if (restBar) {
              if (localBar && !this.sameCandle(localBar.candle, restBar)) {
                throw new Error(`Candle mismatch at ${runtime.symbol} ${interval} ${open}`);
              }
              local.set(open, {
                symbol: runtime.symbol, interval, closed: true, synthetic: false, candle: copyCandle(restBar),
              });
            } else {
              if (localBar && !localBar.synthetic) {
                throw new Error(`Candle mismatch at ${runtime.symbol} ${interval} ${open}: REST omitted a traded local bar`);
              }
              const synthetic = await this.proveEmpty(runtime.symbol, interval, open, available, now);
              local.set(open, synthetic);
              available.set(open, synthetic);
            }
          }
        } else {
          const localBar = local.get(latest)!;
          const seam = await this.readConfirmedRange(
            runtime.symbol, interval, latest, latest + intervalMs - 1,
          );
          const restBar = seam.get(latest);
          if (localBar.synthetic) {
            if (restBar) throw new Error(`Candle mismatch at ${runtime.symbol} ${interval} ${latest}`);
            const available = new Map(local);
            local.set(latest, await this.proveEmpty(runtime.symbol, interval, latest, available, now));
          } else if (!restBar || !this.sameCandle(localBar.candle, restBar)) {
            throw new Error(`Candle mismatch at ${runtime.symbol} ${interval} ${latest}`);
          }
        }

        const ordered = [...local.values()]
          .filter(update => openTime(update.candle) >= first && openTime(update.candle) <= latest)
          .sort((left, right) => left.candle.time - right.candle.time);
        if (ordered.length !== limit) {
          throw new Error(`Incomplete ${interval} history for ${runtime.symbol}: ${ordered.length}/${limit}`);
        }
        ordered.forEach((update, index) => {
          if (openTime(update.candle) !== first + index * intervalMs) {
            throw new Error(`Candle gap remains at ${runtime.symbol} ${interval} ${first + index * intervalMs}`);
          }
        });
        nextClosed[interval] = new Map(ordered.map(update => [openTime(update.candle), update]));
        savedBars.push(...ordered.map(copyUpdate));
        this.assertActive(runtime);
      }

      runtime.closed = nextClosed;
      if (initial) {
        runtime.aggregator = new CandleAggregator(runtime.source, runtime.sourceGeneration);
        runtime.forming.clear();
        runtime.lastTrade = null;
      }
      this.updateLastClosed(runtime);
      const buffered = runtime.buffered.splice(0).sort((left, right) =>
        left.tradeTime - right.tradeTime || left.aggregateTradeId - right.aggregateTradeId
      );
      for (const trade of buffered) {
        if (trade.source !== runtime.source || trade.sourceGeneration !== runtime.sourceGeneration) {
          throw new Error("Buffered trade source or generation changed during recovery");
        }
        if (runtime.lastClosedTime !== null && trade.tradeTime <= runtime.lastClosedTime) continue;
        const updates = runtime.aggregator.apply(trade);
        if (updates.length > 0) {
          runtime.lastTrade = { ...trade };
          for (const update of updates) runtime.forming.set(update.interval, copyCandle(update.candle));
        }
      }

      runtime.lastReconciledTime = now;
      await this.repository.saveCursorAndBars(
        runtime.source, runtime.symbol, this.cursor(runtime, "LIVE_STREAMING", null), savedBars,
      );
      if (runtime.lastClosedTime !== null) runtime.aggregator.prune(runtime.lastClosedTime);
      this.assertActive(runtime);
      runtime.state = "LIVE_STREAMING";
      runtime.errorReason = null;
    } catch (error) {
      if (runtime.runId === this.runId && runtime.state !== "STOPPED") await this.fail(runtime, error);
      throw error;
    }
  }

  private async proveEmpty(
    symbol: string,
    interval: CandleInterval,
    open: number,
    available: Map<number, CandleUpdate>,
    now: number,
  ): Promise<CandleUpdate> {
    const intervalMs = INTERVAL_MS[interval];
    const exact = await this.readConfirmedRange(symbol, interval, open, open + intervalMs - 1);
    if (exact.size > 0) throw new Error(`Empty interval proof failed at ${symbol} ${interval} ${open}`);
    const previous = [...available.values()]
      .filter(update => !update.synthetic && openTime(update.candle) < open)
      .sort((left, right) => right.candle.time - left.candle.time)[0];
    const next = [...available.values()]
      .filter(update => !update.synthetic && openTime(update.candle) > open)
      .sort((left, right) => left.candle.time - right.candle.time)[0];
    if (!previous || !next) throw new Error(`Unconfirmed empty interval at ${symbol} ${interval} ${open}`);

    const previousOpen = openTime(previous.candle);
    const nextOpen = openTime(next.candle);
    const [previousProof, nextProof] = await Promise.all([
      this.readConfirmedRange(symbol, interval, previousOpen, previousOpen + intervalMs - 1),
      this.readConfirmedRange(symbol, interval, nextOpen, nextOpen + intervalMs - 1),
    ]);
    const previousRest = previousProof.get(previousOpen);
    const nextRest = nextProof.get(nextOpen);
    if (!previousRest || !nextRest || nextRest.closeTime >= now
      || !this.sameCandle(previous.candle, previousRest) || !this.sameCandle(next.candle, nextRest)) {
      throw new Error(`Empty interval neighbors are invalid at ${symbol} ${interval} ${open}`);
    }
    return {
      symbol,
      interval,
      closed: true,
      synthetic: true,
      candle: {
        time: open / 1000,
        closeTime: open + intervalMs - 1,
        open: previousRest.close,
        high: previousRest.close,
        low: previousRest.close,
        close: previousRest.close,
        volume: 0,
      },
    };
  }

  private async readConfirmedRange(
    symbol: string,
    interval: CandleInterval,
    startTime: number,
    endTime: number,
  ): Promise<Map<number, Candle>> {
    const rows = await this.client.getCandlesRange(symbol, interval, startTime, endTime);
    if (!Array.isArray(rows)) throw new Error(`Invalid REST candle range for ${symbol}`);
    const result = new Map<number, Candle>();
    for (const candle of rows) {
      const open = openTime(candle);
      if (!Number.isSafeInteger(open) || open < startTime || open > endTime
        || open % INTERVAL_MS[interval] !== 0 || candle.closeTime !== open + INTERVAL_MS[interval] - 1
        || ![candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite)
        || candle.open <= 0 || candle.high <= 0 || candle.low <= 0 || candle.close <= 0 || candle.volume < 0
        || candle.high < Math.max(candle.open, candle.close) || candle.low > Math.min(candle.open, candle.close)) {
        throw new Error(`Invalid REST candle at ${symbol} ${interval} ${open}`);
      }
      if (candle.closeTime > endTime || candle.closeTime >= this.now()) continue;
      const previous = result.get(open);
      if (previous && !this.sameCandle(previous, candle)) {
        throw new Error(`Conflicting REST candle at ${symbol} ${interval} ${open}`);
      }
      result.set(open, copyCandle(candle));
    }
    return result;
  }

  private assertLocalUpdate(runtime: SymbolRuntime, interval: CandleInterval, update: CandleUpdate, now: number): void {
    const open = openTime(update.candle);
    if (!update.closed || update.symbol !== runtime.symbol || update.interval !== interval
      || !Number.isSafeInteger(open) || open % INTERVAL_MS[interval] !== 0
      || update.candle.closeTime !== open + INTERVAL_MS[interval] - 1 || update.candle.closeTime >= now) {
      throw new Error(`Invalid durable candle at ${runtime.symbol} ${interval} ${open}`);
    }
  }

  private sameCandle(local: Candle, rest: Candle): boolean {
    if (local.time !== rest.time || local.closeTime !== rest.closeTime) return false;
    return (["open", "high", "low", "close", "volume"] as const).every(field =>
      Math.abs(local[field] - rest[field]) <= this.comparisonTolerance * Math.max(1, Math.abs(rest[field]))
    );
  }

  private updateLastClosed(runtime: SymbolRuntime): void {
    const latest = [...runtime.closed["1m"].values()]
      .sort((left, right) => right.candle.time - left.candle.time)[0];
    runtime.lastClosedTime = latest?.candle.closeTime ?? null;
  }
}
