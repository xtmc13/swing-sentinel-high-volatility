import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { fileURLToPath } from "node:url";
import * as schema from "@db/schema";
import { exchangeRateCooldowns } from "@db/schema";
import { BinanceRequestBudget, DrizzleBinanceCooldownStore } from "./binanceRequestBudget";

const testDatabaseUrl = process.env.TASK1_TEST_DATABASE_URL;
const describeDatabase = testDatabaseUrl ? describe : describe.skip;
if (testDatabaseUrl && new URL(testDatabaseUrl).pathname !== "/swing_sentinel_task1_test") {
  throw new Error("Task 1 integration tests require the dedicated swing_sentinel_task1_test database");
}

const NOW = 1_800_000_000_000;
const db = testDatabaseUrl ? drizzle(testDatabaseUrl, { mode: "planetscale", schema }) : null;

beforeAll(async () => {
  if (!db) return;
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../db/migrations", import.meta.url)) });
});

beforeEach(async () => {
  if (db) await db.delete(exchangeRateCooldowns);
});

afterAll(async () => {
  if (db) await db.$client.end();
});

describeDatabase("Binance cooldown MariaDB/MySQL persistence", () => {
  it("runs migration 0017, preserves the longest upsert and recovers after restart", async () => {
    if (!db) throw new Error("TASK1_TEST_DATABASE_URL is required");
    const store = new DrizzleBinanceCooldownStore(db);
    const firstProcess = new BinanceRequestBudget({ store, now: () => NOW });

    await firstProcess.recordResponse("MAINNET", 429, new Headers({ "Retry-After": "120" }));
    await firstProcess.recordResponse("MAINNET", 429, new Headers({ "Retry-After": "30" }));
    await firstProcess.recordResponse("TESTNET", 429, new Headers({ "Retry-After": "15" }));

    const mainnetRow = (await db.select().from(exchangeRateCooldowns)
      .where(eq(exchangeRateCooldowns.source, "MAINNET")).limit(1))[0];
    expect(mainnetRow).toMatchObject({ blockedUntil: NOW + 120_000, reason: "HTTP 429" });

    const restarted = new BinanceRequestBudget({ store: new DrizzleBinanceCooldownStore(db), now: () => NOW + 1_000 });
    expect(await restarted.getCooldown("MAINNET")).toEqual({
      blockedUntil: NOW + 120_000,
      reason: "HTTP 429",
    });
    expect(await restarted.getCooldown("TESTNET")).toEqual({
      blockedUntil: NOW + 15_000,
      reason: "HTTP 429",
    });

    const bannedUntil = NOW + 240_000;
    await restarted.recordResponse(
      "MAINNET",
      418,
      new Headers({ "Retry-After": "120" }),
      { msg: `IP banned until ${bannedUntil}.` },
      NOW + 1_000,
    );
    const afterBanRestart = new BinanceRequestBudget({
      store: new DrizzleBinanceCooldownStore(db),
      now: () => NOW + 2_000,
    });
    expect(await afterBanRestart.getCooldown("MAINNET")).toEqual({
      blockedUntil: bannedUntil,
      reason: "HTTP 418",
    });
  });
});
