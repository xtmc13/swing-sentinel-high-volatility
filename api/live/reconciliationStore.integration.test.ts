import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import mysql from "mysql2/promise";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "@db/schema";
import { DrizzleReconciliationStore, type NewReconciliationIssue } from "./reconciliation";

const testDatabaseUrl = process.env.RECONCILIATION_TEST_DATABASE_URL;
const describeDatabase = testDatabaseUrl ? describe : describe.skip;
if (testDatabaseUrl && new URL(testDatabaseUrl).pathname !== "/swing_sentinel_reconciliation_test") {
  throw new Error("Reconciliation integration tests require the dedicated swing_sentinel_reconciliation_test database");
}

const migrationsFolder = fileURLToPath(new URL("../../db/migrations", import.meta.url));
const db = testDatabaseUrl ? drizzle(testDatabaseUrl, { mode: "planetscale", schema }) : null;
const pools: { end(): void | Promise<void> }[] = [];

function independentDb() {
  if (!testDatabaseUrl) throw new Error("RECONCILIATION_TEST_DATABASE_URL is required");
  const independent = drizzle(testDatabaseUrl, { mode: "planetscale", schema });
  pools.push(independent.$client);
  return independent;
}

function issue(detectedAt: number, overrides: Partial<NewReconciliationIssue> = {}): NewReconciliationIssue {
  return {
    category: "REST_RECONCILIATION",
    severity: "CRITICAL",
    symbol: null,
    expectedValue: null,
    actualValue: null,
    message: "stage=REST_RECONCILIATION method=GET path=/fapi/v2/account status=400 code=-1021",
    detectedAt,
    localIdentity: "reconciliation",
    mismatchKind: "GET /fapi/v2/account 400 -1021",
    ...overrides,
  };
}

async function migrateLegacySchema(database: NonNullable<typeof db>) {
  const legacyFolder = await mkdtemp(join(tmpdir(), "reconciliation-legacy-"));
  try {
    const files = (await readdir(migrationsFolder)).filter((name) => /^\d{4}_.*\.sql$/.test(name) && name < "0019_");
    await mkdir(join(legacyFolder, "meta"));
    const journal = JSON.parse(await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as {
      entries: { idx: number }[];
    };
    journal.entries = journal.entries.filter((entry) => entry.idx < 19);
    await writeFile(join(legacyFolder, "meta", "_journal.json"), JSON.stringify(journal));
    for (const name of files) await copyFile(join(migrationsFolder, name), join(legacyFolder, name));
    await migrate(database, { migrationsFolder: legacyFolder });
  } finally {
    await rm(legacyFolder, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  if (!db) return;
  await migrate(db, { migrationsFolder });
}, 120_000);

beforeEach(async () => {
  if (!db) return;
  await db.delete(schema.liveAccountSnapshots);
  await db.delete(schema.reconciliationIssues);
});

afterAll(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
  if (db) await db.$client.end();
});

describeDatabase("reconciliation issue MariaDB convergence", () => {
  it("0019 preserves legacy duplicates while adding unique fingerprints for new detections", async () => {
    if (!testDatabaseUrl) throw new Error("database required");
    const serverUrl = new URL(testDatabaseUrl);
    serverUrl.pathname = "";
    const server = await mysql.createConnection({ uri: serverUrl.toString(), multipleStatements: true });
    const legacyUrl = new URL(testDatabaseUrl);
    legacyUrl.pathname = "/swing_sentinel_reconciliation_legacy_test";
    let legacyDb: typeof db = null;
    try {
      await server.query("DROP DATABASE IF EXISTS swing_sentinel_reconciliation_legacy_test");
      await server.query("CREATE DATABASE swing_sentinel_reconciliation_legacy_test");
      legacyDb = drizzle(legacyUrl.toString(), { mode: "planetscale", schema });
      await migrateLegacySchema(legacyDb);
      await legacyDb.execute(sql`
        INSERT INTO reconciliation_issues
          (id, category, severity, status, symbol, message, detected_at)
        VALUES
          ('legacy-a', 'REST_RECONCILIATION', 'CRITICAL', 'OPEN', NULL, 'legacy duplicate', '2026-01-01 00:00:00.000'),
          ('legacy-b', 'REST_RECONCILIATION', 'CRITICAL', 'OPEN', NULL, 'legacy duplicate', '2026-01-01 00:00:05.000')
      `);

      await migrate(legacyDb, { migrationsFolder });

      const rows = await legacyDb.execute(sql`
        SELECT id, issue_key, occurrence_count, last_detected_at
        FROM reconciliation_issues WHERE id IN ('legacy-a', 'legacy-b') ORDER BY id
      `);
      expect((rows as unknown as [unknown[]])[0]).toEqual([
        { id: "legacy-a", issue_key: null, occurrence_count: 1, last_detected_at: "2026-01-01 00:00:00.000" },
        { id: "legacy-b", issue_key: null, occurrence_count: 1, last_detected_at: "2026-01-01 00:00:05.000" },
      ]);
      const columns = await legacyDb.execute(sql`
        SELECT COLUMN_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reconciliation_issues'
      `);
      expect((columns as unknown as [Array<{ COLUMN_NAME: string }>])[0].map((row) => row.COLUMN_NAME))
        .toEqual(expect.arrayContaining(["issue_key", "occurrence_count", "last_detected_at"]));
      const indexes = await legacyDb.execute(sql`
        SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reconciliation_issues'
          AND INDEX_NAME = 'reconciliation_issue_key_unique' AND NON_UNIQUE = 0
      `);
      expect((indexes as unknown as [unknown[]])[0]).toHaveLength(1);
    } finally {
      if (legacyDb) await legacyDb.$client.end();
      await server.query("DROP DATABASE IF EXISTS swing_sentinel_reconciliation_legacy_test");
      await server.end();
    }
  });

  it("upserts identical detections into one row with stable ID, occurrence count and last detection", async () => {
    if (!db) throw new Error("database required");
    const store = new DrizzleReconciliationStore(db);

    const first = await store.recordIssue(issue(1_800_000_001_000));
    await store.recordIssue(issue(1_800_000_002_000));
    const third = await store.recordIssue(issue(1_800_000_003_000));

    expect(third.id).toBe(first.id);
    expect(await store.listIssues()).toHaveLength(1);
    expect((await store.listIssues())[0]).toMatchObject({
      id: first.id,
      occurrenceCount: 3,
      detectedAt: 1_800_000_001_000,
      lastDetectedAt: 1_800_000_003_000,
      status: "OPEN",
    });
  });

  it("enforces fingerprint dedupe across concurrent independent connections and reversed completion times", async () => {
    const stores = [new DrizzleReconciliationStore(independentDb()), new DrizzleReconciliationStore(independentDb())];

    await Promise.all(Array.from({ length: 10 }, (_, index) =>
      stores[index % 2]!.recordIssue(issue(1_800_000_000_000 + index + 1))));

    const store = new DrizzleReconciliationStore(independentDb());
    expect(await store.listIssues()).toHaveLength(1);
    expect((await store.listIssues())[0]?.occurrenceCount).toBe(10);

    const newest = 1_800_000_020_000;
    await store.recordIssue(issue(newest));
    await store.recordIssue(issue(newest - 10_000));

    expect(await store.listIssues()).toHaveLength(1);
    expect((await store.listIssues())[0]).toMatchObject({
      occurrenceCount: 12,
      lastDetectedAt: newest,
    });
  });

  it("returns a bounded newest-unresolved page without resolved historical rows", async () => {
    if (!db) throw new Error("database required");
    const store = new DrizzleReconciliationStore(db);
    for (let index = 0; index < 120; index += 1) {
      await store.recordIssue(issue(1_800_000_000_000 + index, {
        severity: "INFO",
        localIdentity: `resolved-${index}`,
        mismatchKind: `resolved-${index}`,
      }));
    }
    await store.resolveTransportIssues(1_800_000_001_000, 1_800_000_001_000);
    for (let index = 0; index < 105; index += 1) {
      await store.recordIssue(issue(1_800_000_010_000 + index, {
        localIdentity: `open-${index}`,
        mismatchKind: `open-${index}`,
      }));
    }

    const page = await store.listUnresolvedIssues(100);

    expect(page).toHaveLength(100);
    expect(page.every((row) => row.status !== "RESOLVED")).toBe(true);
    expect(page[0]?.lastDetectedAt).toBe(1_800_000_010_104);
    expect(page.at(-1)?.lastDetectedAt).toBe(1_800_000_010_005);
  });

  it("resolves only authoritative absences and never clears a still-present fingerprint", async () => {
    if (!db) throw new Error("database required");
    const store = new DrizzleReconciliationStore(db);
    const transport = await store.recordIssue(issue(1_800_000_001_000));
    const mismatch = await store.recordIssue(issue(1_800_000_001_000, {
      category: "UNKNOWN_MANUAL_ORDER",
      symbol: "BTCUSDT",
      localIdentity: "manual-order",
      mismatchKind: "unknown-remote-order",
      message: "unknown manual order",
    }));

    await store.resolveRecoveredIssues(new Set([mismatch.fingerprint]), 1_800_000_002_000, 1_800_000_002_000);
    await store.resolveTransportIssues(1_800_000_002_000, 1_800_000_002_000);

    expect((await store.listIssues()).find((row) => row.id === transport.id)?.status).toBe("RESOLVED");
    expect((await store.listIssues()).find((row) => row.id === mismatch.id)?.status).toBe("OPEN");
  });
});

describeDatabase("account snapshot MariaDB reads", () => {
  it("returns the latest ID per asset with exact values and stable ordering after restart", async () => {
    if (!db) throw new Error("database required");
    const duplicateObservedAt = 1_800_000_000_123;
    await db.insert(schema.liveAccountSnapshots).values([
      {
        asset: "BTC", walletBalance: "1", availableBalance: "1", crossWalletBalance: "1",
        observedAt: new Date(1_800_000_000_000),
      },
      {
        asset: "ETH", walletBalance: "2", availableBalance: "2", crossWalletBalance: "2",
        observedAt: new Date(1_800_000_001_000),
      },
      {
        asset: "USDT", walletBalance: "3", availableBalance: "3", crossWalletBalance: "3",
        observedAt: new Date(1_800_000_002_000),
      },
      {
        asset: "ETH", walletBalance: "1", availableBalance: "1", crossWalletBalance: "1",
        observedAt: new Date(1_800_000_000_000),
      },
      {
        asset: "BTC",
        walletBalance: "1000.000000000000000000000000000001",
        availableBalance: "999.000000000000000000000000000001",
        crossWalletBalance: "1000.000000000000000000000000000001",
        observedAt: new Date(duplicateObservedAt),
      },
      {
        asset: "BTC",
        walletBalance: "1000.000000000000000000000000000002",
        availableBalance: "999.999999999999999999999999999999",
        crossWalletBalance: "1000.000000000000000000000000000002",
        observedAt: new Date(duplicateObservedAt),
      },
    ]);
    const expected = [
      {
        asset: "BTC",
        walletBalance: "1000.000000000000000000000000000002",
        availableBalance: "999.999999999999999999999999999999",
        crossWalletBalance: "1000.000000000000000000000000000002",
        observedAt: duplicateObservedAt,
      },
      {
        asset: "ETH", walletBalance: "2.000000000000000000000000000000",
        availableBalance: "2.000000000000000000000000000000",
        crossWalletBalance: "2.000000000000000000000000000000", observedAt: 1_800_000_001_000,
      },
      {
        asset: "USDT", walletBalance: "3.000000000000000000000000000000",
        availableBalance: "3.000000000000000000000000000000",
        crossWalletBalance: "3.000000000000000000000000000000", observedAt: 1_800_000_002_000,
      },
    ];

    expect(await new DrizzleReconciliationStore(db).latestAccountSnapshots()).toEqual(expected);
    expect(await new DrizzleReconciliationStore(independentDb()).latestAccountSnapshots()).toEqual(expected);
    expect(await db.select({ id: schema.liveAccountSnapshots.id }).from(schema.liveAccountSnapshots)).toHaveLength(6);
  });

  it("bounds rows returned by MariaDB to asset count rather than snapshot history", async () => {
    if (!db || !testDatabaseUrl) throw new Error("database required");
    const assetCount = 12;
    const historyPerAsset = 500;
    const values = Array.from({ length: assetCount * historyPerAsset }, (_, index) => {
      const assetIndex = Math.floor(index / historyPerAsset);
      const historyIndex = index % historyPerAsset;
      return {
        asset: `ASSET${String(assetIndex).padStart(2, "0")}`,
        walletBalance: `${assetIndex}.${historyIndex}`,
        availableBalance: `${assetIndex}.${historyIndex}`,
        crossWalletBalance: `${assetIndex}.${historyIndex}`,
        observedAt: new Date(1_800_000_000_000 + historyIndex),
      };
    });
    for (let offset = 0; offset < values.length; offset += 500) {
      await db.insert(schema.liveAccountSnapshots).values(values.slice(offset, offset + 500));
    }
    const connection = await mysql.createConnection(testDatabaseUrl);
    try {
      const readRowsSent = async () => {
        const [rows] = await connection.query("SHOW SESSION STATUS LIKE 'Rows_sent'");
        return Number((rows as Array<{ Value: string }>)[0]?.Value);
      };
      const before = await readRowsSent();
      const snapshots = await new DrizzleReconciliationStore(
        drizzle(connection, { mode: "planetscale", schema }),
      ).latestAccountSnapshots();
      const returnedWork = (await readRowsSent()) - before;

      expect(snapshots).toHaveLength(assetCount);
      expect(returnedWork).toBeLessThanOrEqual(assetCount * 2);
      expect(await db.select({ id: schema.liveAccountSnapshots.id }).from(schema.liveAccountSnapshots))
        .toHaveLength(assetCount * historyPerAsset);
    } finally {
      await connection.end();
    }
  });
});
