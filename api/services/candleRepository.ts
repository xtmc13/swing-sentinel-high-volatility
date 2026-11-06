import { and, desc, eq, sql } from "drizzle-orm";
import type { CandleInterval, CandleUpdate, DataSource } from "@contracts/trading";
import { marketBars, marketRecoveryCursors } from "@db/schema";
import { getDb } from "../queries/connection";

const RETENTION: Record<CandleInterval, number> = {
  "1m": 220,
  "5m": 2016,
  "15m": 220,
  "1h": 220,
  "4h": 220,
};
const INTERVALS = new Set<CandleInterval>(["1m", "5m", "15m", "1h", "4h"]);
const RECOVERY_STATES = new Set<CandleRecoveryState>([
  "BOOTSTRAPPING",
  "LIVE_STREAMING",
  "RECOVERING",
  "STOPPED",
]);

export type CandleRecoveryState = "BOOTSTRAPPING" | "LIVE_STREAMING" | "RECOVERING" | "STOPPED";

export interface CandleRecoveryCursor {
  sourceGeneration: number;
  lastAggregateTradeId: number | null;
  lastTradeTime: number | null;
  lastClosedTime: number | null;
  state: CandleRecoveryState;
  errorReason: string | null;
}

export interface CandleRepository {
  loadBars(source: DataSource, symbol: string, interval: CandleInterval, limit: number): Promise<CandleUpdate[]>;
  saveClosedBars(source: DataSource, symbol: string, interval: CandleInterval, bars: CandleUpdate[]): Promise<void>;
  loadCursor(source: DataSource, symbol: string): Promise<CandleRecoveryCursor | null>;
  saveCursorAndBars(
    source: DataSource,
    symbol: string,
    cursor: CandleRecoveryCursor,
    bars: CandleUpdate[],
  ): Promise<void>;
}

type Database = ReturnType<typeof getDb>;
type WriteConnection = Pick<Database, "insert" | "execute">;

function assertIdentity(source: DataSource, symbol: string): void {
  if ((source !== "MAINNET" && source !== "TESTNET") || !symbol || symbol.length > 24) {
    throw new Error("Invalid candle source or symbol");
  }
}

function assertInterval(interval: CandleInterval): void {
  if (!INTERVALS.has(interval)) throw new Error("Invalid candle interval");
}

function nullableMillisecond(value: number | null, name: string): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`Invalid ${name}`);
  }
}

function validateCursor(cursor: CandleRecoveryCursor): void {
  nullableMillisecond(cursor.lastAggregateTradeId, "aggregate trade ID");
  nullableMillisecond(cursor.lastTradeTime, "trade time");
  nullableMillisecond(cursor.lastClosedTime, "closed time");
  if (!Number.isSafeInteger(cursor.sourceGeneration) || cursor.sourceGeneration < 0
    || !RECOVERY_STATES.has(cursor.state)) {
    throw new Error("Invalid recovery cursor");
  }
}

function barValues(source: DataSource, symbol: string, interval: CandleInterval, update: CandleUpdate) {
  if (!update.closed) throw new Error("Only closed candles may be persisted");
  if (update.symbol !== symbol || update.interval !== interval) {
    throw new Error("Candle identity does not match its repository key");
  }
  const { candle } = update;
  if (!Number.isSafeInteger(candle.time) || candle.time < 0
    || !Number.isSafeInteger(candle.closeTime) || candle.closeTime < candle.time * 1000
    || ![candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite)) {
    throw new Error("Invalid candle contents");
  }
  return {
    source,
    symbol,
    interval,
    openTime: candle.time * 1000,
    closeTime: candle.closeTime,
    open: String(candle.open),
    high: String(candle.high),
    low: String(candle.low),
    close: String(candle.close),
    volume: String(candle.volume),
    marker: update.synthetic ? "SYNTHETIC_EMPTY" : "TRADE",
  };
}

async function prune(connection: WriteConnection, source: DataSource, symbol: string, interval: CandleInterval) {
  const retained = RETENTION[interval];
  await connection.execute(sql`
    DELETE FROM market_bars
    WHERE source = ${source} AND symbol = ${symbol} AND \`interval\` = ${interval}
      AND open_time < (
        SELECT open_time FROM (
          SELECT open_time FROM market_bars
          WHERE source = ${source} AND symbol = ${symbol} AND \`interval\` = ${interval}
          ORDER BY open_time DESC LIMIT 1 OFFSET ${retained - 1}
        ) AS retention_cutoff
      )
  `);
}

async function writeBars(
  connection: WriteConnection,
  source: DataSource,
  symbol: string,
  bars: CandleUpdate[],
): Promise<void> {
  const intervals = new Set<CandleInterval>();
  const values = bars.map(update => {
    assertInterval(update.interval);
    intervals.add(update.interval);
    return barValues(source, symbol, update.interval, update);
  });
  for (let offset = 0; offset < values.length; offset += 500) {
    await connection.insert(marketBars).values(values.slice(offset, offset + 500)).onDuplicateKeyUpdate({
      set: {
        closeTime: sql`VALUES(close_time)`,
        open: sql`VALUES(\`open\`)`,
        high: sql`VALUES(high)`,
        low: sql`VALUES(low)`,
        close: sql`VALUES(close)`,
        volume: sql`VALUES(volume)`,
        marker: sql`VALUES(marker)`,
      },
    });
  }
  for (const interval of intervals) await prune(connection, source, symbol, interval);
}

export class DrizzleCandleRepository implements CandleRepository {
  private readonly database?: Database;

  constructor(database?: Database) {
    this.database = database;
  }

  private connection() {
    return this.database ?? getDb();
  }

  async loadBars(
    source: DataSource,
    symbol: string,
    interval: CandleInterval,
    limit: number,
  ): Promise<CandleUpdate[]> {
    assertIdentity(source, symbol);
    assertInterval(interval);
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Candle limit must be positive");
    const rows = await this.connection().select().from(marketBars)
      .where(and(
        eq(marketBars.source, source),
        eq(marketBars.symbol, symbol),
        eq(marketBars.interval, interval),
      ))
      .orderBy(desc(marketBars.openTime))
      .limit(limit);
    return rows.reverse().map(row => ({
      symbol: row.symbol,
      interval: row.interval as CandleInterval,
      closed: true,
      synthetic: row.marker === "SYNTHETIC_EMPTY",
      candle: {
        time: row.openTime / 1000,
        closeTime: row.closeTime,
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volume: Number(row.volume),
      },
    }));
  }

  async saveClosedBars(
    source: DataSource,
    symbol: string,
    interval: CandleInterval,
    bars: CandleUpdate[],
  ): Promise<void> {
    assertIdentity(source, symbol);
    assertInterval(interval);
    for (const bar of bars) barValues(source, symbol, interval, bar);
    await this.connection().transaction(async tx => {
      await writeBars(tx, source, symbol, bars);
    });
  }

  async loadCursor(source: DataSource, symbol: string): Promise<CandleRecoveryCursor | null> {
    assertIdentity(source, symbol);
    const row = (await this.connection().select().from(marketRecoveryCursors)
      .where(and(
        eq(marketRecoveryCursors.source, source),
        eq(marketRecoveryCursors.symbol, symbol),
      ))
      .limit(1))[0];
    return row ? {
      sourceGeneration: row.sourceGeneration,
      lastAggregateTradeId: row.lastAggregateTradeId,
      lastTradeTime: row.lastTradeTime,
      lastClosedTime: row.lastClosedTime,
      state: row.state as CandleRecoveryState,
      errorReason: row.errorReason,
    } : null;
  }

  async saveCursorAndBars(
    source: DataSource,
    symbol: string,
    cursor: CandleRecoveryCursor,
    bars: CandleUpdate[],
  ): Promise<void> {
    assertIdentity(source, symbol);
    validateCursor(cursor);
    for (const bar of bars) barValues(source, symbol, bar.interval, bar);
    await this.connection().transaction(async tx => {
      await tx.insert(marketRecoveryCursors).values({ source, symbol, ...cursor }).onDuplicateKeyUpdate({
        set: {
          lastAggregateTradeId: sql`VALUES(last_aggregate_trade_id)`,
          lastTradeTime: sql`VALUES(last_trade_time)`,
          lastClosedTime: sql`VALUES(last_closed_time)`,
          sourceGeneration: sql`VALUES(source_generation)`,
          state: sql`VALUES(state)`,
          errorReason: sql`VALUES(error_reason)`,
        },
      });
      await writeBars(tx, source, symbol, bars);
    });
  }
}
