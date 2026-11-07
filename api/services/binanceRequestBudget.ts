import { eq, sql } from "drizzle-orm";
import type { DataSource } from "@contracts/trading";
import { exchangeRateCooldowns } from "@db/schema";
import { env } from "../lib/env";
import { getDb } from "../queries/connection";

const WINDOW_MS = 60_000;
const DEFAULT_WEIGHT_LIMIT = 1920;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;

export interface BinanceCooldown {
  blockedUntil: number;
  reason: string;
}

export interface BinanceCooldownStore {
  read(source: DataSource): Promise<BinanceCooldown | null>;
  write(source: DataSource, cooldown: BinanceCooldown): Promise<void>;
}

export class BinanceCooldownError extends Error {
  readonly source: DataSource;
  readonly blockedUntil: number;
  readonly reason: string;
  readonly retryable = false;

  constructor(source: DataSource, cooldown: BinanceCooldown) {
    super(`Binance ${source} REST cooldown active until ${cooldown.blockedUntil}: ${cooldown.reason}`);
    this.name = "BinanceCooldownError";
    this.source = source;
    this.blockedUntil = cooldown.blockedUntil;
    this.reason = cooldown.reason;
  }
}

export class InMemoryBinanceCooldownStore implements BinanceCooldownStore {
  private readonly cooldowns = new Map<DataSource, BinanceCooldown>();

  async read(source: DataSource): Promise<BinanceCooldown | null> {
    const cooldown = this.cooldowns.get(source);
    return cooldown ? { ...cooldown } : null;
  }

  async write(source: DataSource, cooldown: BinanceCooldown): Promise<void> {
    const current = this.cooldowns.get(source);
    if (!current || cooldown.blockedUntil >= current.blockedUntil) {
      this.cooldowns.set(source, { ...cooldown });
    }
  }
}

export class DrizzleBinanceCooldownStore implements BinanceCooldownStore {
  private readonly database?: ReturnType<typeof getDb>;

  constructor(database?: ReturnType<typeof getDb>) {
    this.database = database;
  }

  private connection() {
    return this.database ?? getDb();
  }

  async read(source: DataSource): Promise<BinanceCooldown | null> {
    const row = (await this.connection().select().from(exchangeRateCooldowns)
      .where(eq(exchangeRateCooldowns.source, source)).limit(1))[0];
    return row ? { blockedUntil: row.blockedUntil, reason: row.reason } : null;
  }

  async write(source: DataSource, cooldown: BinanceCooldown): Promise<void> {
    await this.connection().insert(exchangeRateCooldowns).values({ source, ...cooldown }).onDuplicateKeyUpdate({
      set: {
        blockedUntil: sql`GREATEST(VALUES(blocked_until), blocked_until)`,
        reason: sql`IF(VALUES(blocked_until) >= blocked_until, VALUES(reason), reason)`,
      },
    });
  }
}

interface BinanceRequestBudgetOptions {
  store?: BinanceCooldownStore;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  weightLimitPerMinute?: number;
}

interface WeightWindow {
  startedAt: number;
  used: number;
}

export interface BinanceRequestBudgetTelemetry {
  source: DataSource;
  usedWeight: number;
  weightLimit: number;
  windowStartedAt: number;
  windowMs: number;
}

function assertSource(source: DataSource): void {
  if (source !== "MAINNET" && source !== "TESTNET") throw new Error("Invalid Binance data source");
}

function bodyText(body: unknown): string {
  if (typeof body === "string") return body;
  if (body === undefined) return "";
  try {
    return JSON.stringify(body) ?? "";
  } catch {
    return "";
  }
}

function retryAfterMs(headers: Headers, now: number): number | null {
  const value = headers.get("Retry-After")?.trim();
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function bannedUntil(body: unknown): number | null {
  const match = /banned[-\s]+until["'\s:=]*(\d{10,16})/i.exec(bodyText(body));
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value)) return null;
  const milliseconds = value < 1_000_000_000_000 ? value * 1000 : value;
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

function usedWeight(headers: Headers): number | null {
  let maximum: number | null = null;
  for (const [name, value] of headers.entries()) {
    if (!/^x-mbx-used-weight(?:-\d+[smh])?$/i.test(name)) continue;
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 0) maximum = Math.max(maximum ?? 0, parsed);
  }
  return maximum;
}

export class BinanceRequestBudget {
  private readonly store: BinanceCooldownStore;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly weightLimitPerMinute: number;
  private readonly windows = new Map<DataSource, WeightWindow>();
  private readonly queues = new Map<DataSource, Promise<void>>();
  private readonly cooldowns = new Map<DataSource, BinanceCooldown>();

  constructor(options: BinanceRequestBudgetOptions = {}) {
    this.store = options.store ?? (env.databaseUrl
      ? new DrizzleBinanceCooldownStore()
      : new InMemoryBinanceCooldownStore());
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.weightLimitPerMinute = options.weightLimitPerMinute ?? DEFAULT_WEIGHT_LIMIT;
    if (!Number.isSafeInteger(this.weightLimitPerMinute) || this.weightLimitPerMinute < 1) {
      throw new Error("Binance weight limit must be a positive safe integer");
    }
  }

  async beforeRequest(source: DataSource, weight: number, now?: number): Promise<void> {
    assertSource(source);
    if (!Number.isSafeInteger(weight) || weight < 1) throw new Error("Binance request weight must be positive");
    if (now !== undefined && (!Number.isSafeInteger(now) || now < 0)) throw new Error("Invalid Binance request time");
    const previous = this.queues.get(source) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.admit(source, weight, now));
    this.queues.set(source, current);
    try {
      await current;
    } finally {
      if (this.queues.get(source) === current) this.queues.delete(source);
    }
  }

  private async currentCooldown(source: DataSource): Promise<BinanceCooldown | null> {
    const persisted = await this.store.read(source);
    const local = this.cooldowns.get(source);
    if (!local || (persisted && persisted.blockedUntil > local.blockedUntil)) return persisted;
    return local;
  }

  private async admit(source: DataSource, weight: number, suppliedNow?: number): Promise<void> {
    let now = suppliedNow ?? this.now();
    let cooldown = await this.currentCooldown(source);
    if (cooldown && cooldown.blockedUntil > now) throw new BinanceCooldownError(source, cooldown);

    let window = this.windows.get(source);
    if (!window || now < window.startedAt || now - window.startedAt >= WINDOW_MS) {
      window = { startedAt: now, used: 0 };
      this.windows.set(source, window);
    }
    if (window.used + weight > this.weightLimitPerMinute) {
      const wait = window.startedAt + WINDOW_MS - now;
      await this.sleep(wait);
      now = suppliedNow === undefined ? this.now() : now + wait;
      cooldown = await this.currentCooldown(source);
      if (cooldown && cooldown.blockedUntil > now) throw new BinanceCooldownError(source, cooldown);
      window = { startedAt: now, used: 0 };
      this.windows.set(source, window);
    }
    window.used += weight;
  }

  async recordResponse(
    source: DataSource,
    status: number,
    headers: Headers,
    body?: unknown,
    now = this.now(),
  ): Promise<void> {
    assertSource(source);
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid Binance response time");
    const reportedWeight = usedWeight(headers);
    if (reportedWeight !== null) {
      let window = this.windows.get(source);
      if (!window || now < window.startedAt || now - window.startedAt >= WINDOW_MS) {
        window = { startedAt: now, used: 0 };
        this.windows.set(source, window);
      }
      window.used = Math.max(window.used, reportedWeight);
    }
    if (status !== 418 && status !== 429) return;

    const retryAfter = retryAfterMs(headers, now);
    const retryBlockedUntil = retryAfter === null ? null : now + retryAfter;
    const banned = status === 418 ? bannedUntil(body) : null;
    const candidates = [retryBlockedUntil, banned].filter((value): value is number =>
      value !== null && Number.isSafeInteger(value) && value >= 0
    );
    const blockedUntil = candidates.length
      ? Math.max(...candidates)
      : now + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    const cooldown = { blockedUntil, reason: `HTTP ${status}` };
    const local = this.cooldowns.get(source);
    if (!local || cooldown.blockedUntil >= local.blockedUntil) this.cooldowns.set(source, cooldown);
    await this.store.write(source, cooldown);
  }

  async getCooldown(source: DataSource): Promise<BinanceCooldown | null> {
    assertSource(source);
    const cooldown = await this.currentCooldown(source);
    return cooldown && cooldown.blockedUntil > this.now() ? cooldown : null;
  }

  getTelemetry(source: DataSource): BinanceRequestBudgetTelemetry {
    assertSource(source);
    const window = this.windows.get(source);
    return {
      source,
      usedWeight: window?.used ?? 0,
      weightLimit: this.weightLimitPerMinute,
      windowStartedAt: window?.startedAt ?? this.now(),
      windowMs: WINDOW_MS,
    };
  }
}

export function binanceEndpointWeight(path: string): number {
  const pathname = path.split("?", 1)[0];
  if (pathname === "/fapi/v2/account" || pathname === "/fapi/v2/positionRisk") return 5;
  if (pathname === "/fapi/v1/income") return 30;
  if (pathname === "/fapi/v1/openOrders" || pathname === "/fapi/v1/ticker/24hr"
    || pathname === "/fapi/v1/ticker/bookTicker") return 40;
  if (pathname === "/fapi/v1/depth") return 20;
  if (pathname === "/fapi/v1/klines" || pathname === "/fapi/v1/premiumIndex") return 10;
  if (pathname === "/fapi/v1/userTrades") return 5;
  return 1;
}

export const binanceRequestBudget = new BinanceRequestBudget();
