import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { fileURLToPath } from "node:url";
import * as schema from "@db/schema";
import type { CandleInterval, CandleUpdate } from "@contracts/trading";
import type { CandleRecoveryCursor } from "./candleRepository";

const testDatabaseUrl = process.env.TASK3_CANDLE_TEST_DATABASE_URL;
const describeDatabase = testDatabaseUrl ? describe : describe.skip;
if (testDatabaseUrl && new URL(testDatabaseUrl).pathname !== "/swing_sentinel_candle_task3_test") {
  throw new Error("Realtime candle integration tests require the dedicated swing_sentinel_candle_task3_test database");
}

const BASE = 1_800_000_000_000;
const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
};
const db = testDatabaseUrl ? drizzle(testDatabaseUrl, { mode: "planetscale", schema }) : null;
const independentPools: { end(): void | Promise<void> }[] = [];

function independentDb() {
  if (!testDatabaseUrl) throw new Error("TASK3_CANDLE_TEST_DATABASE_URL is required");
  const independent = drizzle(testDatabaseUrl, { mode: "planetscale", schema });
  independentPools.push(independent.$client);
  return independent;
}

async function repository(database = db) {
  if (!database) throw new Error("TASK3_CANDLE_TEST_DATABASE_URL is required");
  const { DrizzleCandleRepository } = await import("./candleRepository");
  return new DrizzleCandleRepository(database);
}

function update(openTime = BASE, interval: CandleInterval = "5m"): CandleUpdate {
  return {
    symbol: "BTCUSDT",
    interval,
    closed: true,
    synthetic: false,
    candle: {
      time: openTime / 1000,
      closeTime: openTime + INTERVAL_MS[interval] - 1,
      open: 100.12345678901234,
      high: 110.00000000000001,
      low: 90.00000000000001,
      close: 105.00000000000001,
      volume: 12.345678901234567,
    },
  };
}

function cursor(overrides: Partial<CandleRecoveryCursor> = {}): CandleRecoveryCursor {
  return {
    sourceGeneration: 7,
    lastAggregateTradeId: 123456789,
    lastTradeTime: BASE + 250,
    lastClosedTime: BASE + INTERVAL_MS["5m"] - 1,
    state: "LIVE_STREAMING",
    errorReason: null,
    ...overrides,
  };
}

async function existingTables() {
  if (!db) return new Set<string>();
  const result = await db.execute(sql`
    SELECT TABLE_NAME FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('market_bars', 'market_recovery_cursors')
  `);
  const rows = (result as unknown as [Array<{ TABLE_NAME: string }>])[0];
  return new Set(rows.map(row => row.TABLE_NAME));
}

beforeAll(async () => {
  if (!db) return;
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../db/migrations", import.meta.url)) });
});

beforeEach(async () => {
  if (!db) return;
  const tables = await existingTables();
  if (tables.has("market_recovery_cursors")) await db.execute(sql`DELETE FROM market_recovery_cursors`);
  if (tables.has("market_bars")) await db.execute(sql`DELETE FROM market_bars`);
});

afterAll(async () => {
  await Promise.all(independentPools.splice(0).map(pool => pool.end()));
  if (db) await db.$client.end();
});

describeDatabase("realtime candle MariaDB persistence", () => {
  it("migration 0018 creates decimal/bigint columns and enforces both unique identities", async () => {
    if (!db) throw new Error("database required");
    const result = await db.execute(sql`
      SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME IN ('market_bars', 'market_recovery_cursors')
    `);
    const columns = (result as unknown as [Array<{ TABLE_NAME: string; COLUMN_NAME: string; DATA_TYPE: string }>])[0];
    for (const name of ["open", "high", "low", "close", "volume"]) {
      expect(columns.find(column => column.TABLE_NAME === "market_bars" && column.COLUMN_NAME === name)?.DATA_TYPE)
        .toBe("decimal");
    }
    for (const name of ["open_time", "close_time"]) {
      expect(columns.find(column => column.TABLE_NAME === "market_bars" && column.COLUMN_NAME === name)?.DATA_TYPE)
        .toBe("bigint");
    }
    expect(columns.find(column => column.TABLE_NAME === "market_recovery_cursors"
      && column.COLUMN_NAME === "last_aggregate_trade_id")?.DATA_TYPE).toBe("bigint");

    await db.execute(sql`
      INSERT INTO market_bars
        (source, symbol, \`interval\`, open_time, close_time, open, high, low, close, volume, marker)
      VALUES ('MAINNET', 'BTCUSDT', '5m', ${BASE}, ${BASE + 299_999}, 1, 1, 1, 1, 1, 'TRADE')
    `);
    await expect(db.execute(sql`
      INSERT INTO market_bars
        (source, symbol, \`interval\`, open_time, close_time, open, high, low, close, volume, marker)
      VALUES ('MAINNET', 'BTCUSDT', '5m', ${BASE}, ${BASE + 299_999}, 2, 2, 2, 2, 2, 'TRADE')
    `)).rejects.toMatchObject({ cause: { code: "ER_DUP_ENTRY" } });

    await db.execute(sql`
      INSERT INTO market_recovery_cursors (source, symbol, source_generation, state)
      VALUES ('MAINNET', 'BTCUSDT', 1, 'BOOTSTRAPPING')
    `);
    await expect(db.execute(sql`
      INSERT INTO market_recovery_cursors (source, symbol, source_generation, state)
      VALUES ('MAINNET', 'BTCUSDT', 2, 'RECOVERING')
    `)).rejects.toMatchObject({ cause: { code: "ER_DUP_ENTRY" } });
  });

  it("upserts closed bars idempotently, preserves decimal values and restores SYNTHETIC_EMPTY after restart", async () => {
    const store = await repository();
    const original = update();
    await store.saveClosedBars("MAINNET", "BTCUSDT", "5m", [original]);
    const corrected = update();
    corrected.candle = { ...corrected.candle, close: 106.25, volume: 0.000000000000000001 };
    corrected.synthetic = true;
    await store.saveClosedBars("MAINNET", "BTCUSDT", "5m", [corrected]);

    const restarted = await repository(independentDb());
    expect(await restarted.loadBars("MAINNET", "BTCUSDT", "5m", 10)).toEqual([corrected]);
    if (!db) throw new Error("database required");
    const stored = await db.execute(sql`SELECT marker, close, volume FROM market_bars`);
    expect((stored as unknown as [Array<{ marker: string; close: string; volume: string }>])[0]).toEqual([{
      marker: "SYNTHETIC_EMPTY",
      close: "106.250000000000000000000000000000",
      volume: "0.000000000000000001000000000000",
    }]);
  });

  it("rejects forming bars instead of persisting them as confirmed history", async () => {
    const store = await repository();
    const forming = { ...update(), closed: false };

    await expect(store.saveClosedBars("MAINNET", "BTCUSDT", "5m", [forming])).rejects.toThrow(/closed/);

    expect(await store.loadBars("MAINNET", "BTCUSDT", "5m", 10)).toEqual([]);
  });

  it("isolates identical symbols and open times by source and interval", async () => {
    const store = await repository();
    const mainnet = update();
    const testnet = { ...update(), candle: { ...update().candle, close: 201 } };
    const hourly = { ...update(BASE, "1h"), candle: { ...update(BASE, "1h").candle, close: 301 } };
    await store.saveClosedBars("MAINNET", "BTCUSDT", "5m", [mainnet]);
    await store.saveClosedBars("TESTNET", "BTCUSDT", "5m", [testnet]);
    await store.saveClosedBars("MAINNET", "BTCUSDT", "1h", [hourly]);

    expect(await store.loadBars("MAINNET", "BTCUSDT", "5m", 10)).toEqual([mainnet]);
    expect(await store.loadBars("TESTNET", "BTCUSDT", "5m", 10)).toEqual([testnet]);
    expect(await store.loadBars("MAINNET", "BTCUSDT", "1h", 10)).toEqual([hourly]);
    expect(await store.loadBars("MAINNET", "ETHUSDT", "5m", 10)).toEqual([]);
  });

  it("loads the latest limited bars in chronological order", async () => {
    const store = await repository();
    const bars = [update(BASE + 600_000), update(BASE), update(BASE + 300_000)];
    await store.saveClosedBars("MAINNET", "BTCUSDT", "5m", bars);

    expect(await store.loadBars("MAINNET", "BTCUSDT", "5m", 2)).toEqual([
      update(BASE + 300_000),
      update(BASE + 600_000),
    ]);
  });

  it("persists independent source cursors and atomically commits each cursor with mixed-interval bars", async () => {
    const store = await repository();
    const mainnetCursor = cursor();
    const testnetCursor = cursor({ sourceGeneration: 3, state: "RECOVERING", errorReason: "gap" });
    await store.saveCursorAndBars("MAINNET", "BTCUSDT", mainnetCursor, [update(), update(BASE, "1h")]);
    await store.saveCursorAndBars("TESTNET", "BTCUSDT", testnetCursor, []);

    expect(await store.loadCursor("MAINNET", "BTCUSDT")).toEqual(mainnetCursor);
    expect(await store.loadCursor("TESTNET", "BTCUSDT")).toEqual(testnetCursor);
    expect(await store.loadCursor("MAINNET", "ETHUSDT")).toBeNull();
    expect(await store.loadBars("MAINNET", "BTCUSDT", "5m", 10)).toEqual([update()]);
    expect(await store.loadBars("MAINNET", "BTCUSDT", "1h", 10)).toEqual([update(BASE, "1h")]);
  });

  it("rolls back the cursor and every batch when a later database write fails", async () => {
    const store = await repository();
    const previous = cursor({ lastAggregateTradeId: 1, state: "RECOVERING", errorReason: "previous" });
    await store.saveCursorAndBars("MAINNET", "BTCUSDT", previous, []);
    const valid = Array.from({ length: 500 }, (_, index) => update(BASE + index * 300_000));
    const overflow = update(BASE + 500 * 300_000);
    overflow.candle = { ...overflow.candle, high: 1e40 };

    await expect(store.saveCursorAndBars("MAINNET", "BTCUSDT", cursor({
      lastAggregateTradeId: 999,
      errorReason: null,
    }), [...valid, overflow])).rejects.toThrow();

    expect(await store.loadCursor("MAINNET", "BTCUSDT")).toEqual(previous);
    expect(await store.loadBars("MAINNET", "BTCUSDT", "5m", 10)).toEqual([]);
  });

  it("retains at least 220 4H bars and the complete seven-day 5M ATR window", async () => {
    const store = await repository();
    const fourHourBars = Array.from({ length: 222 }, (_, index) => update(BASE + index * INTERVAL_MS["4h"], "4h"));
    const fiveMinuteBars = Array.from({ length: 2020 }, (_, index) => update(BASE + index * INTERVAL_MS["5m"], "5m"));
    await store.saveClosedBars("MAINNET", "BTCUSDT", "4h", fourHourBars);
    await store.saveClosedBars("MAINNET", "BTCUSDT", "5m", fiveMinuteBars);

    const retained4h = await store.loadBars("MAINNET", "BTCUSDT", "4h", 300);
    const retained5m = await store.loadBars("MAINNET", "BTCUSDT", "5m", 2100);
    expect(retained4h).toHaveLength(220);
    expect(retained4h[0]).toEqual(fourHourBars[2]);
    expect(retained5m).toHaveLength(2016);
    expect(retained5m[0]).toEqual(fiveMinuteBars[4]);
    expect(retained5m.at(-1)!.candle.closeTime - retained5m[0].candle.time * 1000 + 1)
      .toBe(7 * 24 * 60 * 60 * 1000);
  });
});
