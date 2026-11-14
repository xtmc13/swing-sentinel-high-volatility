import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, like, ne, notInArray, sql } from "drizzle-orm";
import { liveAccountSnapshots, liveIntents, reconciliationIssues } from "@db/schema";
import type { LiveLedgerEntry } from "./accounting";
import type {
  BinanceAccountResponse,
  BinanceOpenOrder,
  BinancePositionRisk,
} from "./binanceSigned";
import { addDecimals, compareDecimals, decimal, subtractDecimals, type DecimalString } from "./decimal";
import { sanitizedErrorMessage } from "./errorDiagnostics";
import type { LiveDatabase } from "./livePersistence";
import type {
  LiveOrder,
  LiveOrderStore,
  LivePosition,
  LivePositionSeed,
} from "./orderStateMachine";
import type { OrderWireAccountMode } from "./orderWire";

export type ReconciliationIssueCategory =
  | "UNSETTLED_INTENT"
  | "UNPROTECTED_POSITION"
  | "BALANCE_MISMATCH"
  | "POSITION_MISMATCH"
  | "ORDER_MISMATCH"
  | "UNKNOWN_MANUAL_ORDER"
  | "UNKNOWN_MANUAL_POSITION"
  | "ACCOUNT_MODE_MISMATCH"
  | "REST_RECONCILIATION"
  | "USER_DATA_EVENT";

export interface ReconciliationIssue {
  id: string;
  category: ReconciliationIssueCategory;
  severity: "INFO" | "WARN" | "ERROR" | "CRITICAL";
  status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
  symbol: string | null;
  expectedValue: DecimalString | null;
  actualValue: DecimalString | null;
  message: string;
  detectedAt: number;
  resolvedAt: number | null;
  fingerprint: string;
  occurrenceCount: number;
  lastDetectedAt: number;
}

export type NewReconciliationIssue = Omit<ReconciliationIssue,
  "id" | "status" | "resolvedAt" | "fingerprint" | "occurrenceCount" | "lastDetectedAt"> & {
    localIdentity?: string | null;
    mismatchKind?: string;
  };

export function reconciliationIssueFingerprint(issue: NewReconciliationIssue): string {
  return createHash("sha256").update(JSON.stringify([
    issue.category,
    issue.symbol,
    issue.localIdentity ?? null,
    issue.mismatchKind ?? issue.message,
  ])).digest("hex");
}

const AUTHORITATIVE_ISSUE_CATEGORIES: ReconciliationIssueCategory[] = [
  "UNSETTLED_INTENT",
  "UNPROTECTED_POSITION",
  "BALANCE_MISMATCH",
  "POSITION_MISMATCH",
  "ORDER_MISMATCH",
  "UNKNOWN_MANUAL_ORDER",
  "UNKNOWN_MANUAL_POSITION",
  "ACCOUNT_MODE_MISMATCH",
];

export interface LiveAccountSnapshot {
  asset: string;
  walletBalance: DecimalString;
  availableBalance: DecimalString;
  crossWalletBalance: DecimalString;
  observedAt: number;
}

export interface UnsettledLiveIntent {
  id: string;
  symbol: string;
  status: string;
}

export interface ReconciliationIssueSummary {
  openIssues: number;
  severeIssues: number;
  lastDetectedAt: number | null;
}

export interface ReconciliationStore {
  recordIssue(issue: NewReconciliationIssue): Promise<ReconciliationIssue>;
  getIssueSummary(): Promise<ReconciliationIssueSummary>;
  listIssues(limit?: number): Promise<ReconciliationIssue[]>;
  listUnresolvedIssues(limit: number): Promise<ReconciliationIssue[]>;
  listUnsettledIntents(limit?: number): Promise<UnsettledLiveIntent[]>;
  appendAccountSnapshot(snapshot: LiveAccountSnapshot): Promise<boolean>;
  latestAccountSnapshots(): Promise<LiveAccountSnapshot[]>;
  resolveBalanceIssues(asset: string, resolvedAt: number): Promise<void>;
  resolveTransportIssues(resolvedAt: number, detectedBefore: number): Promise<void>;
  resolveRecoveredIssues(
    currentFingerprints: Set<string>,
    resolvedAt: number,
    detectedBefore: number,
  ): Promise<void>;
}

export class InMemoryReconciliationStore implements ReconciliationStore {
  private readonly issues: ReconciliationIssue[] = [];
  private readonly snapshots = new Map<string, LiveAccountSnapshot>();
  private readonly unsettledIntents: UnsettledLiveIntent[];

  constructor(unsettledIntents: UnsettledLiveIntent[] = []) {
    this.unsettledIntents = unsettledIntents;
  }

  async listUnsettledIntents(limit?: number): Promise<UnsettledLiveIntent[]> {
    const rows = limit === undefined ? this.unsettledIntents : this.unsettledIntents.slice(0, limit);
    return rows.map((intent) => ({ ...intent }));
  }

  async recordIssue(issue: NewReconciliationIssue): Promise<ReconciliationIssue> {
    const fingerprint = reconciliationIssueFingerprint(issue);
    const existing = this.issues.find((candidate) => candidate.fingerprint === fingerprint);
    if (existing) {
      Object.assign(existing, issue, {
        status: "OPEN",
        detectedAt: existing.detectedAt,
        resolvedAt: null,
        occurrenceCount: existing.occurrenceCount + 1,
        lastDetectedAt: Math.max(existing.lastDetectedAt, issue.detectedAt),
      });
      return { ...existing };
    }
    const recorded: ReconciliationIssue = {
      ...issue,
      id: crypto.randomUUID(),
      status: "OPEN",
      resolvedAt: null,
      fingerprint,
      occurrenceCount: 1,
      lastDetectedAt: issue.detectedAt,
    };
    this.issues.push(recorded);
    return { ...recorded };
  }

  async listIssues(limit?: number): Promise<ReconciliationIssue[]> {
    const rows = limit === undefined ? this.issues : this.issues.slice(0, limit);
    return rows.map((issue) => ({ ...issue }));
  }

  async listUnresolvedIssues(limit: number): Promise<ReconciliationIssue[]> {
    return this.issues.filter((issue) => issue.status !== "RESOLVED")
      .sort((left, right) => right.lastDetectedAt - left.lastDetectedAt
        || right.detectedAt - left.detectedAt || right.id.localeCompare(left.id))
      .slice(0, limit).map((issue) => ({ ...issue }));
  }

  async getIssueSummary(): Promise<ReconciliationIssueSummary> {
    const unresolved = this.issues.filter((issue) => issue.status !== "RESOLVED");
    return {
      openIssues: unresolved.length,
      severeIssues: unresolved.filter((issue) => issue.severity === "ERROR" || issue.severity === "CRITICAL").length,
      lastDetectedAt: unresolved.length > 0 ? Math.max(...unresolved.map((issue) => issue.lastDetectedAt)) : null,
    };
  }

  async appendAccountSnapshot(snapshot: LiveAccountSnapshot): Promise<boolean> {
    const latest = this.snapshots.get(snapshot.asset);
    if (latest && snapshot.observedAt <= latest.observedAt) return false;
    this.snapshots.set(snapshot.asset, {
      ...snapshot,
      walletBalance: decimal(snapshot.walletBalance),
      availableBalance: decimal(snapshot.availableBalance),
      crossWalletBalance: decimal(snapshot.crossWalletBalance),
    });
    return true;
  }

  async latestAccountSnapshots(): Promise<LiveAccountSnapshot[]> {
    return [...this.snapshots.values()].sort((left, right) => left.asset.localeCompare(right.asset))
      .map((snapshot) => ({ ...snapshot }));
  }

  async resolveBalanceIssues(asset: string, resolvedAt: number): Promise<void> {
    for (const issue of this.issues) {
      if (issue.category === "BALANCE_MISMATCH" && issue.status !== "RESOLVED"
        && issue.message.startsWith(`${asset} `)) {
        issue.status = "RESOLVED";
        issue.resolvedAt = resolvedAt;
      }
    }
  }

  async resolveTransportIssues(resolvedAt: number, detectedBefore: number): Promise<void> {
    for (const issue of this.issues) {
      if (issue.category === "REST_RECONCILIATION" && issue.status !== "RESOLVED"
        && issue.lastDetectedAt <= detectedBefore) {
        issue.status = "RESOLVED";
        issue.resolvedAt = resolvedAt;
      }
    }
  }

  async resolveRecoveredIssues(
    currentFingerprints: Set<string>,
    resolvedAt: number,
    detectedBefore: number,
  ): Promise<void> {
    for (const issue of this.issues) {
      if (AUTHORITATIVE_ISSUE_CATEGORIES.includes(issue.category) && issue.status !== "RESOLVED"
        && issue.lastDetectedAt <= detectedBefore && !currentFingerprints.has(issue.fingerprint)) {
        issue.status = "RESOLVED";
        issue.resolvedAt = resolvedAt;
      }
    }
  }
}

export class DrizzleReconciliationStore implements ReconciliationStore {
  private readonly db: LiveDatabase;

  constructor(db: LiveDatabase) {
    this.db = db;
  }

  async listUnsettledIntents(limit?: number): Promise<UnsettledLiveIntent[]> {
    const query = this.db.select({ id: liveIntents.id, symbol: liveIntents.symbol, status: liveIntents.status })
      .from(liveIntents).where(notInArray(liveIntents.status, [
        "FILLED", "CANCEL", "CANCELLED", "CANCELED", "REJECTED", "EXPIRED",
      ]));
    return limit === undefined ? query : query.limit(limit);
  }

  async recordIssue(issue: NewReconciliationIssue): Promise<ReconciliationIssue> {
    const fingerprint = reconciliationIssueFingerprint(issue);
    await this.db.insert(reconciliationIssues).values({
      id: crypto.randomUUID(),
      category: issue.category,
      severity: issue.severity,
      status: "OPEN",
      symbol: issue.symbol,
      expectedValue: issue.expectedValue,
      actualValue: issue.actualValue,
      message: issue.message,
      detectedAt: new Date(issue.detectedAt),
      issueKey: fingerprint,
      occurrenceCount: 1,
      lastDetectedAt: new Date(issue.detectedAt),
    }).onDuplicateKeyUpdate({
      set: {
        severity: issue.severity,
        status: "OPEN",
        symbol: issue.symbol,
        expectedValue: issue.expectedValue,
        actualValue: issue.actualValue,
        message: issue.message,
        resolvedAt: null,
        occurrenceCount: sql`${reconciliationIssues.occurrenceCount} + 1`,
        lastDetectedAt: sql`GREATEST(COALESCE(${reconciliationIssues.lastDetectedAt}, ${reconciliationIssues.detectedAt}), CAST(${new Date(issue.detectedAt).toISOString().replace("T", " ").replace("Z", "")} AS DATETIME(3)))`,
      },
    });
    const rows = await this.db.select().from(reconciliationIssues)
      .where(eq(reconciliationIssues.issueKey, fingerprint)).limit(1);
    if (!rows[0]) throw new Error("Persisted reconciliation issue is missing");
    return this.mapIssue(rows[0]);
  }

  async listIssues(limit?: number): Promise<ReconciliationIssue[]> {
    const query = this.db.select().from(reconciliationIssues)
      .orderBy(asc(reconciliationIssues.detectedAt), asc(reconciliationIssues.id));
    const rows = await (limit === undefined ? query : query.limit(limit));
    return rows.map((row) => this.mapIssue(row));
  }

  async listUnresolvedIssues(limit: number): Promise<ReconciliationIssue[]> {
    const rows = await this.db.select().from(reconciliationIssues)
      .where(ne(reconciliationIssues.status, "RESOLVED"))
      .orderBy(desc(reconciliationIssues.lastDetectedAt), desc(reconciliationIssues.detectedAt), desc(reconciliationIssues.id))
      .limit(limit);
    return rows.map((row) => this.mapIssue(row));
  }

  private mapIssue(row: typeof reconciliationIssues.$inferSelect): ReconciliationIssue {
    return {
      id: row.id,
      category: row.category as ReconciliationIssueCategory,
      severity: row.severity as ReconciliationIssue["severity"],
      status: row.status as ReconciliationIssue["status"],
      symbol: row.symbol,
      expectedValue: row.expectedValue,
      actualValue: row.actualValue,
      message: row.message,
      detectedAt: row.detectedAt.getTime(),
      resolvedAt: row.resolvedAt?.getTime() ?? null,
      fingerprint: row.issueKey ?? `legacy:${row.id}`,
      occurrenceCount: row.occurrenceCount,
      lastDetectedAt: (row.lastDetectedAt ?? row.detectedAt).getTime(),
    };
  }

  async getIssueSummary(): Promise<ReconciliationIssueSummary> {
    const rows = await this.db.select({
      openIssues: sql<number>`COUNT(*)`,
      severeIssues: sql<number>`COALESCE(SUM(CASE WHEN severity IN ('ERROR', 'CRITICAL') THEN 1 ELSE 0 END), 0)`,
      lastDetectedAt: sql<string | number | null>`CAST(UNIX_TIMESTAMP(MAX(COALESCE(last_detected_at, detected_at))) * 1000 AS UNSIGNED)`,
    }).from(reconciliationIssues).where(ne(reconciliationIssues.status, "RESOLVED"));
    const row = rows[0];
    return {
      openIssues: Number(row?.openIssues ?? 0),
      severeIssues: Number(row?.severeIssues ?? 0),
      lastDetectedAt: row?.lastDetectedAt === null || row?.lastDetectedAt === undefined
        ? null : Number(row.lastDetectedAt),
    };
  }

  async appendAccountSnapshot(snapshot: LiveAccountSnapshot): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const latest = await tx.select().from(liveAccountSnapshots)
        .where(eq(liveAccountSnapshots.asset, snapshot.asset))
        .orderBy(desc(liveAccountSnapshots.observedAt)).limit(1).for("update");
      if (latest[0] && snapshot.observedAt <= latest[0].observedAt.getTime()) return false;
      await tx.insert(liveAccountSnapshots).values({
        asset: snapshot.asset,
        walletBalance: decimal(snapshot.walletBalance),
        availableBalance: decimal(snapshot.availableBalance),
        crossWalletBalance: decimal(snapshot.crossWalletBalance),
        observedAt: new Date(snapshot.observedAt),
      });
      return true;
    });
  }

  async latestAccountSnapshots(): Promise<LiveAccountSnapshot[]> {
    const assets = await this.db.selectDistinct({ asset: liveAccountSnapshots.asset })
      .from(liveAccountSnapshots).orderBy(asc(liveAccountSnapshots.asset));
    const rows = await Promise.all(assets.map(({ asset }) => this.db.select().from(liveAccountSnapshots)
      .where(eq(liveAccountSnapshots.asset, asset))
      .orderBy(desc(liveAccountSnapshots.observedAt), desc(liveAccountSnapshots.id)).limit(1)));
    return rows.flat().map((row) => ({
      asset: row.asset,
      walletBalance: row.walletBalance,
      availableBalance: row.availableBalance,
      crossWalletBalance: row.crossWalletBalance,
      observedAt: row.observedAt.getTime(),
    }));
  }

  async resolveBalanceIssues(asset: string, resolvedAt: number): Promise<void> {
    await this.db.update(reconciliationIssues).set({ status: "RESOLVED", resolvedAt: new Date(resolvedAt) })
      .where(and(
        eq(reconciliationIssues.category, "BALANCE_MISMATCH"),
        ne(reconciliationIssues.status, "RESOLVED"),
        like(reconciliationIssues.message, `${asset} %`),
      ));
  }

  async resolveTransportIssues(resolvedAt: number, detectedBefore: number): Promise<void> {
    await this.db.update(reconciliationIssues).set({ status: "RESOLVED", resolvedAt: new Date(resolvedAt) })
      .where(and(
        eq(reconciliationIssues.category, "REST_RECONCILIATION"),
        ne(reconciliationIssues.status, "RESOLVED"),
        sql`COALESCE(${reconciliationIssues.lastDetectedAt}, ${reconciliationIssues.detectedAt}) <= ${new Date(detectedBefore)}`,
      ));
  }

  async resolveRecoveredIssues(
    currentFingerprints: Set<string>,
    resolvedAt: number,
    detectedBefore: number,
  ): Promise<void> {
    const conditions = [
      inArray(reconciliationIssues.category, AUTHORITATIVE_ISSUE_CATEGORIES),
      ne(reconciliationIssues.status, "RESOLVED"),
      sql`${reconciliationIssues.issueKey} IS NOT NULL`,
      sql`COALESCE(${reconciliationIssues.lastDetectedAt}, ${reconciliationIssues.detectedAt}) <= ${new Date(detectedBefore)}`,
    ];
    if (currentFingerprints.size > 0) {
      conditions.push(notInArray(reconciliationIssues.issueKey, [...currentFingerprints]));
    }
    await this.db.update(reconciliationIssues).set({ status: "RESOLVED", resolvedAt: new Date(resolvedAt) })
      .where(and(...conditions));
  }
}

export interface ReconciliationClient {
  account(): Promise<BinanceAccountResponse>;
  positionRisk(symbol?: string): Promise<BinancePositionRisk[]>;
  openOrders(symbol?: string): Promise<BinanceOpenOrder[]>;
  positionSide?(): Promise<{ dualSidePosition: boolean }>;
  multiAssetsMargin?(): Promise<{ multiAssetsMargin: boolean }>;
}

export interface OrderRecovery {
  recover(clientOrderId: string, recoverySeed?: LivePositionSeed): Promise<LiveOrder>;
}

export interface ReconciliationResult {
  ok: boolean;
  issues: ReconciliationIssue[];
  error?: string;
}

export interface EntryResume {
  resume(): Promise<boolean>;
  discard(): Promise<void>;
}

export class LiveEntryAdmission {
  private generation = 0;
  private resumeOwner: symbol | null = null;
  private allowedState: boolean;
  private operatorPaused: boolean;
  private retryResume = false;

  constructor(initiallyAllowed = true) {
    this.allowedState = initiallyAllowed;
    this.operatorPaused = !initiallyAllowed;
  }

  get allowed(): boolean {
    return this.allowedState;
  }

  async suspend(): Promise<void> {
    if (this.operatorPaused) {
      this.allowedState = false;
      return;
    }
    if (this.allowedState || this.resumeOwner) this.retryResume = true;
    if (this.resumeOwner) {
      this.resumeOwner = null;
      this.generation += 1;
    }
    this.allowedState = false;
  }

  async pauseForReconciliation(): Promise<EntryResume | null> {
    if (this.resumeOwner || this.operatorPaused || (!this.allowedState && !this.retryResume)) return null;
    const owner = Symbol("reconciliation-resume");
    const generation = this.generation;
    this.resumeOwner = owner;
    this.retryResume = true;
    this.allowedState = false;
    return {
      resume: async () => {
        if (this.resumeOwner !== owner || this.generation !== generation) return false;
        this.resumeOwner = null;
        this.generation += 1;
        this.retryResume = false;
        this.allowedState = true;
        return true;
      },
      discard: async () => {
        if (this.resumeOwner !== owner || this.generation !== generation) return;
        this.resumeOwner = null;
        this.generation += 1;
        this.allowedState = false;
      },
    };
  }

  async pauseFromOperator(): Promise<void> {
    this.resumeOwner = null;
    this.generation += 1;
    this.retryResume = false;
    this.operatorPaused = true;
    this.allowedState = false;
  }
}

interface ReconciliationServiceOptions {
  client: ReconciliationClient;
  orders: LiveOrderStore;
  store: ReconciliationStore;
  recovery: OrderRecovery;
  accounting?: { synchronize(): Promise<void> };
  accountingHealthy?: () => boolean;
  accountMode?: OrderWireAccountMode;
  seedFor?: (order: LiveOrder) => Promise<LivePositionSeed>;
  ledger?: { listLedgerEntries(): Promise<LiveLedgerEntry[]> };
  pauseNewEntries: () => Promise<EntryResume | null>;
  now?: () => number;
}

interface CurrentAccountMode {
  dualSide: boolean;
  multiAssets: boolean;
}

const TERMINAL_ORDER_STATUSES = new Set(["FILLED", "CANCEL"]);
const UNRESOLVED_RECOVERY_STATUSES = new Set(["UNKNOWN", "RECONCILING", "REPLACE"]);
const ACCOUNT_FINGERPRINT = /^[0-9a-f]{64}$/;

function sameDecimal(left: DecimalString, right: DecimalString): boolean {
  return compareDecimals(left, right) === 0;
}

function localOrderIdentity(order: BinanceOpenOrder, localOrders: LiveOrder[]): boolean {
  return localOrders.some((local) => local.clientOrderId === order.clientOrderId
    || (local.exchangeOrderId !== null && local.exchangeOrderId === String(order.orderId)));
}

function remotePositionSide(positionSide: LiveOrder["positionSide"], dualSide: boolean): "LONG" | "SHORT" | "BOTH" | null {
  if (positionSide !== "LONG" && positionSide !== "SHORT") return null;
  return dualSide ? positionSide : "BOTH";
}

function remoteOrderMatches(local: LiveOrder, remote: BinanceOpenOrder, dualSide: boolean): boolean {
  try {
    const positionSide = remotePositionSide(local.positionSide, dualSide);
    if (!positionSide || local.side !== local.positionSide
      || (local.entrySemantics !== "ENTRY" && local.entrySemantics !== "REDUCE")) return false;
    const reducing = local.entrySemantics === "REDUCE";
    const expectedSide = (reducing ? local.positionSide === "SHORT" : local.positionSide === "LONG") ? "BUY" : "SELL";
    const reduceOnlyValid = reducing && !dualSide ? remote.reduceOnly === true : remote.reduceOnly !== true;
    return remote.clientOrderId === local.clientOrderId
      && (local.exchangeOrderId === null || String(remote.orderId) === local.exchangeOrderId)
      && remote.symbol === local.symbol
      && remote.positionSide === positionSide
      && remote.type === local.type
      && remote.side === expectedSide
      && reduceOnlyValid
      && sameDecimal(local.originalQuantity, remote.origQty)
      && sameDecimal(local.executedQuantity, remote.executedQty)
      && (local.type !== "STOP_MARKET" || (local.stopPrice !== null && typeof remote.stopPrice === "string"
        && sameDecimal(local.stopPrice, remote.stopPrice)));
  } catch {
    return false;
  }
}

export class ReconciliationService {
  private readonly options: ReconciliationServiceOptions;
  private readonly now: () => number;
  private roundIssues: Map<string, ReconciliationIssue> | null = null;

  constructor(options: ReconciliationServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  async reconcile(): Promise<ReconciliationResult> {
    const attemptStartedAt = this.now();
    const mayResume = await this.options.pauseNewEntries();
    const issues: ReconciliationIssue[] = [];
    this.roundIssues = new Map();
    let authoritative = false;
    let failure: string | undefined;
    try {
      const initialOrders = await this.options.orders.listOrders();
      const positions = await this.options.orders.listOpenPositions();
      const initialMode = await this.currentAccountMode();
      issues.push(...await this.enforceCompatibility(initialOrders, positions, [], initialMode));
      for (const order of initialOrders) {
        try {
          const existingPosition = positions.find((position) => position.id === order.intentId);
          const recoverySeed = existingPosition ?? await this.options.seedFor?.(order);
          const recovered = await this.options.recovery.recover(order.clientOrderId, recoverySeed);
          if (UNRESOLVED_RECOVERY_STATUSES.has(recovered.status)) throw new Error("Recovery remains unresolved");
        } catch {
          issues.push(await this.issue({
            category: "UNSETTLED_INTENT",
            severity: "CRITICAL",
            symbol: order.symbol,
            expectedValue: null,
            actualValue: null,
            message: `${order.clientOrderId} 重启恢复仍未结算，禁止新开仓`,
            localIdentity: order.intentId,
            mismatchKind: "recovery-unresolved",
          }));
        }
      }

      await this.options.accounting?.synchronize();
      const [account, remotePositions, remoteOrders, localOrders, localPositions, previousSnapshots, unsettledIntents, currentMode] = await Promise.all([
        this.options.client.account(),
        this.options.client.positionRisk(),
        this.options.client.openOrders(),
        this.options.orders.listOrders(),
        this.options.orders.listOpenPositions(),
        this.options.store.latestAccountSnapshots(),
        this.options.store.listUnsettledIntents(),
        this.currentAccountMode(),
      ]);
      issues.push(...await this.enforceCompatibility(localOrders, localPositions, unsettledIntents, currentMode));
      const dualSide = currentMode?.dualSide;

      for (const intent of unsettledIntents) {
        if (!localOrders.some((order) => order.intentId === intent.id)) {
          issues.push(await this.issue({
            category: "UNSETTLED_INTENT",
            severity: "CRITICAL",
            symbol: intent.symbol,
            expectedValue: null,
            actualValue: null,
            message: `${intent.id} 处于 ${intent.status} 但没有可恢复订单，禁止新开仓`,
            localIdentity: intent.id,
            mismatchKind: "missing-local-order",
          }));
        }
      }
      for (const remote of remoteOrders) {
        if (!localOrderIdentity(remote, localOrders)) {
          issues.push(await this.issue({
            category: "UNKNOWN_MANUAL_ORDER",
            severity: "CRITICAL",
            symbol: remote.symbol,
            expectedValue: null,
            actualValue: null,
            message: `发现未知人工或外部订单 ${remote.clientOrderId}，仅冻结并报告`,
            localIdentity: remote.clientOrderId,
            mismatchKind: "unknown-remote-order",
          }));
        }
      }
      for (const local of localOrders) {
        if (TERMINAL_ORDER_STATUSES.has(local.status)) continue;
        const remote = remoteOrders.find((candidate) => candidate.clientOrderId === local.clientOrderId
          || (local.exchangeOrderId !== null && String(candidate.orderId) === local.exchangeOrderId));
        if (!remote) {
          issues.push(await this.issue({
            category: local.status === "UNKNOWN" ? "UNSETTLED_INTENT" : "ORDER_MISMATCH",
            severity: "CRITICAL",
            symbol: local.symbol,
            expectedValue: local.originalQuantity,
            actualValue: null,
            message: `${local.clientOrderId} 在交易所工作单中无法确认`,
            localIdentity: local.clientOrderId,
            mismatchKind: "local-order-missing-remote",
          }));
          continue;
        }
        if (dualSide === undefined || !remoteOrderMatches(local, remote, dualSide)) {
          issues.push(await this.issue({
            category: "ORDER_MISMATCH",
            severity: "CRITICAL",
            symbol: local.symbol,
            expectedValue: decimal(local.executedQuantity),
            actualValue: decimal(remote.executedQty),
            message: `${local.clientOrderId} 的 ID、positionSide、ENTRY/REDUCE、方向、数量、成交或止损价格不一致`,
            localIdentity: local.clientOrderId,
            mismatchKind: "remote-order-fields",
          }));
        }
      }

      const activeRemotePositions = remotePositions.filter((position) => !sameDecimal(position.positionAmt, "0"));
      for (const remote of activeRemotePositions) {
        const matches = localPositions.filter((position) => position.symbol === remote.symbol && dualSide !== undefined
          && remotePositionSide(position.positionSide, dualSide) === remote.positionSide);
        if (matches.length === 0) {
          issues.push(await this.issue({
            category: "UNKNOWN_MANUAL_POSITION",
            severity: "CRITICAL",
            symbol: remote.symbol,
            expectedValue: "0",
            actualValue: decimal(remote.positionAmt),
            message: `${remote.symbol} ${remote.positionSide ?? "UNKNOWN"} 存在未知人工或外部持仓，仅冻结并报告`,
            localIdentity: `${remote.symbol}:${remote.positionSide ?? "UNKNOWN"}`,
            mismatchKind: "unknown-remote-position",
          }));
          continue;
        }
        const expectedQuantity = matches.length === 1 ? signedPositionQuantity(matches[0]) : null;
        if (matches.length !== 1 || !sameDecimal(expectedQuantity!, remote.positionAmt)) {
          issues.push(await this.issue({
            category: "POSITION_MISMATCH",
            severity: "CRITICAL",
            symbol: remote.symbol,
            expectedValue: expectedQuantity,
            actualValue: decimal(remote.positionAmt),
            message: `${remote.symbol} ${remote.positionSide} 交易所与数据库持仓身份、数量或方向不一致`,
            localIdentity: matches[0]?.id ?? `${remote.symbol}:${remote.positionSide ?? "UNKNOWN"}`,
            mismatchKind: "remote-position-fields",
          }));
        }
      }
      for (const local of localPositions) {
        const expectedSide = dualSide === undefined ? null : remotePositionSide(local.positionSide, dualSide);
        const matches = expectedSide === null ? [] : activeRemotePositions.filter((position) =>
          position.symbol === local.symbol && position.positionSide === expectedSide);
        if (matches.length !== 1) {
          issues.push(await this.issue({
            category: "POSITION_MISMATCH",
            severity: "CRITICAL",
            symbol: local.symbol,
            expectedValue: decimal(local.quantity),
            actualValue: matches.length === 0 ? "0" : decimal(matches[0].positionAmt),
            message: `${local.symbol} ${local.positionSide ?? "UNKNOWN"} 数据库持仓在交易所不存在或不唯一`,
            localIdentity: local.id,
            mismatchKind: "local-position-missing-remote",
          }));
        }
        if (dualSide === undefined || !this.hasProtection(local, localOrders, remoteOrders, dualSide)) {
          issues.push(await this.issue({
            category: "UNPROTECTED_POSITION",
            severity: "CRITICAL",
            symbol: local.symbol,
            expectedValue: decimal(local.quantity),
            actualValue: "0",
            message: `${local.symbol} ${local.positionSide ?? "UNKNOWN"} 缺少本系统同侧、数量与止损价格一致的 STOP_MARKET`,
            localIdentity: local.id,
            mismatchKind: "missing-protection",
          }));
        }
      }

      const previousByAsset = new Map(previousSnapshots.map((snapshot) => [snapshot.asset, snapshot]));
      const ledgerEntries = await this.options.ledger?.listLedgerEntries() ?? [];
      for (const asset of account.assets) {
        const previous = previousByAsset.get(asset.asset);
        const crossWalletBalance = asset.crossWalletBalance ?? asset.walletBalance;
        const observedAt = this.now();
        if (previous) {
          const expectedWallet = ledgerEntries
            .filter((entry) => entry.asset === asset.asset
              && entry.occurredAt > previous.observedAt && entry.occurredAt <= observedAt)
            .reduce((total, entry) => {
              const signedAmount = entry.entryType === "COMMISSION" && compareDecimals(entry.amount, "0") > 0
                ? `-${decimal(entry.amount)}` : entry.amount;
              return addDecimals(total, signedAmount);
            }, previous.walletBalance as DecimalString);
          const walletExplained = sameDecimal(expectedWallet, asset.walletBalance);
          const ledgerDelta = subtractDecimals(expectedWallet, previous.walletBalance);
          const expectedCrossWallet = addDecimals(previous.crossWalletBalance, ledgerDelta);
          const difference = !walletExplained
            ? ([expectedWallet, asset.walletBalance, "wallet"] as const)
            : !sameDecimal(expectedCrossWallet, crossWalletBalance)
              ? ([expectedCrossWallet, crossWalletBalance, "cross wallet"] as const)
              : null;
          if (difference) {
            issues.push(await this.issue({
              category: "BALANCE_MISMATCH",
              severity: "ERROR",
              symbol: null,
              expectedValue: decimal(difference[0]),
              actualValue: decimal(difference[1]),
              message: `${asset.asset} ${difference[2]} balance 与上次持久化快照及账本预期不一致`,
              localIdentity: asset.asset,
              mismatchKind: difference[2],
            }));
          }
        }
        await this.options.store.appendAccountSnapshot({
          asset: asset.asset,
          walletBalance: decimal(asset.walletBalance),
          availableBalance: decimal(asset.availableBalance),
          crossWalletBalance: decimal(crossWalletBalance),
          observedAt,
        });
      }
      authoritative = true;
    } catch (error) {
      failure = sanitizedErrorMessage(error, "REST_RECONCILIATION");
      issues.push(await this.issue({
        category: "REST_RECONCILIATION",
        severity: "CRITICAL",
        symbol: null,
        expectedValue: null,
        actualValue: null,
        message: `REST 对账失败，保持新开仓冻结 (${failure})`,
        localIdentity: "reconciliation",
        mismatchKind: failure,
      }));
    }

    if (this.options.accountingHealthy && !this.options.accountingHealthy()) {
      issues.push(await this.issue({
        category: "REST_RECONCILIATION",
        severity: "CRITICAL",
        symbol: null,
        expectedValue: null,
        actualValue: null,
        message: "账本同步未成功或已陈旧，保持新开仓冻结",
        localIdentity: "accounting",
        mismatchKind: "accounting-unhealthy",
      }));
    }

    if (authoritative) {
      const resolvedAt = this.now();
      await this.options.store.resolveTransportIssues(resolvedAt, attemptStartedAt);
      await this.options.store.resolveRecoveredIssues(
        new Set(issues.map((issue) => issue.fingerprint)),
        resolvedAt,
        attemptStartedAt,
      );
    }
    const ok = issues.length === 0;
    if (ok) await mayResume?.resume();
    else await mayResume?.discard();
    this.roundIssues = null;
    return { ok, issues, ...(failure ? { error: failure } : {}) };
  }

  private async currentAccountMode(): Promise<CurrentAccountMode | null> {
    if (!this.options.accountMode) return null;
    const readPositionSide = this.options.client.positionSide;
    const readMultiAssets = this.options.client.multiAssetsMargin;
    if (!readPositionSide || !readMultiAssets) return null;
    try {
      const [positionSide, multiAssets] = await Promise.all([
        readPositionSide.call(this.options.client),
        readMultiAssets.call(this.options.client),
      ]);
      if (typeof positionSide.dualSidePosition !== "boolean" || typeof multiAssets.multiAssetsMargin !== "boolean") {
        return null;
      }
      return { dualSide: positionSide.dualSidePosition, multiAssets: multiAssets.multiAssetsMargin };
    } catch {
      return null;
    }
  }

  private async enforceCompatibility(
    localOrders: LiveOrder[],
    localPositions: LivePosition[],
    unsettledIntents: UnsettledLiveIntent[],
    currentMode: CurrentAccountMode | null,
  ): Promise<ReconciliationIssue[]> {
    const active = new Map<string, {
      symbol: string;
      fingerprints: Array<string | null | undefined>;
      frozen: boolean;
    }>();
    const add = (id: string, symbol: string, fingerprint?: string | null, frozen = false) => {
      const existing = active.get(id);
      if (existing) {
        existing.fingerprints.push(fingerprint);
        existing.frozen = existing.frozen || frozen;
        return;
      }
      active.set(id, { symbol, fingerprints: [fingerprint], frozen });
    };
    for (const order of localOrders) {
      if (!TERMINAL_ORDER_STATUSES.has(order.status)) {
        add(order.intentId, order.symbol, order.accountModeFingerprint, order.compatibilityFrozen === true);
      }
    }
    for (const position of localPositions) {
      add(position.id, position.symbol, position.accountModeFingerprint, position.compatibilityFrozen === true);
    }
    for (const intent of unsettledIntents) {
      if (!active.has(intent.id)) add(intent.id, intent.symbol);
    }

    const configured = this.options.accountMode;
    const invalidConfigured = !configured || !ACCOUNT_FINGERPRINT.test(configured.fingerprint)
      || typeof configured.multiAssets !== "boolean" || !currentMode;
    const modeChanged = invalidConfigured ? true : configured.dualSide !== currentMode.dualSide
      || configured.multiAssets !== currentMode.multiAssets;
    const modeMismatchKind = !currentMode ? "mode-read-unavailable"
      : !configured || !ACCOUNT_FINGERPRINT.test(configured.fingerprint) || typeof configured.multiAssets !== "boolean"
        ? "startup-mode-invalid" : "startup-mode-changed";
    if (active.size === 0) {
      if (invalidConfigured || modeChanged) {
        return [await this.issue({
          category: "ACCOUNT_MODE_MISMATCH",
          severity: "CRITICAL",
          symbol: null,
          expectedValue: null,
          actualValue: null,
          message: "当前账户模式与启动指纹不一致或不可证明，禁止新开仓并等待重新对账",
          localIdentity: "account",
          mismatchKind: modeMismatchKind,
        })];
      }
      return [];
    }
    const incompatible = new Map<string, { symbol: string; legacy: boolean }>();
    for (const [id, record] of active) {
      const fingerprintMismatch = invalidConfigured || record.fingerprints.some((fingerprint) =>
        typeof fingerprint !== "string" || !ACCOUNT_FINGERPRINT.test(fingerprint)
        || fingerprint !== configured?.fingerprint);
      if (record.frozen || modeChanged || fingerprintMismatch) {
        incompatible.set(id, { symbol: record.symbol, legacy: record.frozen });
      }
    }
    if (incompatible.size === 0) return [];
    await this.options.orders.freezeCompatibility([...incompatible.keys()]);
    const issues: ReconciliationIssue[] = [];
    for (const [id, record] of incompatible) {
      issues.push(await this.issue({
        category: "ACCOUNT_MODE_MISMATCH",
        severity: "CRITICAL",
        symbol: record.symbol,
        expectedValue: null,
        actualValue: null,
        message: `${id} ${record.legacy ? "历史兼容冻结仍然有效" : "账户模式指纹变化或缺失"}，已持久冻结，禁止 submit/replace/protect/exit-retry`,
        localIdentity: id,
        mismatchKind: record.legacy ? "legacy-compatibility-freeze"
          : invalidConfigured || modeChanged ? modeMismatchKind : "record-fingerprint-mismatch",
      }));
    }
    return issues;
  }

  private hasProtection(
    position: LivePosition,
    localOrders: LiveOrder[],
    remoteOrders: BinanceOpenOrder[],
    dualSide: boolean,
  ): boolean {
    return localOrders.some((local) => local.intentId === position.id && local.symbol === position.symbol
      && local.positionSide === position.positionSide && local.entrySemantics === "REDUCE"
      && local.type === "STOP_MARKET" && !TERMINAL_ORDER_STATUSES.has(local.status)
      && local.stopPrice !== null && sameDecimal(local.stopPrice, position.stopPrice)
      && sameDecimal(local.originalQuantity, position.quantity)
      && remoteOrders.some((remote) => (remote.clientOrderId === local.clientOrderId
        || (local.exchangeOrderId !== null && String(remote.orderId) === local.exchangeOrderId))
        && remoteOrderMatches(local, remote, dualSide)));
  }

  private async issue(issue: Omit<NewReconciliationIssue, "detectedAt">): Promise<ReconciliationIssue> {
    const withDetection = { ...issue, detectedAt: this.now() };
    const fingerprint = reconciliationIssueFingerprint(withDetection);
    const existing = this.roundIssues?.get(fingerprint);
    if (existing) return existing;
    const recorded = await this.options.store.recordIssue(withDetection);
    this.roundIssues?.set(fingerprint, recorded);
    return recorded;
  }
}

export function signedPositionQuantity(position: LivePosition): DecimalString {
  return position.side === "SHORT" ? `-${decimal(position.quantity)}` : decimal(position.quantity);
}
