import { asc, eq, sql } from "drizzle-orm";
import { liveAccountingCursors, liveLedgerEntries } from "@db/schema";
import type {
  BinanceIncome,
  BinanceUserTrade,
  IncomeParams,
  LiveOrderGateway,
  UserTradesParams,
} from "./binanceSigned";
import { decimal, type DecimalString } from "./decimal";
import type { LiveDatabase } from "./livePersistence";

export interface IncomeClient {
  income(params?: IncomeParams): Promise<BinanceIncome[]>;
}

export interface UserTradesClient {
  userTrades(params: UserTradesParams): Promise<BinanceUserTrade[]>;
}

export function withFullUserTradePagination(gateway: LiveOrderGateway, limit = 1_000): LiveOrderGateway {
  return {
    placeOrder: (request) => gateway.placeOrder(request),
    cancelOrder: (request) => gateway.cancelOrder(request),
    queryOrder: (request) => gateway.queryOrder(request),
    userTrades: (params) => fetchAllUserTrades(gateway, params, limit),
    positionRisk: gateway.positionRisk ? (symbol) => gateway.positionRisk!(symbol) : undefined,
  };
}

export interface LiveLedgerEntry {
  id: string;
  exchangeTransactionId: string;
  symbol: string | null;
  asset: string;
  entryType: string;
  amount: DecimalString;
  occurredAt: number;
}

export type NewLiveLedgerEntry = Omit<LiveLedgerEntry, "id">;

export interface LiveAccountingStore {
  recordLedgerEntry(entry: NewLiveLedgerEntry): Promise<boolean>;
  listLedgerEntries(): Promise<LiveLedgerEntry[]>;
  getCursor(scope: string): Promise<string | null>;
  advanceCursor(scope: string, cursor: string): Promise<void>;
}

function validCursor(cursor: string): string {
  if (!/^\d+$/.test(cursor)) throw new Error("Accounting cursor must be a non-negative integer");
  return cursor;
}

export class InMemoryAccountingStore implements LiveAccountingStore {
  private readonly entries = new Map<string, LiveLedgerEntry>();
  private readonly cursors = new Map<string, string>();

  async recordLedgerEntry(entry: NewLiveLedgerEntry): Promise<boolean> {
    if (this.entries.has(entry.exchangeTransactionId)) return false;
    this.entries.set(entry.exchangeTransactionId, { ...entry, id: crypto.randomUUID() });
    return true;
  }

  async listLedgerEntries(): Promise<LiveLedgerEntry[]> {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  async getCursor(scope: string): Promise<string | null> {
    return this.cursors.get(scope) ?? null;
  }

  async advanceCursor(scope: string, cursor: string): Promise<void> {
    validCursor(cursor);
    const current = this.cursors.get(scope);
    if (current === undefined || BigInt(cursor) > BigInt(current)) this.cursors.set(scope, cursor);
  }
}

function duplicateEntry(error: unknown): boolean {
  const cause = (error as { cause?: unknown })?.cause;
  return (error as { code?: unknown })?.code === "ER_DUP_ENTRY"
    || (cause !== undefined && duplicateEntry(cause));
}

export class DrizzleAccountingStore implements LiveAccountingStore {
  private readonly db: LiveDatabase;

  constructor(db: LiveDatabase) {
    this.db = db;
  }

  async recordLedgerEntry(entry: NewLiveLedgerEntry): Promise<boolean> {
    try {
      await this.db.insert(liveLedgerEntries).values({
        id: crypto.randomUUID(),
        exchangeTransactionId: entry.exchangeTransactionId,
        symbol: entry.symbol,
        asset: entry.asset,
        entryType: entry.entryType,
        amount: decimal(entry.amount),
        occurredAt: new Date(entry.occurredAt),
      });
      return true;
    } catch (error) {
      if (duplicateEntry(error)) return false;
      throw error;
    }
  }

  async listLedgerEntries(): Promise<LiveLedgerEntry[]> {
    const rows = await this.db.select().from(liveLedgerEntries)
      .orderBy(asc(liveLedgerEntries.occurredAt), asc(liveLedgerEntries.id));
    return rows.map((row) => ({
      id: row.id,
      exchangeTransactionId: row.exchangeTransactionId,
      symbol: row.symbol,
      asset: row.asset,
      entryType: row.entryType,
      amount: row.amount,
      occurredAt: row.occurredAt.getTime(),
    }));
  }

  async getCursor(scope: string): Promise<string | null> {
    const rows = await this.db.select({ cursor: liveAccountingCursors.cursor })
      .from(liveAccountingCursors).where(eq(liveAccountingCursors.scope, scope)).limit(1);
    return rows[0]?.cursor ?? null;
  }

  async advanceCursor(scope: string, cursor: string): Promise<void> {
    validCursor(cursor);
    await this.db.insert(liveAccountingCursors).values({ scope, cursor }).onDuplicateKeyUpdate({
      set: {
        cursor: sql`GREATEST(CAST(${liveAccountingCursors.cursor} AS UNSIGNED), CAST(${cursor} AS UNSIGNED))`,
      },
    });
  }
}

function pageLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000) {
    throw new Error("Accounting page limit must be an integer from 1 to 1000");
  }
  return value;
}

const ACCOUNTING_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

export async function fetchAllUserTrades(
  client: UserTradesClient,
  params: UserTradesParams,
  limit = 1_000,
): Promise<BinanceUserTrade[]> {
  pageLimit(limit);
  const records: BinanceUserTrade[] = [];
  const seen = new Set<string>();
  const bounded = params.startTime !== undefined && params.endTime !== undefined;
  const finalEnd = params.endTime;
  let windowStart = params.startTime;
  let windowEnd = bounded && windowStart !== undefined && finalEnd !== undefined
    ? Math.min(windowStart + ACCOUNTING_HISTORY_WINDOW_MS - 1, finalEnd)
    : finalEnd;
  while (true) {
    let fromId = params.fromId;
    while (true) {
      const page = await client.userTrades({ ...params, startTime: windowStart, endTime: windowEnd, fromId, limit });
      for (const record of page) {
        if (!Number.isSafeInteger(record.id) || record.id < 0) throw new Error("Invalid exchange trade ID");
        const key = `${record.symbol}:${record.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          records.push(record);
        }
      }
      if (page.length < limit) break;
      const lastId = page[page.length - 1]?.id;
      if (!Number.isSafeInteger(lastId) || lastId >= Number.MAX_SAFE_INTEGER) {
        throw new Error("Cannot advance userTrades pagination");
      }
      const nextFromId = lastId + 1;
      if (fromId !== undefined && nextFromId <= fromId) throw new Error("Cannot advance userTrades pagination");
      fromId = nextFromId;
    }
    if (!bounded || windowEnd === undefined || finalEnd === undefined || windowEnd >= finalEnd) return records;
    windowStart = windowEnd + 1;
    windowEnd = Math.min(windowStart + ACCOUNTING_HISTORY_WINDOW_MS - 1, finalEnd);
  }
}

export async function fetchAllIncome(
  client: IncomeClient,
  params: IncomeParams = {},
  limit = 1_000,
): Promise<BinanceIncome[]> {
  pageLimit(limit);
  const records: BinanceIncome[] = [];
  const seen = new Set<string>();
  const bounded = params.startTime !== undefined && params.endTime !== undefined;
  const finalEnd = params.endTime;
  let windowStart = params.startTime;
  let windowEnd = bounded && windowStart !== undefined && finalEnd !== undefined
    ? Math.min(windowStart + ACCOUNTING_HISTORY_WINDOW_MS - 1, finalEnd)
    : finalEnd;
  while (true) {
    let cursor = windowStart;
    while (true) {
      const page = await client.income({ ...params, startTime: cursor, endTime: windowEnd, limit });
      for (const record of page) {
        const validTransactionId = typeof record.tranId === "string"
          ? /^\d+$/.test(record.tranId)
          : Number.isSafeInteger(record.tranId) && record.tranId >= 0;
        if (!Number.isSafeInteger(record.time) || record.time < 0 || !validTransactionId) {
          throw new Error("Invalid income pagination record");
        }
        const key = String(record.tranId);
        if (!seen.has(key)) {
          seen.add(key);
          records.push(record);
        }
      }
      if (page.length < limit) break;
      const lastTime = page[page.length - 1]?.time;
      if (!Number.isSafeInteger(lastTime)) throw new Error("Cannot advance income pagination");
      if (page.every((record) => record.time === lastTime)) {
        throw new Error("Cannot paginate a full income page with the same timestamp");
      }
      if (cursor !== undefined && lastTime <= cursor) throw new Error("Cannot advance income pagination");
      cursor = lastTime;
    }
    if (!bounded || windowEnd === undefined || finalEnd === undefined || windowEnd >= finalEnd) return records;
    windowStart = windowEnd + 1;
    windowEnd = Math.min(windowStart + ACCOUNTING_HISTORY_WINDOW_MS - 1, finalEnd);
  }
}

export async function syncIncome(
  client: IncomeClient,
  store: LiveAccountingStore,
  params: IncomeParams = {},
  limit = 1_000,
): Promise<{ fetched: number; inserted: number; latestTime: number | null }> {
  const records = await fetchAllIncome(client, params, limit);
  let inserted = 0;
  for (const record of records) {
    if (["COMMISSION", "REALIZED_PNL"].includes(record.incomeType) && record.tradeId?.trim()) continue;
    if (await store.recordLedgerEntry({
      exchangeTransactionId: String(record.tranId),
      symbol: record.symbol || null,
      asset: record.asset,
      entryType: record.incomeType,
      amount: decimal(record.income),
      occurredAt: record.time,
    })) inserted += 1;
  }
  const latestTime = records.reduce<number | null>(
    (latest, record) => latest === null || record.time > latest ? record.time : latest, null,
  );
  return { fetched: records.length, inserted, latestTime };
}

export async function syncUserTrades(
  client: UserTradesClient,
  store: LiveAccountingStore,
  params: UserTradesParams,
  limit = 1_000,
): Promise<{ fetched: number; inserted: number; latestTradeId: number | null }> {
  const records = await fetchAllUserTrades(client, params, limit);
  let inserted = 0;
  for (const record of records) {
    const entries: NewLiveLedgerEntry[] = [
      {
        exchangeTransactionId: `${record.symbol}:${record.id}:COMMISSION`,
        symbol: record.symbol,
        asset: record.commissionAsset,
        entryType: "COMMISSION",
        amount: decimal(record.commission),
        occurredAt: record.time,
      },
      {
        exchangeTransactionId: `${record.symbol}:${record.id}:REALIZED_PNL`,
        symbol: record.symbol,
        asset: "USDT",
        entryType: "REALIZED_PNL",
        amount: decimal(record.realizedPnl),
        occurredAt: record.time,
      },
    ];
    for (const entry of entries) {
      if (await store.recordLedgerEntry(entry)) inserted += 1;
    }
  }
  const latestTradeId = records.reduce<number | null>(
    (latest, record) => latest === null || record.id > latest ? record.id : latest, null,
  );
  return { fetched: records.length, inserted, latestTradeId };
}

export interface LiveAccountingSynchronizerOptions {
  client: IncomeClient & UserTradesClient;
  store: LiveAccountingStore;
  incomeParams: IncomeParams;
  symbols: string[];
  limit?: number;
}

function cursorNumber(cursor: string): number {
  const value = Number(validCursor(cursor));
  if (!Number.isSafeInteger(value)) throw new Error("Accounting cursor exceeds the supported integer range");
  return value;
}

export class LiveAccountingSynchronizer {
  private readonly options: LiveAccountingSynchronizerOptions;

  constructor(options: LiveAccountingSynchronizerOptions) {
    this.options = options;
  }

  async synchronize(): Promise<void> {
    const { client, store, incomeParams, symbols, limit } = this.options;
    const incomeCursor = await store.getCursor("INCOME");
    const income = await syncIncome(client, store, incomeCursor === null ? incomeParams : {
      ...incomeParams,
      startTime: Math.max(cursorNumber(incomeCursor), incomeParams.startTime ?? 0),
    }, limit);
    if (income.latestTime !== null) await store.advanceCursor("INCOME", String(income.latestTime));
    for (const symbol of new Set(symbols)) {
      const scope = `USER_TRADES:${symbol}`;
      const cursor = await store.getCursor(scope);
      const fromId = cursor === null ? undefined : cursorNumber(cursor) + 1;
      if (cursor !== null && !Number.isSafeInteger(fromId)) {
        throw new Error("Cannot advance userTrades accounting cursor");
      }
      const trades = await syncUserTrades(client, store, cursor === null ? {
        symbol,
        startTime: incomeParams.startTime,
        endTime: incomeParams.endTime,
      } : { symbol, fromId }, limit);
      if (trades.latestTradeId !== null) await store.advanceCursor(scope, String(trades.latestTradeId));
    }
  }
}
