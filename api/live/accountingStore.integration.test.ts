import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { fileURLToPath } from "node:url";
import * as schema from "@db/schema";
import { DrizzleAccountingStore } from "./accounting";

const testDatabaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;
const describeDatabase = testDatabaseUrl ? describe : describe.skip;
if (testDatabaseUrl && new URL(testDatabaseUrl).pathname !== "/swing_sentinel_accounting_test") {
  throw new Error("Accounting integration tests require the dedicated swing_sentinel_accounting_test database");
}

const migrationsFolder = fileURLToPath(new URL("../../db/migrations", import.meta.url));
const db = testDatabaseUrl ? drizzle(testDatabaseUrl, { mode: "planetscale", schema }) : null;

beforeAll(async () => {
  if (!db) return;
  await migrate(db, { migrationsFolder });
}, 120_000);

afterAll(async () => {
  if (db) await db.$client.end();
});

describeDatabase("accounting cursor MariaDB persistence", () => {
  it("persists cursors across store instances and never moves them backward", async () => {
    if (!db) throw new Error("database required");
    const first = new DrizzleAccountingStore(db);

    await first.advanceCursor("INCOME", "300");
    await first.advanceCursor("USER_TRADES:BTCUSDT", "42");
    await first.advanceCursor("INCOME", "200");

    const restarted = new DrizzleAccountingStore(db);
    await expect(restarted.getCursor("INCOME")).resolves.toBe("300");
    await expect(restarted.getCursor("USER_TRADES:BTCUSDT")).resolves.toBe("42");
  });
});
