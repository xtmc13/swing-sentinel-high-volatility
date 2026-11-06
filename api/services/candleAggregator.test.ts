import { describe, expect, it } from "vitest";
import type { AggregateTradeInput, CandleInterval } from "@contracts/trading";
import { CandleAggregationError, CandleAggregator } from "./candleAggregator";

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const INTERVALS: CandleInterval[] = ["1m", "5m", "15m", "1h", "4h"];
const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
};

function trade(
  overrides: Partial<AggregateTradeInput> = {}
): AggregateTradeInput {
  return {
    source: "MAINNET",
    sourceGeneration: 7,
    symbol: "BTCUSDT",
    aggregateTradeId: 100,
    tradeTime: T0,
    eventTime: T0 + 1,
    price: 100,
    quantity: 2,
    ...overrides,
  };
}

function expectAnomaly(run: () => unknown, code: string): void {
  expect(run).toThrow(CandleAggregationError);
  expect(run).toThrow(expect.objectContaining({ code }));
}

describe("CandleAggregator", () => {
  it("creates all five candles directly from the first trade with exact UTC boundaries", () => {
    const updates = new CandleAggregator("MAINNET", 7).apply(trade());

    expect(updates.map(update => update.interval)).toEqual(INTERVALS);
    for (const update of updates) {
      const intervalMs = INTERVAL_MS[update.interval];
      expect(update).toEqual({
        symbol: "BTCUSDT",
        interval: update.interval,
        candle: {
          time: T0 / 1000,
          closeTime: T0 + intervalMs - 1,
          open: 100,
          high: 100,
          low: 100,
          close: 100,
          volume: 2,
        },
        closed: false,
        synthetic: false,
      });
    }
  });

  it("updates high, low, close and volume without re-accumulating lower candles", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());
    aggregator.apply(
      trade({
        aggregateTradeId: 101,
        tradeTime: T0 + 1000,
        eventTime: T0 + 1001,
        price: 105,
        quantity: 3,
      })
    );
    const updates = aggregator.apply(
      trade({
        aggregateTradeId: 102,
        tradeTime: T0 + 2000,
        eventTime: T0 + 2001,
        price: 95,
        quantity: 4,
      })
    );

    for (const update of updates) {
      expect(update.candle).toEqual({
        time: T0 / 1000,
        closeTime: T0 + INTERVAL_MS[update.interval] - 1,
        open: 100,
        high: 105,
        low: 95,
        close: 95,
        volume: 9,
      });
    }
  });

  it("preserves chronological open and close when forming-bar trades arrive out of order", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(
      trade({ tradeTime: T0 + 2000, eventTime: T0 + 2001, price: 105 })
    );
    const updates = aggregator.apply(
      trade({
        aggregateTradeId: 101,
        tradeTime: T0 + 1000,
        eventTime: T0 + 2002,
        price: 100,
        quantity: 3,
      })
    );

    expect(updates[0].candle).toMatchObject({
      open: 100,
      high: 105,
      low: 100,
      close: 105,
      volume: 5,
    });
  });

  it("starts new candles at the UTC day boundary instead of carrying volume forward", () => {
    const beforeMidnight = Date.UTC(2025, 11, 31, 23, 59, 59, 999);
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(
      trade({
        tradeTime: beforeMidnight,
        eventTime: beforeMidnight,
        quantity: 2,
      })
    );
    const updates = aggregator.apply(
      trade({
        aggregateTradeId: 101,
        tradeTime: T0,
        eventTime: T0,
        price: 101,
        quantity: 1.5,
      })
    );

    expect(updates).toHaveLength(5);
    for (const update of updates) {
      expect(update.candle.time).toBe(T0 / 1000);
      expect(update.candle.closeTime).toBe(
        T0 + INTERVAL_MS[update.interval] - 1
      );
      expect(update.candle).toMatchObject({
        open: 101,
        high: 101,
        low: 101,
        close: 101,
        volume: 1.5,
      });
    }
    expect(aggregator.closeDue(T0)).toHaveLength(5);
  });

  it("deduplicates aggregate IDs per symbol without requiring consecutive or globally ordered IDs", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());

    expect(aggregator.apply(trade())).toEqual([]);
    const eth = aggregator.apply(trade({ symbol: "ETHUSDT", price: 200 }));
    const olderId = aggregator.apply(
      trade({
        aggregateTradeId: 90,
        tradeTime: T0 + 1000,
        eventTime: T0 + 1001,
        price: 102,
        quantity: 1,
      })
    );

    expect(eth).toHaveLength(5);
    expect(olderId[0].candle).toMatchObject({
      open: 100,
      close: 102,
      volume: 3,
    });
  });

  it("rejects a conflicting reuse of an aggregate ID without changing the candle", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());

    expectAnomaly(
      () => aggregator.apply(trade({ price: 999, quantity: 10 })),
      "DUPLICATE_CONFLICT"
    );
    const next = aggregator.apply(
      trade({
        aggregateTradeId: 101,
        tradeTime: T0 + 1000,
        eventTime: T0 + 1001,
      })
    );
    expect(next[0].candle).toMatchObject({ close: 100, volume: 4 });
  });

  it.each([
    ["zero price", { price: 0 }],
    ["negative price", { price: -1 }],
    ["NaN price", { price: Number.NaN }],
    ["infinite price", { price: Number.POSITIVE_INFINITY }],
    ["zero quantity", { quantity: 0 }],
    ["negative quantity", { quantity: -1 }],
    ["NaN quantity", { quantity: Number.NaN }],
    ["infinite quantity", { quantity: Number.POSITIVE_INFINITY }],
    ["negative trade time", { tradeTime: -1 }],
    ["fractional trade time", { tradeTime: 1.5 }],
    ["NaN trade time", { tradeTime: Number.NaN }],
    ["infinite event time", { eventTime: Number.POSITIVE_INFINITY }],
    ["negative event time", { eventTime: -1 }],
  ])("rejects %s without creating state", (_name, overrides) => {
    const aggregator = new CandleAggregator("MAINNET", 7);

    expectAnomaly(() => aggregator.apply(trade(overrides)), "INVALID_TRADE");
    expect(aggregator.closeDue(T0 + INTERVAL_MS["4h"])).toEqual([]);
  });

  it("rejects stale source and generation without consuming their trade IDs", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);

    expectAnomaly(
      () => aggregator.apply(trade({ source: "TESTNET" })),
      "STALE_SOURCE"
    );
    expectAnomaly(
      () => aggregator.apply(trade({ sourceGeneration: 6 })),
      "STALE_SOURCE"
    );
    expect(aggregator.apply(trade())).toHaveLength(5);
  });

  it("closes each candle from wall-clock time only after its exact closeTime", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());

    expect(aggregator.closeDue(T0 + 59_999)).toEqual([]);
    for (const interval of INTERVALS) {
      const boundary = T0 + INTERVAL_MS[interval];
      const closed = aggregator.closeDue(boundary);
      expect(closed).toHaveLength(1);
      expect(closed[0]).toMatchObject({
        interval,
        closed: true,
        synthetic: false,
      });
      expect(closed[0].candle.closeTime).toBe(boundary - 1);
    }
    expect(aggregator.closeDue(T0 + INTERVAL_MS["4h"] + 1000)).toEqual([]);
  });

  it("does not invent synthetic bars for intervals without trades", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    expect(aggregator.closeDue(T0 + INTERVAL_MS["4h"])).toEqual([]);
  });

  it("rejects late trades for a superseded bucket without rewriting any interval", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());
    aggregator.apply(
      trade({
        aggregateTradeId: 101,
        tradeTime: T0 + 60_000,
        eventTime: T0 + 60_001,
        price: 103,
      })
    );

    expectAnomaly(
      () =>
        aggregator.apply(
          trade({
            aggregateTradeId: 102,
            tradeTime: T0 + 30_000,
            eventTime: T0 + 60_002,
            price: 500,
            quantity: 50,
          })
        ),
      "LATE_TRADE"
    );
    const closed = aggregator.closeDue(T0 + 300_000);
    expect(
      closed.find(
        update =>
          update.interval === "1m" &&
          update.candle.time === (T0 + 60_000) / 1000
      )?.candle
    ).toMatchObject({ close: 103, volume: 2 });
    expect(
      closed.find(update => update.interval === "5m")?.candle
    ).toMatchObject({ high: 103, close: 103, volume: 4 });
  });

  it("keeps closed bars immutable and emits each close only once", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());
    const firstClose = aggregator.closeDue(T0 + 60_000);
    expect(firstClose).toHaveLength(1);
    expect(firstClose[0].candle).toMatchObject({ close: 100, volume: 2 });

    expectAnomaly(
      () =>
        aggregator.apply(
          trade({
            aggregateTradeId: 101,
            tradeTime: T0 + 1000,
            eventTime: T0 + 60_001,
            price: 999,
          })
        ),
      "LATE_TRADE"
    );
    const laterCloses = aggregator.closeDue(T0 + 300_000);
    expect(laterCloses).toHaveLength(1);
    expect(laterCloses[0].candle).toMatchObject({ close: 100, volume: 2 });
  });

  it("does not expose mutable forming state through returned snapshots", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    const updates = aggregator.apply(trade());
    updates[0].candle.volume = 999;
    updates[0].candle.close = 999;

    const next = aggregator.apply(
      trade({
        aggregateTradeId: 101,
        tradeTime: T0 + 1000,
        eventTime: T0 + 1001,
        price: 101,
        quantity: 1,
      })
    );
    expect(next[0].candle).toMatchObject({ close: 101, volume: 3 });
  });
});

describe("CandleAggregator pruning", () => {
  it("rejects an old duplicate after its detailed trade record is pruned", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());
    expect(aggregator.closeDue(T0 + INTERVAL_MS["4h"])).toHaveLength(5);

    aggregator.prune(T0 + INTERVAL_MS["4h"]);

    expectAnomaly(() => aggregator.apply(trade()), "LATE_TRADE");
  });

  it("rejects a previously unseen late trade after closed markers are pruned", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());
    aggregator.closeDue(T0 + INTERVAL_MS["4h"]);

    aggregator.prune(T0 + INTERVAL_MS["4h"]);

    expectAnomaly(
      () =>
        aggregator.apply(
          trade({
            aggregateTradeId: 999,
            tradeTime: T0 + 1000,
            eventTime: T0 + 1001,
          })
        ),
      "LATE_TRADE"
    );
  });

  it("never moves a symbol watermark backwards", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());
    aggregator.closeDue(T0 + INTERVAL_MS["4h"]);
    aggregator.prune(T0 + INTERVAL_MS["4h"]);

    aggregator.prune(T0 + 60_000);

    expectAnomaly(
      () =>
        aggregator.apply(
          trade({
            aggregateTradeId: 101,
            tradeTime: T0 + 60_000,
            eventTime: T0 + 60_001,
          })
        ),
      "LATE_TRADE"
    );
  });

  it("retains forming candles while pruning their old detailed trade records", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());

    aggregator.prune(T0 + INTERVAL_MS["4h"]);

    const closed = aggregator.closeDue(T0 + INTERVAL_MS["4h"]);
    expect(closed).toHaveLength(5);
    for (const update of closed) {
      expect(update.candle).toMatchObject({ open: 100, close: 100, volume: 2 });
    }
  });

  it("keeps watermarks and pruned IDs independent between symbols", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());
    aggregator.closeDue(T0 + INTERVAL_MS["4h"]);
    aggregator.prune(T0 + INTERVAL_MS["4h"]);

    expect(aggregator.apply(trade({ symbol: "ETHUSDT" }))).toHaveLength(5);
    expect(aggregator.apply(trade({ symbol: "ETHUSDT" }))).toEqual([]);
    expectAnomaly(() => aggregator.apply(trade()), "LATE_TRADE");
  });

  it("keeps detailed records and closed markers at the exact watermark", () => {
    const aggregator = new CandleAggregator("MAINNET", 7);
    aggregator.apply(trade());
    aggregator.closeDue(T0 + 60_000);

    aggregator.prune(T0);

    expect(aggregator.apply(trade())).toEqual([]);
    expectAnomaly(
      () => aggregator.apply(trade({ aggregateTradeId: 101 })),
      "LATE_TRADE"
    );
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
    "rejects invalid watermark %s without pruning trade records",
    watermark => {
      const aggregator = new CandleAggregator("MAINNET", 7);
      aggregator.apply(trade());

      expectAnomaly(() => aggregator.prune(watermark), "INVALID_WATERMARK");
      expect(aggregator.apply(trade())).toEqual([]);
    }
  );
});
