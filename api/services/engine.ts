import type {
  AccountSnapshot,
  EngineState,
  Market,
  MarketQuality,
  Opportunity,
  PositionView,
  TradingSettings,
  VolatilityState,
  CandleUpdate,
} from "@contracts/trading";
import { binance } from "./binance";
import { candleService, type CandleProvider } from "./candleProvider";
import type { CandleService } from "./candleService";
import { analyzeMarket } from "./opportunity";
import {
  createExecutionCoordinator,
  executionCoordinator,
  paperExecutionAdapter,
  type ExecutionCoordinator,
} from "./executionCoordinator";
import { addEvent, getSettings } from "../queries/trading";
import { getVolatilityState, saveVolatilityState } from "../queries/volatility";
import { getDb } from "../queries/connection";
import { equitySnapshots } from "@db/schema";
import { log } from "../lib/logger";
import { sanitizedErrorMessage } from "../live/errorDiagnostics";
import {
  MarketMonitor,
  type MonitorMetrics,
  type MonitorObservabilitySnapshot,
  type SymbolMonitorMetrics,
} from "./marketMonitor";
import { evaluateVolatility, type EvaluateVolatilityInput } from "./volatility";
import { atrSeries, closedCandles } from "./indicators";
import {
  evaluateMomentumCandidate,
  momentumCandidateSchema,
  type MomentumCandidate,
  type MomentumEvaluation,
  type MomentumFeatureFrame,
} from "./momentum";

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = { status: "fulfilled", value: await worker(items[index]) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

export interface EngineMarketClient {
  readonly dataSource: "MAINNET" | "TESTNET";
  readonly sourceGeneration: number;
  readonly isConnected: boolean;
  getMarkets(settings: TradingSettings): Promise<Market[]>;
  getMarketSnapshot(symbol: string): ReturnType<typeof binance.getMarketSnapshot>;
  getCandles(symbol: string, interval: string, limit?: number): ReturnType<typeof binance.getCandles>;
  getCandlesRange?(
    symbol: string,
    interval: string,
    startTime: number,
    endTime: number,
    limit?: number,
  ): ReturnType<typeof binance.getCandlesRange>;
  getBaselineCandles(symbol: string, interval: "5m", days: number): ReturnType<typeof binance.getBaselineCandles>;
}

export interface EngineMonitor {
  start(symbols: string[]): void;
  stop(): void;
  getMetrics(): MonitorMetrics;
  getSymbolMetrics(symbol: string): SymbolMonitorMetrics | undefined;
  getObservabilitySnapshot?(): MonitorObservabilitySnapshot;
}

export type EngineRiskData = Omit<
  EvaluateVolatilityInput,
  "symbol" | "settings" | "quality" | "currentSpreadBps"
>;

type EventLevel = "INFO" | "WARN" | "ERROR" | "SUCCESS";
type OpenResult = import("./executionCoordinator").OpenExecutionResult;

export interface TradingEngineDependencies {
  now: () => number;
  market: EngineMarketClient;
  candles: CandleProvider;
  monitor: EngineMonitor;
  getSettings: typeof getSettings;
  getOpenPositions: () => Promise<PositionView[]>;
  getAccountSnapshot: () => Promise<AccountSnapshot>;
  saveEquitySnapshot: (snapshot: AccountSnapshot) => Promise<void>;
  manageOpenPositions: () => Promise<void>;
  getVolatilityState: typeof getVolatilityState;
  saveVolatilityState: typeof saveVolatilityState;
  addEvent: (level: EventLevel, category: string, message: string, symbol?: string) => Promise<void>;
  riskData: (symbol: string, settings: TradingSettings) => Promise<EngineRiskData>;
  analyzeMarket: typeof analyzeMarket;
  openPaperPosition: (opportunity: Opportunity, executionHealthy: () => boolean) => Promise<OpenResult>;
  executionCoordinator?: ExecutionCoordinator;
  concurrency: number;
}

interface AtrBaseline {
  loadedAt: number;
  currentAtr: number;
  atrBaseline: number[];
}

const emptyRiskData: EngineRiskData = {
  currentAtr: Number.NaN,
  atrBaseline: [],
  currentTickReturn: Number.NaN,
  tickReturnBaseline: [],
  spreadBaselineBps: [],
};

function disconnectedQuality(reason: string): MarketQuality {
  return { valid: false, reasons: [reason], bookAgeMs: null, markAgeMs: null, candleAgeMs: null };
}

export class ManualScanNotReadyError extends Error {
  readonly ready = false;
  readonly state: ReturnType<CandleProvider["getHealth"]>["state"];
  readonly reasons: string[];

  constructor(state: ReturnType<CandleProvider["getHealth"]>["state"], reasons: string[]) {
    super(`本地K线未就绪（${state}）：${reasons.join("；")}`);
    this.name = "ManualScanNotReadyError";
    this.state = state;
    this.reasons = reasons;
  }
}

export class TradingEngine {
  markets: Market[] = [];
  opportunities: Opportunity[] = [];
  lastScanAt: string | null = null;
  scanning = false;

  private readonly deps: TradingEngineDependencies;
  private readonly executionCoordinator: ExecutionCoordinator;
  private ticking = false;
  private riskChecking = false;
  private lastSnapshot = 0;
  private lastRiskCheck = 0;
  private readonly swingCloseInFlight = new Set<string>();
  private readonly processedSwingCloses = new Set<string>();
  private lastPositionCheck = 0;
  private lastUniverseRefresh = 0;
  private universeRetryNotBefore = 0;
  private lastTickError: { message: string; loggedAt: number } | null = null;
  private generation = 0;
  private readonly symbolGenerations = new Map<string, number>();
  private monitorKey = "";
  private marketSource: "MAINNET" | "TESTNET";
  private marketGeneration: number;
  private states = new Map<string, VolatilityState>();
  private invalidatedStateSymbols = new Set<string>();
  private failedRiskSymbols = new Set<string>();
  private reportedErrors = new Map<string, string>();
  private atrBaselines = new Map<string, AtrBaseline>();
  private tickReturns = new Map<string, number[]>();
  private tickCloses = new Map<string, number>();
  private tickPreviousCloses = new Map<string, number>();
  private lastOneMinuteAt = new Map<string, number>();
  private spreadSamples = new Map<string, { bookTime: number; values: number[] }>();
  private momentumVolatilitySamples = new Map<string, { eventTime: number; value: number }[]>();

  constructor(dependencies: Partial<TradingEngineDependencies> = {}) {
    const now = dependencies.now ?? Date.now;
    const market = dependencies.market ?? binance;
    const candles = dependencies.candles ?? candleService;
    const hasPaperOverrides = Boolean(
      dependencies.openPaperPosition || dependencies.manageOpenPositions
      || dependencies.getAccountSnapshot || dependencies.getOpenPositions,
    );
    const coordinator = dependencies.executionCoordinator ?? (hasPaperOverrides
      ? createExecutionCoordinator({
          market,
          candles,
          getSettings: dependencies.getSettings,
          paper: {
            ...paperExecutionAdapter,
            ...(dependencies.openPaperPosition ? { open: dependencies.openPaperPosition } : {}),
            ...(dependencies.manageOpenPositions ? { manage: dependencies.manageOpenPositions } : {}),
            ...(dependencies.getAccountSnapshot ? { account: dependencies.getAccountSnapshot } : {}),
            ...(dependencies.getOpenPositions ? {
              positions: dependencies.getOpenPositions,
              localPositions: dependencies.getOpenPositions,
            } : {}),
          },
        })
      : executionCoordinator);
    this.executionCoordinator = coordinator;
    this.deps = {
      now,
      market,
      candles,
      monitor: dependencies.monitor ?? new MarketMonitor({
        client: market,
        now,
        candleService: candles as CandleService,
        onRiskPrice: (symbol, price, eventTime, sourceGeneration) => (
          coordinator.onRiskPrice(symbol, price, eventTime, sourceGeneration)
        ),
      }),
      getSettings: dependencies.getSettings ?? getSettings,
      getOpenPositions: () => coordinator.positions(),
      getAccountSnapshot: () => coordinator.account(),
      saveEquitySnapshot: dependencies.saveEquitySnapshot ?? (async (snapshot) => {
        await getDb().insert(equitySnapshots).values({
          equity: snapshot.equity,
          cash: snapshot.cash,
          unrealized: snapshot.unrealizedPnl,
        });
      }),
      manageOpenPositions: () => coordinator.manage(),
      getVolatilityState: dependencies.getVolatilityState ?? getVolatilityState,
      saveVolatilityState: dependencies.saveVolatilityState ?? saveVolatilityState,
      addEvent: dependencies.addEvent ?? addEvent,
      riskData: dependencies.riskData ?? ((symbol, settings) => this.loadRiskData(symbol, settings)),
      analyzeMarket: dependencies.analyzeMarket ?? analyzeMarket,
      openPaperPosition: (opportunity, executionHealthy) => coordinator.open(opportunity, executionHealthy),
      concurrency: dependencies.concurrency ?? 3,
    };
    this.marketSource = this.deps.market.dataSource;
    this.marketGeneration = this.deps.market.sourceGeneration;
    this.deps.candles.onClosed((update) => this.receiveClosedCandle(update));
  }

  private candidates(settings: TradingSettings) {
    return this.markets.filter((item) => item.eligible).slice(0, settings.universeSize);
  }

  private async syncMonitor(settings: TradingSettings) {
    const scanSymbols = this.candidates(settings).map((item) => item.symbol);
    let sourceChanged = false;
    if (this.marketSource !== this.deps.market.dataSource || this.marketGeneration !== this.deps.market.sourceGeneration) {
      for (const symbol of new Set([...this.states.keys(), ...scanSymbols])) this.invalidatedStateSymbols.add(symbol);
      this.states.clear();
      this.failedRiskSymbols.clear();
      this.atrBaselines.clear();
      this.tickReturns.clear();
      this.tickCloses.clear();
      this.tickPreviousCloses.clear();
      this.lastOneMinuteAt.clear();
      this.spreadSamples.clear();
      this.momentumVolatilitySamples.clear();
      this.discardOpportunities();
      this.monitorKey = "";
      this.lastRiskCheck = 0;
      this.marketSource = this.deps.market.dataSource;
      this.marketGeneration = this.deps.market.sourceGeneration;
      sourceChanged = true;
    }
    const openPositions = await this.deps.getOpenPositions();
    const symbols = [...new Set([
      ...scanSymbols,
      ...openPositions.map((position) => position.symbol.toUpperCase()),
    ])].sort();
    const key = `${this.deps.market.dataSource}:${this.deps.market.sourceGeneration}:${symbols.join(",")}`;
    if (key !== this.monitorKey) {
      if (symbols.length > 0) this.deps.monitor.start(symbols);
      else this.deps.monitor.stop();
      this.monitorKey = key;
    }
    return sourceChanged;
  }

  async refreshMarkets() {
    const settings = await this.deps.getSettings();
    this.markets = await this.deps.market.getMarkets(settings);
    const sourceChanged = await this.syncMonitor(settings);
    if (sourceChanged) await this.reevaluateRisk(this.candidates(settings).map((item) => item.symbol));
    this.lastUniverseRefresh = this.deps.now();
    return this.markets;
  }

  private async refreshUniverseIfDue() {
    const now = this.deps.now();
    if (now < this.universeRetryNotBefore) return false;
    if (!this.markets.length || now - this.lastUniverseRefresh >= 300_000) {
      try {
        await this.refreshMarkets();
        this.universeRetryNotBefore = 0;
        return true;
      } catch (error) {
        this.universeRetryNotBefore = now + 5_000;
        throw error;
      }
    }
    return false;
  }

  getDashboardObservability() {
    const snapshot = this.deps.monitor.getObservabilitySnapshot?.();
    const monitor = snapshot?.metrics ?? this.deps.monitor.getMetrics();
    const quality = Object.fromEntries(this.markets.map((market) => {
      if (!monitor.sourceHealthy) return [market.symbol, disconnectedQuality("共享行情源故障")];
      const symbolQuality = snapshot
        ? snapshot.symbols[market.symbol]?.quality
        : this.deps.monitor.getSymbolMetrics(market.symbol)?.quality;
      return [market.symbol, symbolQuality ?? disconnectedQuality("等待行情")];
    }));
    return {
      states: [...this.states.values()],
      quality,
      monitor,
    };
  }

  private sourceHealthy() {
    return this.deps.monitor.getMetrics().sourceHealthy;
  }

  private symbolQuality(symbol: string) {
    if (!this.sourceHealthy()) return disconnectedQuality("共享行情源故障");
    return this.deps.monitor.getSymbolMetrics(symbol)?.quality ?? disconnectedQuality("等待行情");
  }

  private discardOpportunities(symbol?: string) {
    this.generation += 1;
    if (symbol) this.symbolGenerations.set(symbol, (this.symbolGenerations.get(symbol) ?? 0) + 1);
    this.opportunities = symbol
      ? this.opportunities.filter((item) => item.symbol !== symbol)
      : [];
  }

  private async report(level: EventLevel, category: string, message: string, symbol?: string) {
    const errorKey = `${category}:${symbol ?? ""}`;
    if (level === "ERROR" && this.reportedErrors.get(errorKey) === message) return;
    try {
      await this.deps.addEvent(level, category, message, symbol);
      if (level === "ERROR") this.reportedErrors.set(errorKey, message);
    } catch (error) {
      log.error("engine event write failed", {
        category,
        symbol,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async evaluateSymbol(symbol: string, settings: TradingSettings) {
    try {
      const sourceGeneration = this.marketGeneration;
      const persisted = await this.deps.getVolatilityState(symbol);
      const previous = this.invalidatedStateSymbols.has(symbol) ? null : persisted;
      const metrics = this.deps.monitor.getSymbolMetrics(symbol);
      const quality = this.symbolQuality(symbol);
      const risk = quality.valid ? await this.deps.riskData(symbol, settings) : emptyRiskData;
      const previousForEvaluation = previous && previous.mode !== "NORMAL"
        ? { ...previous, stableSince: metrics?.stableSince ?? null }
        : previous;
      const evaluated = evaluateVolatility({
        symbol,
        settings,
        quality,
        currentSpreadBps: metrics?.snapshot?.spreadBps ?? Number.NaN,
        ...risk,
      }, previousForEvaluation, this.deps.now());
      const lastDataAt = metrics?.oneMinute?.eventTime ?? metrics?.snapshot?.markTime;
      const next: VolatilityState = {
        symbol: evaluated.symbol,
        mode: evaluated.mode,
        confirmationCount: evaluated.confirmationCount,
        stableSince: evaluated.stableSince,
        metrics: evaluated.metrics,
        lastDataAt: lastDataAt !== undefined && Number.isFinite(lastDataAt) && lastDataAt >= 0 ? lastDataAt : 0,
        version: evaluated.version,
      };
      if (sourceGeneration !== this.marketGeneration) {
        this.invalidatedStateSymbols.add(symbol);
        return;
      }
      await this.deps.saveVolatilityState(next);
      if (sourceGeneration !== this.marketGeneration) {
        this.invalidatedStateSymbols.add(symbol);
        return;
      }
      this.invalidatedStateSymbols.delete(symbol);
      this.states.set(symbol, next);
      this.failedRiskSymbols.delete(symbol);
      this.reportedErrors.delete(`单币风控失败:${symbol}`);

      const previousMode = previous?.mode ?? "NORMAL";
      const transitioned = previousMode !== next.mode || previous?.version !== next.version;
      if (transitioned) {
        await this.report(
          next.mode === "EXTREME" ? "WARN" : "INFO",
          "三态迁移",
          `${previousMode}→${next.mode}；version ${previous?.version ?? 0}→${next.version}；${evaluated.reasons.join("、") || "指标稳定"}`,
          symbol,
        );
      }
      if (transitioned || !quality.valid) this.discardOpportunities(symbol);
    } catch (error) {
      this.failedRiskSymbols.add(symbol);
      this.discardOpportunities(symbol);
      log.error("symbol risk evaluation failed", { symbol, error: String(error) });
      await this.report("ERROR", "单币风控失败", error instanceof Error ? error.message : String(error), symbol);
    }
  }

  async reevaluateRisk(symbols?: string[]) {
    if (this.riskChecking) return;
    this.riskChecking = true;
    this.lastRiskCheck = this.deps.now();
    try {
      const settings = await this.deps.getSettings();
      const selected = symbols ?? this.candidates(settings).map((item) => item.symbol);
      await mapWithConcurrency([...new Set(selected)], this.deps.concurrency, async (symbol) => {
        await this.evaluateSymbol(symbol, settings);
        return null;
      });
    } finally {
      this.riskChecking = false;
    }
  }

  private canUseSignal(item: Opportunity) {
    const current = this.states.get(item.symbol);
    return this.sourceHealthy()
      && item.sourceGeneration === this.deps.market.sourceGeneration
      && !this.failedRiskSymbols.has(item.symbol)
      && current?.mode !== "EXTREME"
      && current?.version === item.stateVersion
      && this.symbolQuality(item.symbol).valid;
  }

  private recordMomentumVolatility(frame: MomentumFeatureFrame): void {
    const value = frame.realized_volatility;
    if (frame.quality !== "GOOD" || value === null || !Number.isFinite(value) || value < 0) return;
    const samples = [...(this.momentumVolatilitySamples.get(frame.symbol) ?? []), {
      eventTime: frame.event_time, value,
    }].filter((sample) => sample.eventTime >= frame.event_time - 120_000).slice(-2_000);
    this.momentumVolatilitySamples.set(frame.symbol, samples);
  }

  private momentumVolatilityP80(symbol: string): number {
    const values = (this.momentumVolatilitySamples.get(symbol) ?? []).map((sample) => sample.value)
      .sort((left, right) => left - right);
    return values.length >= 2 ? values[Math.ceil(values.length * 0.8) - 1] : Number.NaN;
  }

  isMomentumSourceAllowed() {
    return this.deps.market.dataSource === "MAINNET";
  }

  async receiveMomentumFrame(frame: MomentumFeatureFrame): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!this.isMomentumSourceAllowed()) return { ok: false, reason: "Rust MOMENTUM 仅支持 MAINNET" };
    this.recordMomentumVolatility(frame);
    await this.executionCoordinator.receiveMomentumFrame(frame);
    return { ok: true };
  }

  async receiveMomentumCandidate(input: MomentumCandidate): Promise<MomentumEvaluation> {
    if (!this.isMomentumSourceAllowed()) return { ok: false, reason: "Rust MOMENTUM 仅支持 MAINNET" };
    const settings = await this.deps.getSettings();
    if (!settings.momentumEnabled || settings.strategyMode === "SWING") {
      return { ok: false, reason: "动量模式已关闭" };
    }
    const parsed = momentumCandidateSchema.safeParse(input);
    if (!parsed.success) return { ok: false, reason: "动量候选格式无效" };
    const candidate = parsed.data;
    const volatilityP80 = this.momentumVolatilityP80(candidate.symbol);
    this.recordMomentumVolatility(candidate.frame);
    await this.executionCoordinator.observeMomentumFrame(candidate.frame);

    let market = this.markets.find((item) => item.symbol === candidate.symbol);
    if (!market) {
      await this.refreshUniverseIfDue();
      market = this.markets.find((item) => item.symbol === candidate.symbol);
    }
    if (!market) return { ok: false, reason: "动量候选合约不在当前市场" };
    const sourceGeneration = this.marketGeneration;
    await this.reevaluateRisk([candidate.symbol]);
    const state = this.states.get(candidate.symbol);
    if (!state || sourceGeneration !== this.marketGeneration) {
      return { ok: false, reason: "动量风险状态不可用或数据源已切换" };
    }
    const [candles4h, candles1h, candles15m, candles1m] = await Promise.all([
      this.deps.candles.getCandles(candidate.symbol, "4h", 220),
      this.deps.candles.getCandles(candidate.symbol, "1h", 220),
      this.deps.candles.getCandles(candidate.symbol, "15m", 220),
      this.deps.candles.getCandles(candidate.symbol, "1m", 122),
    ]);
    if (sourceGeneration !== this.marketGeneration) return { ok: false, reason: "动量数据源代际陈旧" };
    const evaluation = evaluateMomentumCandidate({
      candidate,
      context: {
        market,
        state,
        sourceGeneration,
        candles4h,
        candles1h,
        candles15m,
        candles1m,
        volatilityP80,
      },
      settings,
      now: this.deps.now(),
    });
    if (!evaluation.ok) return evaluation;
    const opportunity = evaluation.opportunity;
    this.opportunities = [
      ...this.opportunities.filter((item) => item.symbol !== opportunity.symbol || item.strategyType !== "MOMENTUM"),
      opportunity,
    ];
    if (!settings.autoTrade) return evaluation;
    if (!this.canUseSignal(opportunity)) {
      this.opportunities = this.opportunities.filter((item) => item.signalId !== opportunity.signalId);
      return { ok: false, reason: "动量行情、风险状态或数据源健康门未通过" };
    }
    const openPositions = await this.deps.getOpenPositions();
    if (openPositions.length >= settings.maxPositions) return { ok: false, reason: "持仓数量达到上限" };
    if (openPositions.some((position) => position.symbol === opportunity.symbol)) {
      return { ok: false, reason: "同一合约已有持仓" };
    }
    const opened = await this.deps.openPaperPosition(opportunity, () => this.canUseSignal(opportunity));
    return opened.ok ? evaluation : { ok: false, reason: opened.reason };
  }

  private async receiveClosedCandle(update: CandleUpdate): Promise<void> {
    if (!update.closed || update.candle.closeTime > this.deps.now()) return;
    let health: ReturnType<CandleProvider["getHealth"]>;
    try {
      health = this.deps.candles.getHealth(update.symbol);
    } catch {
      return;
    }
    if (health.state !== "LIVE_STREAMING" || health.sourceGeneration !== this.marketGeneration) return;
    try {
      await this.executionCoordinator.onClosedCandle?.(
        update.symbol, update.interval, update.candle.closeTime, health.sourceGeneration,
      );
    } catch (error) {
      log.error("closed-candle protection failed", { symbol: update.symbol, error: String(error) });
    }
    if (update.interval !== "5m") return;
    const closeKey = `${health.sourceGeneration}:${update.symbol}:${update.candle.closeTime}`;
    if (this.swingCloseInFlight.has(closeKey) || this.processedSwingCloses.has(closeKey)) return;
    this.swingCloseInFlight.add(closeKey);
    try {
      const settings = await this.deps.getSettings();
      if (settings.strategyMode === "MOMENTUM") return;
      const item = this.candidates(settings).find((candidate) => candidate.symbol === update.symbol);
      if (!item) return;
      await this.reevaluateRisk([update.symbol]);
      const current = this.states.get(update.symbol);
      if (!current || health.sourceGeneration !== this.marketGeneration) return;
      const symbolGeneration = this.symbolGenerations.get(update.symbol) ?? 0;
      const analyzed = await this.deps.analyzeMarket(item, settings, {
        now: this.deps.now(),
        stateVersion: current.version,
        sourceGeneration: this.marketGeneration,
      }, this.deps.candles);
      if (symbolGeneration !== (this.symbolGenerations.get(update.symbol) ?? 0)
        || health.sourceGeneration !== this.marketGeneration
        || analyzed.sourceGeneration !== this.marketGeneration
        || analyzed.stateVersion !== current.version
        || this.states.get(update.symbol)?.version !== current.version
        || analyzed.signalCloseTime !== update.candle.closeTime) return;

      this.processedSwingCloses.add(closeKey);
      if (this.processedSwingCloses.size > 2_000) {
        this.processedSwingCloses.delete(this.processedSwingCloses.values().next().value!);
      }
      const diagnosticOnly = current.mode === "EXTREME" || !this.symbolQuality(update.symbol).valid;
      const opportunity = diagnosticOnly ? {
        ...analyzed,
        status: "BLOCKED" as const,
        reasons: [...analyzed.reasons, "风险状态或行情质量不合格，仅供衰竭诊断"],
      } : analyzed;
      this.opportunities = [
        ...this.opportunities.filter((candidate) => candidate.symbol !== update.symbol || candidate.strategyType !== "SWING"),
        opportunity,
      ];
      if (!settings.autoTrade || opportunity.status !== "READY") return;
      if (!this.canUseSignal(opportunity)) {
        this.discardOpportunities(update.symbol);
        return;
      }
      const openRows = await this.deps.getOpenPositions();
      if (openRows.length >= settings.maxPositions
        || openRows.some((position) => position.symbol === update.symbol)) return;
      if (!this.canUseSignal(opportunity)) {
        this.discardOpportunities(update.symbol);
        return;
      }
      let result: OpenResult;
      try {
        result = await this.deps.openPaperPosition(opportunity, () => this.canUseSignal(opportunity));
      } catch (error) {
        log.error("symbol execution failed", { symbol: update.symbol, error: String(error) });
        await this.report(
          "ERROR",
          "单币执行失败",
          error instanceof Error ? error.message : String(error),
          update.symbol,
        );
        return;
      }
      if (!result.ok && !result.reason.includes("已有持仓")) {
        await this.report("WARN", "风险拒绝", result.reason, update.symbol);
      }
    } catch (error) {
      log.error("closed-candle analysis failed", { symbol: update.symbol, error: String(error) });
      await this.report(
        "ERROR",
        "单币扫描失败",
        error instanceof Error ? error.message : String(error),
        update.symbol,
      );
    } finally {
      this.swingCloseInFlight.delete(closeKey);
    }
  }

  async scan(manual = false) {
    if (this.scanning) return this.opportunities;
    this.scanning = true;
    this.discardOpportunities();
    try {
      const settings = await this.deps.getSettings();
      if (!this.markets.length) {
        throw new ManualScanNotReadyError("BOOTSTRAPPING", ["本地合约快照为空，等待低频预算刷新"]);
      }
      await this.syncMonitor(settings);
      const candidates = this.candidates(settings);
      const symbols = candidates.map((item) => item.symbol);
      const notReady = symbols.map((symbol) => this.deps.candles.getHealth(symbol))
        .filter((health) => health.state !== "LIVE_STREAMING" || health.sourceGeneration !== this.marketGeneration);
      if (notReady.length > 0) {
        throw new ManualScanNotReadyError(notReady[0].state, notReady.map((health) =>
          `${health.symbol}: ${health.state}${health.errorReason ? `（${health.errorReason}）` : ""}`));
      }
      if (this.lastRiskCheck !== this.deps.now() || symbols.some((symbol) => !this.states.has(symbol))) {
        await this.reevaluateRisk(symbols);
      }
      const generation = this.generation;
      const signalCandidates = candidates.filter((item) => {
        const current = this.states.get(item.symbol);
        return current && !this.failedRiskSymbols.has(item.symbol);
      });
      const results = await mapWithConcurrency(signalCandidates, this.deps.concurrency, async (item) => {
        const current = this.states.get(item.symbol)!;
        return this.deps.analyzeMarket(item, settings, {
          now: this.deps.now(),
          stateVersion: current.version,
          sourceGeneration: this.marketGeneration,
        }, this.deps.candles);
      });
      if (generation !== this.generation) return this.opportunities;

      const opportunities: Opportunity[] = [];
      for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") {
          const symbol = signalCandidates[index].symbol;
          const diagnosticOnly = this.states.get(symbol)?.mode === "EXTREME" || !this.symbolQuality(symbol).valid;
          opportunities.push(diagnosticOnly ? {
            ...result.value,
            status: "BLOCKED",
            reasons: [...result.value.reasons, "风险状态或行情质量不合格，仅供衰竭诊断"],
          } : result.value);
        } else {
          const symbol = signalCandidates[index].symbol;
          log.error("opportunity analysis failed", { symbol, error: String(result.reason) });
          await this.report(
            "ERROR",
            "单币扫描失败",
            result.reason instanceof Error ? result.reason.message : String(result.reason),
            symbol,
          );
          if (generation !== this.generation) return this.opportunities;
        }
      }
      if (generation !== this.generation) return this.opportunities;
      this.opportunities = opportunities.sort((a, b) =>
        Number(b.status === "READY") - Number(a.status === "READY") || b.score - a.score);
      this.lastScanAt = new Date(this.deps.now()).toISOString();

      if (manual) {
        await this.report("INFO", "扫描", `完成 ${candidates.length} 个高流动性合约本地扫描，${this.opportunities.filter((item) => item.status === "READY").length} 个可执行机会`);
      }
      return this.opportunities;
    } catch (error) {
      await this.report("ERROR", "扫描异常", error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.scanning = false;
    }
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const settings = await this.deps.getSettings();
      if (!await this.refreshUniverseIfDue()) await this.syncMonitor(settings);

      const protectedMode = !this.sourceHealthy()
        || [...this.states.values()].some((item) => item.mode !== "NORMAL");
      const riskInterval = (protectedMode ? settings.highRiskCheckIntervalSeconds : settings.normalScanIntervalSeconds) * 1000;
      if (this.deps.now() - this.lastRiskCheck >= riskInterval) {
        await this.reevaluateRisk();
      }

      const positionInterval = (protectedMode ? settings.highRiskCheckIntervalSeconds : Math.min(20, settings.normalScanIntervalSeconds)) * 1000;
      if (this.deps.now() - this.lastPositionCheck >= positionInterval) {
        this.lastPositionCheck = this.deps.now();
        try {
          await this.deps.manageOpenPositions();
        } catch (error) {
          const nested = typeof error === "object" && error !== null && "errors" in error
            ? (error as { errors: unknown }).errors : null;
          const causes = Array.isArray(nested) ? nested : [error];
          const diagnostics = causes.map((cause) => sanitizedErrorMessage(cause, "POSITION_MANAGEMENT"));
          for (const diagnostic of diagnostics) {
            log.error("position management stage failed", { error: diagnostic });
          }
          await this.report("ERROR", "持仓管理异常", diagnostics.join("; "));
        }
      }

      if (this.deps.now() - this.lastSnapshot >= 300_000) {
        const snapshot = await this.deps.getAccountSnapshot();
        if (snapshot.valuationValid) await this.deps.saveEquitySnapshot(snapshot);
        else log.error("equity snapshot skipped: position valuation unavailable", { issues: snapshot.valuationIssues });
        this.lastSnapshot = this.deps.now();
      }
      this.lastTickError = null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const now = this.deps.now();
      if (!this.lastTickError || this.lastTickError.message !== message
        || now - this.lastTickError.loggedAt >= 5_000) {
        log.error("engine tick failed", { error: message });
        this.lastTickError = { message, loggedAt: now };
      }
    } finally {
      this.ticking = false;
    }
  }

  async engineState(snapshot?: AccountSnapshot): Promise<EngineState> {
    if (!this.sourceHealthy()) return "DEGRADED";
    const settings = await this.deps.getSettings();
    const account = snapshot ?? await this.deps.getAccountSnapshot();
    if (!account.valuationValid) return "DEGRADED";
    if (account.dailyLocked || account.todayPnlPct <= -settings.dailyLossLimitPct) return "LOCKED";
    if (!settings.autoTrade) return "PAUSED";
    return "RUNNING";
  }

  private async loadRiskData(symbol: string, settings: TradingSettings): Promise<EngineRiskData> {
    const now = this.deps.now();
    const sourceGeneration = this.marketGeneration;
    let atr = this.atrBaselines.get(symbol);
    if (!atr || now - atr.loadedAt >= 300_000) {
      const [baseline, oneMinute] = await Promise.all([
        this.deps.candles.getCandles(symbol, "5m", Math.ceil(settings.atrBaselineDays * 288)),
        this.deps.candles.getCandles(symbol, "1m", 122),
      ]);
      if (sourceGeneration !== this.marketGeneration) throw new Error("数据源已切换，丢弃旧风险基线");
      const series = atrSeries(closedCandles(baseline, now));
      atr = { loadedAt: now, currentAtr: series.at(-1) ?? Number.NaN, atrBaseline: series };
      this.atrBaselines.set(symbol, atr);
      const closedOneMinute = closedCandles(oneMinute, now);
      const returns: number[] = [];
      for (let index = 1; index < closedOneMinute.length; index += 1) {
        const previous = closedOneMinute[index - 1].close;
        if (previous > 0) returns.push(closedOneMinute[index].close / previous - 1);
      }
      this.tickReturns.set(symbol, returns.slice(-121));
      this.tickCloses.set(symbol, closedOneMinute.at(-1)?.close ?? Number.NaN);
      this.tickPreviousCloses.set(symbol, closedOneMinute.at(-2)?.close ?? Number.NaN);
      this.lastOneMinuteAt.set(symbol, (closedOneMinute.at(-1)?.time ?? 0) * 1000);
    }

    const metrics = this.deps.monitor.getSymbolMetrics(symbol);
    const latest = metrics?.oneMinute;
    if (latest) {
      const openTime = latest.candle.time * 1000;
      const previousOpenTime = this.lastOneMinuteAt.get(symbol) ?? 0;
      if (openTime > 0 && openTime >= previousOpenTime) {
        const sameCandle = openTime === previousOpenTime;
        const previousClose = sameCandle ? this.tickPreviousCloses.get(symbol) : this.tickCloses.get(symbol);
        if (previousClose && previousClose > 0) {
          const returns = [...(this.tickReturns.get(symbol) ?? [])];
          const nextReturn = latest.candle.close / previousClose - 1;
          if (sameCandle && returns.length) returns[returns.length - 1] = nextReturn;
          else if (!sameCandle) returns.push(nextReturn);
          this.tickReturns.set(symbol, returns.slice(-121));
        }
        if (!sameCandle) this.tickPreviousCloses.set(symbol, previousClose ?? Number.NaN);
        this.tickCloses.set(symbol, latest.candle.close);
        this.lastOneMinuteAt.set(symbol, openTime);
      }
    }

    const spread = metrics?.snapshot?.spreadBps;
    const bookTime = metrics?.snapshot?.bookTime ?? 0;
    let spreads = this.spreadSamples.get(symbol) ?? { bookTime: 0, values: [] };
    if (spread !== undefined && Number.isFinite(spread) && spread > 0 && bookTime > spreads.bookTime) {
      spreads = { bookTime, values: [...spreads.values, spread].slice(-121) };
      this.spreadSamples.set(symbol, spreads);
    }
    const returns = this.tickReturns.get(symbol) ?? [];
    return {
      currentAtr: atr.currentAtr,
      atrBaseline: atr.atrBaseline,
      currentTickReturn: returns.at(-1) ?? Number.NaN,
      tickReturnBaseline: returns.slice(0, -1),
      spreadBaselineBps: spreads.values.slice(0, -1),
    };
  }
}

export function createTradingEngine(dependencies: Partial<TradingEngineDependencies> = {}) {
  return new TradingEngine(dependencies);
}

export const engine = createTradingEngine();

export function startAutomation(): Promise<void> {
  const scope = globalThis as typeof globalThis & { __waveSentryAutomation?: Promise<void> };
  if (scope.__waveSentryAutomation) return scope.__waveSentryAutomation;
  scope.__waveSentryAutomation = (async () => {
    setInterval(() => void engine.tick(), 1000);
    await engine.tick();
  })();
  return scope.__waveSentryAutomation;
}
