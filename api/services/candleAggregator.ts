import type {
  AggregateTradeInput,
  Candle,
  CandleInterval,
  CandleUpdate,
  DataSource,
} from "@contracts/trading";

const CANDLE_INTERVALS = ["1m", "5m", "15m", "1h", "4h"] as const;

const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
};

export type CandleAggregationErrorCode =
  | "INVALID_TRADE"
  | "INVALID_NOW"
  | "INVALID_WATERMARK"
  | "STALE_SOURCE"
  | "DUPLICATE_CONFLICT"
  | "LATE_TRADE";

export class CandleAggregationError extends Error {
  readonly code: CandleAggregationErrorCode;

  constructor(code: CandleAggregationErrorCode, message: string) {
    super(message);
    this.name = "CandleAggregationError";
    this.code = code;
  }
}

interface FormingCandle extends Candle {
  openTradeTime: number;
  openTradeId: number;
  closeTradeTime: number;
  closeTradeId: number;
}

function bucketKey(symbol: string, interval: CandleInterval): string {
  return `${symbol}\0${interval}`;
}

function candleSnapshot(candle: FormingCandle): Candle {
  return {
    time: candle.time,
    closeTime: candle.closeTime,
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
    volume: candle.volume,
  };
}

function sameTrade(
  left: AggregateTradeInput,
  right: AggregateTradeInput
): boolean {
  return (
    left.source === right.source &&
    left.sourceGeneration === right.sourceGeneration &&
    left.symbol === right.symbol &&
    left.aggregateTradeId === right.aggregateTradeId &&
    left.tradeTime === right.tradeTime &&
    left.eventTime === right.eventTime &&
    left.price === right.price &&
    left.quantity === right.quantity
  );
}

export class CandleAggregator {
  private readonly candles = new Map<string, Map<number, FormingCandle>>();
  private readonly latestOpenTimes = new Map<string, number>();
  private readonly closedOpenTimes = new Set<string>();
  private readonly seenTrades = new Map<
    string,
    Map<number, AggregateTradeInput>
  >();
  private readonly tradeWatermarks = new Map<string, number>();
  private readonly source: DataSource;
  private readonly sourceGeneration: number;

  constructor(source: DataSource, sourceGeneration: number) {
    this.source = source;
    this.sourceGeneration = sourceGeneration;
  }

  apply(trade: AggregateTradeInput): CandleUpdate[] {
    this.validateTrade(trade);

    const watermark = this.tradeWatermarks.get(trade.symbol);
    if (watermark !== undefined && trade.tradeTime < watermark) {
      throw new CandleAggregationError(
        "LATE_TRADE",
        `Trade ${trade.aggregateTradeId} for ${trade.symbol} is older than watermark ${watermark}`
      );
    }

    const seen = this.seenTrades.get(trade.symbol);
    const previous = seen?.get(trade.aggregateTradeId);
    if (previous) {
      if (sameTrade(previous, trade)) return [];
      throw new CandleAggregationError(
        "DUPLICATE_CONFLICT",
        `Aggregate trade ${trade.aggregateTradeId} for ${trade.symbol} has conflicting contents`
      );
    }

    const buckets = CANDLE_INTERVALS.map(interval => {
      const intervalMs = INTERVAL_MS[interval];
      const openTime = Math.floor(trade.tradeTime / intervalMs) * intervalMs;
      const key = bucketKey(trade.symbol, interval);
      const latestOpenTime = this.latestOpenTimes.get(key);
      if (
        (latestOpenTime !== undefined && openTime < latestOpenTime) ||
        this.closedOpenTimes.has(`${key}\0${openTime}`)
      ) {
        throw new CandleAggregationError(
          "LATE_TRADE",
          `Trade ${trade.aggregateTradeId} for ${trade.symbol} targets closed ${interval} bucket ${openTime}`
        );
      }
      return { interval, intervalMs, openTime, key };
    });

    for (const bucket of buckets) {
      let byOpenTime = this.candles.get(bucket.key);
      if (!byOpenTime) {
        byOpenTime = new Map();
        this.candles.set(bucket.key, byOpenTime);
      }

      let candle = byOpenTime.get(bucket.openTime);
      if (!candle) {
        candle = {
          time: bucket.openTime / 1000,
          closeTime: bucket.openTime + bucket.intervalMs - 1,
          open: trade.price,
          high: trade.price,
          low: trade.price,
          close: trade.price,
          volume: 0,
          openTradeTime: trade.tradeTime,
          openTradeId: trade.aggregateTradeId,
          closeTradeTime: trade.tradeTime,
          closeTradeId: trade.aggregateTradeId,
        };
        byOpenTime.set(bucket.openTime, candle);
      }

      if (
        trade.tradeTime < candle.openTradeTime ||
        (trade.tradeTime === candle.openTradeTime &&
          trade.aggregateTradeId < candle.openTradeId)
      ) {
        candle.open = trade.price;
        candle.openTradeTime = trade.tradeTime;
        candle.openTradeId = trade.aggregateTradeId;
      }
      if (
        trade.tradeTime > candle.closeTradeTime ||
        (trade.tradeTime === candle.closeTradeTime &&
          trade.aggregateTradeId > candle.closeTradeId)
      ) {
        candle.close = trade.price;
        candle.closeTradeTime = trade.tradeTime;
        candle.closeTradeId = trade.aggregateTradeId;
      }
      candle.high = Math.max(candle.high, trade.price);
      candle.low = Math.min(candle.low, trade.price);
      candle.volume += trade.quantity;

      const latestOpenTime = this.latestOpenTimes.get(bucket.key);
      if (latestOpenTime === undefined || bucket.openTime > latestOpenTime) {
        this.latestOpenTimes.set(bucket.key, bucket.openTime);
      }
    }

    if (!seen) {
      this.seenTrades.set(
        trade.symbol,
        new Map([[trade.aggregateTradeId, { ...trade }]])
      );
    } else {
      seen.set(trade.aggregateTradeId, { ...trade });
    }

    return buckets.map(bucket => ({
      symbol: trade.symbol,
      interval: bucket.interval,
      candle: candleSnapshot(
        this.candles.get(bucket.key)!.get(bucket.openTime)!
      ),
      closed: false,
      synthetic: false,
    }));
  }

  prune(beforeTradeTime: number): void {
    if (!Number.isSafeInteger(beforeTradeTime) || beforeTradeTime < 0) {
      throw new CandleAggregationError(
        "INVALID_WATERMARK",
        "Prune watermark must be a non-negative integer"
      );
    }

    const symbols = new Set<string>(this.tradeWatermarks.keys());
    for (const symbol of this.seenTrades.keys()) symbols.add(symbol);
    for (const key of this.latestOpenTimes.keys()) {
      symbols.add(key.slice(0, key.indexOf("\0")));
    }

    for (const symbol of symbols) {
      const previous = this.tradeWatermarks.get(symbol);
      const watermark =
        previous === undefined
          ? beforeTradeTime
          : Math.max(previous, beforeTradeTime);
      this.tradeWatermarks.set(symbol, watermark);

      const seen = this.seenTrades.get(symbol);
      if (seen) {
        for (const [id, trade] of seen) {
          if (trade.tradeTime < watermark) seen.delete(id);
        }
        if (seen.size === 0) this.seenTrades.delete(symbol);
      }

      for (const interval of CANDLE_INTERVALS) {
        const key = bucketKey(symbol, interval);
        if (this.candles.get(key)?.size === 0) this.candles.delete(key);
      }
    }

    for (const marker of this.closedOpenTimes) {
      const openSeparator = marker.lastIndexOf("\0");
      const key = marker.slice(0, openSeparator);
      const intervalSeparator = key.indexOf("\0");
      const symbol = key.slice(0, intervalSeparator);
      const interval = key.slice(intervalSeparator + 1) as CandleInterval;
      const openTime = Number(marker.slice(openSeparator + 1));
      const watermark = this.tradeWatermarks.get(symbol);
      if (
        watermark !== undefined &&
        openTime + INTERVAL_MS[interval] - 1 < watermark
      ) {
        this.closedOpenTimes.delete(marker);
      }
    }
  }

  closeDue(now: number): CandleUpdate[] {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new CandleAggregationError(
        "INVALID_NOW",
        "Wall-clock time must be a non-negative integer"
      );
    }

    const due: { key: string; openTime: number; update: CandleUpdate }[] = [];
    for (const [key, byOpenTime] of this.candles) {
      const separator = key.indexOf("\0");
      const symbol = key.slice(0, separator);
      const interval = key.slice(separator + 1) as CandleInterval;
      for (const [openTime, candle] of byOpenTime) {
        if (candle.closeTime < now) {
          due.push({
            key,
            openTime,
            update: {
              symbol,
              interval,
              candle: candleSnapshot(candle),
              closed: true,
              synthetic: false,
            },
          });
        }
      }
    }

    due.sort(
      (left, right) =>
        left.update.candle.closeTime - right.update.candle.closeTime ||
        left.update.symbol.localeCompare(right.update.symbol) ||
        CANDLE_INTERVALS.indexOf(left.update.interval) -
          CANDLE_INTERVALS.indexOf(right.update.interval)
    );

    for (const item of due) {
      this.candles.get(item.key)!.delete(item.openTime);
      this.closedOpenTimes.add(`${item.key}\0${item.openTime}`);
    }
    return due.map(item => item.update);
  }

  private validateTrade(trade: AggregateTradeInput): void {
    if (
      trade.source !== this.source ||
      trade.sourceGeneration !== this.sourceGeneration
    ) {
      throw new CandleAggregationError(
        "STALE_SOURCE",
        "Trade belongs to a different source or generation"
      );
    }
    if (
      !trade.symbol ||
      !Number.isSafeInteger(trade.aggregateTradeId) ||
      trade.aggregateTradeId < 0 ||
      !Number.isSafeInteger(trade.tradeTime) ||
      trade.tradeTime < 0 ||
      !Number.isSafeInteger(trade.eventTime) ||
      trade.eventTime < 0 ||
      !Number.isFinite(trade.price) ||
      trade.price <= 0 ||
      !Number.isFinite(trade.quantity) ||
      trade.quantity <= 0
    ) {
      throw new CandleAggregationError(
        "INVALID_TRADE",
        "Trade contains invalid identity, time, price or quantity"
      );
    }
  }
}
