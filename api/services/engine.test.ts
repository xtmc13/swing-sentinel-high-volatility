import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SETTINGS,
  type AccountSnapshot,
  type Candle,
  type CandleInterval,
  type CandleUpdate,
  type Market,
  type MarketQuality,
  type Opportunity,
  type PositionView,
  type TradingSettings,
  type VolatilityState,
} from "@contracts/trading";
import {
  createTradingEngine,
  engine as productionEngine,
  startAutomation,
  type EngineMonitor,
  type EngineRiskData,
  type TradingEngineDependencies,
} from "./engine";
import { BinanceSignedError } from "../live/binanceSigned";

const START = 1_800_000_000_000;
const validQuality: MarketQuality = {
  valid: true,
  reasons: [],
  bookAgeMs: 1,
  markAgeMs: 1,
  candleAgeMs: 1,
};

function market(symbol: string): Market {
  return {
    symbol,
    baseAsset: symbol.replace("USDT", ""),
    price: 100,
    markPrice: 100,
    change24h: 1,
    quoteVolume: 100_000_000,
    spreadBps: 1,
    fundingRate: 0,
    high24h: 110,
    low24h: 90,
    maxLeverage: 20,
    liquidityScore: 90,
    eligible: true,
    filterReason: "流动性合格",
  };
}

function opportunity(symbol: string, now: number, stateVersion: number): Opportunity {
  return {
    id: `${symbol}-${now}`,
    signalId: `SWING:${symbol}:LONG:${now - 1000}:${stateVersion}:0`,
    strategyType: "SWING",
    symbol,
    side: "LONG",
    status: "READY",
    score: 90,
    regime: "多头共振",
    entry: 100,
    stop: 99,
    target: 102.2,
    stopDistancePct: 1,
    rewardRisk: 2.2,
    leverage: 20,
    marginPct: 2,
    riskPct: 0.35,
    reasons: ["测试正式信号"],
    signalCloseTime: now - 1000,
    signalTime: now - 1000,
    expiryTime: now + 14_000,
    triggerPrice: 100,
    limitPrice: 100.02,
    stateVersion,
    sourceGeneration: 0,
    detectorVersion: "swing-closed-candle-v1",
    configVersion: "swing-config-v1",
    atr15: 1,
    createdAt: new Date(now).toISOString(),
  };
}

function state(symbol: string, mode: VolatilityState["mode"] = "NORMAL"): VolatilityState {
  return {
    symbol,
    mode,
    confirmationCount: 0,
    stableSince: null,
    metrics: { atrQuantile: 0.5, tickSigma: 1, spreadRatio: 1 },
    lastDataAt: START,
    version: mode === "NORMAL" ? 0 : 1,
  };
}

function position(symbol: string): PositionView {
  return {
    id: `position-${symbol}`,
    symbol,
    side: "LONG",
    qty: 1,
    initialQty: 1,
    entryPrice: 100,
    markPrice: 101,
    stopPrice: 99,
    targetPrice: 103,
    liquidationPrice: 80,
    leverage: 2,
    margin: 50,
    unrealizedPnl: 1,
    unrealizedPct: 2,
    realizedPnl: 0,
    openedAt: new Date(START - 1000).toISOString(),
    holdingMinutes: 1,
    rMultiple: 0.1,
    valuationValid: true,
    exitPending: false,
  };
}

const account: AccountSnapshot = {
  equity: 100_000,
  cash: 100_000,
  availableMargin: 100_000,
  usedMargin: 0,
  unrealizedPnl: 0,
  realizedPnl: 0,
  todayPnl: 0,
  todayPnlPct: 0,
  dayStartEquity: 100_000,
  valuationValid: true,
  valuationIssues: [],
  dailyLocked: false,
};

const normalRiskData: EngineRiskData = {
  currentAtr: 1,
  atrBaseline: Array.from({ length: 2016 }, (_, index) => index < 1008 ? 0 : 2),
  currentTickReturn: 0,
  tickReturnBaseline: [0, 0, 0],
  spreadBaselineBps: Array(120).fill(1),
};

function localCandleProvider(options: {
  source: () => "MAINNET" | "TESTNET";
  sourceGeneration: () => number;
  baselineCandles?: (source: "MAINNET" | "TESTNET") => Candle[];
  localCandles?: (symbol: string, interval: CandleInterval) => Candle[];
}) {
  let healthState: "BOOTSTRAPPING" | "LIVE_STREAMING" | "RECOVERING" | "STOPPED" = "LIVE_STREAMING";
  const listeners = new Set<(update: CandleUpdate) => void | Promise<void>>();
  const bars = new Map<string, Candle[]>();
  return {
    getCandles: vi.fn(async (symbol: string, interval: CandleInterval, limit: number) => {
      if (healthState !== "LIVE_STREAMING") throw Object.assign(new Error(`本地K线未就绪：${healthState}`), { state: healthState });
      const candles = bars.get(`${symbol}:${interval}`) ?? options.localCandles?.(symbol, interval)
        ?? (interval === "5m" ? options.baselineCandles?.(options.source()) : undefined) ?? [];
      return candles.slice(-limit);
    }),
    onClosed: (listener: (update: CandleUpdate) => void | Promise<void>) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getHealth: (symbol: string) => ({
      symbol,
      source: options.source(),
      sourceGeneration: options.sourceGeneration(),
      state: healthState,
      errorReason: healthState === "LIVE_STREAMING" ? null : `本地缓存${healthState}`,
      lastAggregateTradeId: null,
      lastTradeTime: null,
      lastClosedTime: null,
      lastReconciledTime: null,
      recoveryCount: healthState === "RECOVERING" ? 1 : 0,
      bufferedTrades: 0,
    }),
    setCandles: (symbol: string, interval: CandleInterval, candles: Candle[]) => {
      bars.set(`${symbol}:${interval}`, candles);
    },
    setHealth: (state: typeof healthState) => { healthState = state; },
    emit: async (update: CandleUpdate) => {
      await Promise.all([...listeners].map((listener) => listener(update)));
    },
  };
}

interface HarnessOptions {
  symbols?: string[];
  settings?: Partial<TradingSettings>;
  states?: Record<string, VolatilityState>;
  riskData?: EngineRiskData | ((symbol: string) => EngineRiskData);
  quality?: MarketQuality;
  sourceHealthy?: boolean;
  stableSince?: number | null;
  baselineCandles?: (source: "MAINNET" | "TESTNET") => Candle[];
  localCandles?: (symbol: string, interval: CandleInterval) => Candle[];
  oneMinute?: () => NonNullable<ReturnType<EngineMonitor["getSymbolMetrics"]>>["oneMinute"];
  dependencies?: Partial<TradingEngineDependencies>;
}

function harness(options: HarnessOptions = {}) {
  let now = START;
  const symbols = options.symbols ?? ["BTCUSDT"];
  const settings = { ...DEFAULT_SETTINGS, autoTrade: false, ...options.settings };
  const states = new Map(Object.entries(options.states ?? {}));
  const savedStates: VolatilityState[] = [];
  const events: { level: string; category: string; message: string; symbol?: string }[] = [];
  const opened: Opportunity[] = [];
  let analyses = 0;
  let managed = 0;
  let monitorStarts = 0;
  const monitoredSymbols: string[][] = [];
  let sourceHealthy = options.sourceHealthy ?? true;
  let dataSource: "MAINNET" | "TESTNET" = "MAINNET";
  let sourceGeneration = 0;
  const monitor: EngineMonitor = {
    start: (started) => {
      monitorStarts += 1;
      monitoredSymbols.push([...started]);
    },
    stop: () => undefined,
    getMetrics: () => ({
      running: true,
      source: "MAINNET",
      sourceHealthy,
      connections: 2,
      openConnections: 2,
      reconnects: 0,
      messages: 1,
      malformedMessages: 0,
      missedMessages: 0,
      rateLimits: 0,
      degradedSymbols: options.quality?.valid === false ? symbols.length : 0,
      lastMessageAt: now,
      averageLatencyMs: 1,
      maxLatencyMs: 1,
    }),
    getSymbolMetrics: (symbol) => ({
      symbol,
      connected: options.quality?.valid ?? true,
      degraded: !(options.quality?.valid ?? true),
      quality: options.quality ?? validQuality,
      stableSince: options.stableSince ?? null,
      snapshot: {
        source: "MAINNET",
        symbol,
        bid: 99.9,
        ask: 100.1,
        mid: 100,
        markPrice: 100,
        spreadBps: 1,
        bookTime: now,
        markTime: now,
        observedAt: now,
        quality: options.quality ?? validQuality,
      },
      oneMinute: options.oneMinute?.() ?? null,
      reconnects: 0,
      messages: 1,
      missedMessages: 0,
      lastMessageAt: now,
      averageLatencyMs: 1,
      maxLatencyMs: 1,
    }),
  };
  const candles = localCandleProvider({
    source: () => dataSource,
    sourceGeneration: () => sourceGeneration,
    baselineCandles: options.baselineCandles,
    localCandles: options.localCandles,
  });
  const dependencies: TradingEngineDependencies = {
    now: () => now,
    market: {
      get dataSource() { return dataSource; },
      get sourceGeneration() { return sourceGeneration; },
      isConnected: true,
      getMarkets: async () => symbols.map(market),
      getMarketSnapshot: async () => { throw new Error("not used"); },
      getCandles: vi.fn(async () => { throw new Error("K-line REST is forbidden"); }),
      getBaselineCandles: vi.fn(async () => { throw new Error("Baseline K-line REST is forbidden"); }),
    } as TradingEngineDependencies["market"] & { sourceGeneration: number },
    monitor,
    candles: candles as never,
    getSettings: async () => settings,
    getOpenPositions: async () => [],
    getAccountSnapshot: async () => account,
    saveEquitySnapshot: async () => undefined,
    manageOpenPositions: async () => { managed += 1; },
    getVolatilityState: async (symbol) => states.get(symbol) ?? null,
    saveVolatilityState: async (next) => {
      states.set(next.symbol, next);
      savedStates.push(next);
    },
    addEvent: async (level, category, message, symbol) => {
      events.push({ level, category, message, symbol });
    },
    riskData: async (symbol) => typeof options.riskData === "function"
      ? options.riskData(symbol)
      : options.riskData ?? normalRiskData,
    analyzeMarket: async (item, _settings, context) => {
      analyses += 1;
      return opportunity(item.symbol, context?.now ?? now, context?.stateVersion ?? 0);
    },
    openPaperPosition: async (item) => {
      opened.push(item);
      return { ok: true as const, positionId: item.id, reason: "模拟开仓成交" };
    },
    concurrency: 3,
    ...options.dependencies,
  };
  const engine = createTradingEngine(dependencies);
  engine.markets = symbols.map(market);
  return {
    engine,
    candles,
    settings,
    states,
    savedStates,
    events,
    opened,
    monitor,
    advance: (ms: number) => { now += ms; },
    analyses: () => analyses,
    managed: () => managed,
    monitorStarts: () => monitorStarts,
    monitoredSymbols,
    setSourceHealthy: (healthy: boolean) => { sourceHealthy = healthy; },
    setDataSource: (source: "MAINNET" | "TESTNET") => {
      dataSource = source;
      sourceGeneration += 1;
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

function momentumCandidateForTest() {
  return {
    candidate_id: "BTCUSDT:4:2:LONG",
    symbol: "BTCUSDT",
    side: "LONG" as const,
    reference_price: 100.02,
    created_time: START - 10,
    expires_at: START + 740,
    frame: {
      symbol: "BTCUSDT",
      event_time: START - 20,
      received_time: START - 10,
      sequence: 2,
      generation: 4,
      quality: "GOOD" as const,
      config_hash: "a".repeat(64),
      mark_price: 100.02,
      microprice: 100.02,
      spread_bps: 1,
      depth_imbalance: 0.2,
      aggressive_buy_volume: 3,
      aggressive_sell_volume: 1,
      short_return: 0.001,
      burst_z: 2.5,
      realized_volatility: 0.02,
    },
  };
}

function momentumCandles(count: number, intervalMs: number): Candle[] {
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + index * 0.02;
    const time = START - (count - index) * intervalMs;
    return {
      time,
      closeTime: time + intervalMs - 1,
      open: close - 0.02,
      high: close + 0.5,
      low: close - 0.5,
      close,
      volume: 100,
    };
  });
}

function momentumEngineHarness(
  autoTrade: boolean,
  riskData?: EngineRiskData | ((symbol: string) => EngineRiskData),
) {
  const open = vi.fn(async (_opportunity: Opportunity, _executionHealthy?: () => boolean) => {
    void _opportunity;
    void _executionHealthy;
    return { ok: true as const, positionId: "momentum-position", reason: "模拟开仓成交" };
  });
  const observeMomentumFrame = vi.fn();
  const receiveMomentumFrame = vi.fn(async () => undefined);
  const coordinator = {
    open,
    observeMomentumFrame,
    receiveMomentumFrame,
    positions: vi.fn(async () => []),
  };
  const oneMinute: Candle[] = [
    { time: START - 120_000, closeTime: START - 60_001, open: 99.9, high: 100, low: 99.8, close: 99.9, volume: 10 },
    { time: START - 60_000, closeTime: START - 1, open: 99.9, high: 100, low: 99.8, close: 99.9, volume: 10 },
  ];
  const h = harness({
    settings: { autoTrade, momentumEnabled: true, strategyMode: "MOMENTUM" },
    riskData,
    states: { BTCUSDT: state("BTCUSDT") },
    localCandles: (_symbol, interval) => interval === "4h"
      ? momentumCandles(200, 4 * 60 * 60_000)
      : interval === "1h" ? momentumCandles(200, 60 * 60_000)
        : interval === "15m" ? momentumCandles(60, 15 * 60_000) : oneMinute,
    dependencies: {
      executionCoordinator: coordinator as never,
      market: {
        dataSource: "MAINNET",
        sourceGeneration: 0,
        isConnected: true,
        getMarkets: async () => [market("BTCUSDT")],
        getMarketSnapshot: async () => { throw new Error("not used"); },
        getCandles: vi.fn(async () => { throw new Error("K-line REST is forbidden"); }),
        getBaselineCandles: vi.fn(async () => { throw new Error("Baseline K-line REST is forbidden"); }),
      },
    },
  });
  return { h, open, observeMomentumFrame, receiveMomentumFrame };
}

async function seedMomentumVolatilityBaseline(engine: ReturnType<typeof createTradingEngine>) {
  const frame = momentumCandidateForTest().frame;
  await engine.receiveMomentumFrame({
    ...frame, sequence: 1, event_time: START - 30, received_time: START - 20, realized_volatility: 0.01,
  });
  await engine.receiveMomentumFrame({
    ...frame, sequence: 2, event_time: START - 20, received_time: START - 10, realized_volatility: 0.01,
  });
}

describe("Task 7 实时衰竭事件接入", () => {
  it("相关本地收盘立即转发给 ExecutionCoordinator", async () => {
    const onClosedCandle = vi.fn(async () => undefined);
    const h = harness({
      dependencies: {
        executionCoordinator: { onClosedCandle } as never,
      },
    });
    const update = {
      ...swingUpdate(true, START - 1000, "15m"),
      sourceGeneration: 0,
    };

    await h.candles.emit(update);

    expect(onClosedCandle).toHaveBeenCalledWith("BTCUSDT", "15m", START - 1000, 0);
  });
});

function swingUpdate(closed: boolean, closeTime = START - 1000, interval: CandleInterval = "5m"): CandleUpdate {
  return {
    symbol: "BTCUSDT",
    interval,
    closed,
    synthetic: false,
    candle: {
      time: (closeTime - 300_000) / 1000,
      closeTime,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 100,
    },
  };
}

async function analyzeClosedSwing(h: ReturnType<typeof harness>, symbol = "BTCUSDT", closeTime = START - 1000) {
  await h.engine.refreshMarkets();
  await h.candles.emit({ ...swingUpdate(true, closeTime), symbol });
}

describe("Task 6 本地实时K线策略切换", () => {
  it("只有5M收盘事件立即分析且同一closeTime和方向只开仓一次", async () => {
    const h = harness({ settings: { autoTrade: true } });
    await h.engine.refreshMarkets();

    await h.candles.emit(swingUpdate(false));
    await h.candles.emit(swingUpdate(true, START - 1000, "1m"));
    expect(h.analyses()).toBe(0);
    expect(h.opened).toHaveLength(0);

    await h.candles.emit(swingUpdate(true));
    expect(h.analyses()).toBe(1);
    expect(h.opened).toHaveLength(1);

    await h.candles.emit(swingUpdate(true));
    expect(h.analyses()).toBe(1);
    expect(h.opened).toHaveLength(1);
  });

  it("另一合约状态迁移不取消挂起的BTC收盘分析", async () => {
    const analysisStarted = deferred();
    const heldAnalysis = deferred<Opportunity>();
    const h = harness({
      symbols: ["BTCUSDT", "ETHUSDT"],
      settings: { autoTrade: true },
      stableSince: START - 180_000,
      dependencies: {
        analyzeMarket: async (item, _settings, context) => {
          if (item.symbol === "BTCUSDT") {
            analysisStarted.resolve();
            return heldAnalysis.promise;
          }
          return opportunity(item.symbol, context?.now ?? START, context?.stateVersion ?? 0);
        },
      },
    });
    const closing = analyzeClosedSwing(h, "BTCUSDT");
    await analysisStarted.promise;

    h.states.set("ETHUSDT", { ...state("ETHUSDT", "EXTREME"), stableSince: START - 180_000 });
    await h.engine.reevaluateRisk(["ETHUSDT"]);
    expect(h.states.get("ETHUSDT")?.version).toBe(2);
    heldAnalysis.resolve(opportunity("BTCUSDT", START, 0));
    await closing;

    expect(h.engine.opportunities.some((item) => item.symbol === "BTCUSDT" && item.status === "READY")).toBe(true);
    expect(h.opened.map((item) => item.symbol)).toEqual(["BTCUSDT"]);
  });

  it("手动扫描不取消挂起的BTC收盘分析", async () => {
    const analysisStarted = deferred();
    const heldAnalysis = deferred<Opportunity>();
    let btcAnalyses = 0;
    const h = harness({
      symbols: ["BTCUSDT", "ETHUSDT"],
      settings: { autoTrade: true },
      dependencies: {
        analyzeMarket: async (item, _settings, context) => {
          if (item.symbol === "BTCUSDT" && ++btcAnalyses === 1) {
            analysisStarted.resolve();
            return heldAnalysis.promise;
          }
          return opportunity(item.symbol, context?.now ?? START, context?.stateVersion ?? 0);
        },
      },
    });
    const closing = analyzeClosedSwing(h, "BTCUSDT");
    await analysisStarted.promise;

    await h.engine.scan(true);
    heldAnalysis.resolve(opportunity("BTCUSDT", START, 0));
    await closing;

    expect(h.engine.opportunities.some((item) => item.symbol === "BTCUSDT" && item.status === "READY")).toBe(true);
    expect(h.opened.map((item) => item.symbol)).toEqual(["BTCUSDT"]);
  });

  it("挂起分析期间真实数据源切换仍拒绝陈旧收盘信号", async () => {
    const analysisStarted = deferred();
    const heldAnalysis = deferred<Opportunity>();
    const h = harness({
      settings: { autoTrade: true },
      dependencies: {
        analyzeMarket: async () => {
          analysisStarted.resolve();
          return heldAnalysis.promise;
        },
      },
    });
    const closing = analyzeClosedSwing(h, "BTCUSDT");
    await analysisStarted.promise;

    h.setDataSource("TESTNET");
    heldAnalysis.resolve(opportunity("BTCUSDT", START, 0));
    await closing;

    expect(h.engine.opportunities.some((item) => item.symbol === "BTCUSDT")).toBe(false);
    expect(h.opened).toHaveLength(0);
  });

  it("挂起分析期间同合约状态失效仍拒绝陈旧收盘信号", async () => {
    const analysisStarted = deferred();
    const heldAnalysis = deferred<Opportunity>();
    const h = harness({
      settings: { autoTrade: true },
      stableSince: START - 180_000,
      dependencies: {
        analyzeMarket: async () => {
          analysisStarted.resolve();
          return heldAnalysis.promise;
        },
      },
    });
    const closing = analyzeClosedSwing(h, "BTCUSDT");
    await analysisStarted.promise;

    h.states.set("BTCUSDT", { ...state("BTCUSDT", "EXTREME"), stableSince: START - 180_000 });
    await h.engine.reevaluateRisk(["BTCUSDT"]);
    expect(h.states.get("BTCUSDT")?.version).toBe(2);
    heldAnalysis.resolve(opportunity("BTCUSDT", START, 0));
    await closing;

    expect(h.engine.opportunities.some((item) => item.symbol === "BTCUSDT")).toBe(false);
    expect(h.opened).toHaveLength(0);
  });

  it("常规tick不再按45秒生成SWING信号", async () => {
    const h = harness({ settings: { autoTrade: true } });

    await h.engine.tick();
    await h.advance(45_000);
    await h.engine.tick();

    expect(h.analyses()).toBe(0);
    expect(h.opened).toHaveLength(0);
  });

  it("手动扫描只读本地缓存且恢复中明确返回未就绪原因", async () => {
    const h = harness({ settings: { autoTrade: true } });
    h.candles.setHealth("RECOVERING");

    await expect(h.engine.scan(true)).rejects.toMatchObject({
      ready: false,
      state: "RECOVERING",
      reasons: [expect.stringContaining("BTCUSDT")],
    });
    expect(h.analyses()).toBe(0);
    expect(h.opened).toHaveLength(0);
  });

  it("手动扫描生成诊断但不绕过5M收盘事件开仓", async () => {
    const h = harness({ settings: { autoTrade: true } });

    const result = await h.engine.scan(true);

    expect(result).toHaveLength(1);
    expect(h.analyses()).toBe(1);
    expect(h.opened).toHaveLength(0);
  });
});

describe("三态引擎编排", () => {
  it("内部动量候选经 engine 健康和状态门后只通过 coordinator 开仓", async () => {
    const { h, open, observeMomentumFrame } = momentumEngineHarness(true);
    await seedMomentumVolatilityBaseline(h.engine);

    const result = await h.engine.receiveMomentumCandidate(momentumCandidateForTest());

    expect(result).toMatchObject({ ok: true, opportunity: { strategyType: "MOMENTUM", breakoutPrice: 100 } });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0]).toMatchObject({ signalId: expect.stringContaining("MOMENTUM") });
    expect(observeMomentumFrame).toHaveBeenCalledWith(momentumCandidateForTest().frame);
  });

  it("P80 使用先前 Rust 同口径 realized-volatility 帧而不是 1M 收益率", async () => {
    let riskCalls = 0;
    const { h, open } = momentumEngineHarness(true, () => {
      riskCalls += 1;
      return riskCalls === 1 ? normalRiskData : {
        ...normalRiskData,
        tickReturnBaseline: [0.99, 0.99],
      };
    });
    const base = momentumCandidateForTest();
    await h.engine.receiveMomentumFrame({
      ...base.frame, sequence: 1, event_time: START - 30, received_time: START - 20, realized_volatility: 0.01,
    });
    await h.engine.receiveMomentumFrame({
      ...base.frame, sequence: 2, event_time: START - 20, received_time: START - 10, realized_volatility: 0.02,
    });

    const result = await h.engine.receiveMomentumCandidate({
      ...base,
      candidate_id: "BTCUSDT:4:3:LONG",
      frame: { ...base.frame, sequence: 3, realized_volatility: 0.03 },
    });

    expect(result).toMatchObject({ ok: true });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("候选接受不等于下单，autoTrade=false 时不进入执行适配器", async () => {
    const { h, open } = momentumEngineHarness(false);
    await seedMomentumVolatilityBaseline(h.engine);

    const result = await h.engine.receiveMomentumCandidate(momentumCandidateForTest());

    expect(result).toMatchObject({ ok: true });
    expect(open).not.toHaveBeenCalled();
    expect(h.engine.opportunities).toHaveLength(1);
  });

  it("非候选 frame 通过独立 ingress 立即进入退出评估而不触发开仓", async () => {
    const { h, open, receiveMomentumFrame } = momentumEngineHarness(false);

    await h.engine.receiveMomentumFrame(momentumCandidateForTest().frame);

    expect(receiveMomentumFrame).toHaveBeenCalledWith(momentumCandidateForTest().frame);
    expect(open).not.toHaveBeenCalled();
    expect(h.analyses()).toBe(0);
  });

  it("引擎状态复用已估值账户快照而不重复请求", async () => {
    const getAccountSnapshot = vi.fn(async () => account);
    const h = harness({ dependencies: { getAccountSnapshot } });

    await expect(h.engine.engineState(account)).resolves.toBe("PAUSED");
    expect(getAccountSnapshot).not.toHaveBeenCalled();
  });

  it("自动开仓通过 ExecutionCoordinator 而不直接调用 paper", async () => {
    const open = vi.fn(async () => ({ ok: true as const, positionId: "position", reason: "模拟开仓成交" }));
    const openPaperPosition = vi.fn(async () => ({ ok: true as const, positionId: "direct", reason: "绕过 coordinator" }));
    const h = harness({
      settings: { autoTrade: true },
      dependencies: {
        executionCoordinator: { open, positions: vi.fn(async () => []) } as never,
        openPaperPosition,
      },
    });

    await analyzeClosedSwing(h);

    expect(open).toHaveBeenCalledTimes(1);
    expect(openPaperPosition).not.toHaveBeenCalled();
  });

  it("引擎持仓数量只读取 coordinator，包含 live positions", async () => {
    const open = vi.fn(async () => ({ ok: true as const, positionId: "position", reason: "不应开仓" }));
    const positions = vi.fn(async () => [position("BTCUSDT")]);
    const getOpenPositions = vi.fn(async () => []);
    const h = harness({
      settings: { autoTrade: true, maxPositions: 1 },
      dependencies: {
        executionCoordinator: { open, positions } as never,
        getOpenPositions,
      },
    });

    await h.engine.refreshMarkets();
    positions.mockClear();
    await h.candles.emit(swingUpdate(true));

    expect(positions).toHaveBeenCalledTimes(1);
    expect(getOpenPositions).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("NORMAL 风险 tick 不生成信号，只有新的5M收盘才分析和开仓", async () => {
    const h = harness({ settings: { autoTrade: true } });
    await h.engine.tick();
    expect(h.analyses()).toBe(0);
    expect(h.opened).toHaveLength(0);

    await h.candles.emit(swingUpdate(true));
    expect(h.analyses()).toBe(1);
    expect(h.opened).toHaveLength(1);

    await h.advance(10_000);
    await h.engine.tick();
    await h.advance(34_999);
    await h.engine.tick();
    await h.advance(1);
    await h.engine.tick();
    expect(h.analyses()).toBe(1);
    expect(h.opened).toHaveLength(1);

    await h.candles.emit(swingUpdate(true, START + 44_000));
    expect(h.analyses()).toBe(2);
    expect(h.opened).toHaveLength(2);
  });

  it("HIGH 每 10 秒只重估风险和管理持仓，不增加正式信号频率", async () => {
    const h = harness({
      settings: { autoTrade: true },
      states: { BTCUSDT: { ...state("BTCUSDT", "HIGH"), stableSince: START } },
    });
    await h.engine.tick();
    await h.candles.emit(swingUpdate(true));
    await h.advance(10_000);
    await h.engine.tick();
    await h.advance(10_000);
    await h.engine.tick();

    expect(h.managed()).toBe(3);
    expect(h.analyses()).toBe(1);
    expect(h.opened).toHaveLength(1);

    await h.advance(25_000);
    await h.engine.tick();
    expect(h.analyses()).toBe(1);
    expect(h.opened).toHaveLength(1);
  });

  it("EXTREME 保留衰竭诊断但立即阻断新开仓", async () => {
    const h = harness({
      settings: { autoTrade: true },
      states: { BTCUSDT: state("BTCUSDT", "EXTREME") },
    });
    await h.engine.tick();
    await h.candles.emit(swingUpdate(true));
    expect(h.opened).toHaveLength(0);
    expect(h.analyses()).toBe(1);
    expect(h.engine.opportunities).toHaveLength(1);
    expect(h.engine.opportunities[0]).toMatchObject({ status: "BLOCKED" });
  });

  it("断流转为 EXTREME 只保留阻断诊断并保证零新开仓", async () => {
    const quality = { ...validQuality, valid: false, reasons: ["WebSocket断开"] };
    const h = harness({
      settings: { autoTrade: true },
      quality,
      sourceHealthy: false,
      states: { BTCUSDT: state("BTCUSDT") },
    });
    await h.engine.scan(true);
    expect(h.opened).toHaveLength(0);
    expect(h.states.get("BTCUSDT")?.mode).toBe("EXTREME");
    expect(h.engine.opportunities).toHaveLength(1);
    expect(h.engine.opportunities[0]?.status).toBe("BLOCKED");
  });

  it("恢复只清理积压机会，随后必须由新5M收盘生成新信号才可开仓", async () => {
    const h = harness({
      settings: { autoTrade: true },
      states: { BTCUSDT: { ...state("BTCUSDT", "EXTREME"), stableSince: START - 180_000 } },
      stableSince: START - 180_000,
    });
    await h.engine.refreshMarkets();
    h.engine.opportunities = [opportunity("BTCUSDT", START - 60_000, 0)];

    await h.engine.reevaluateRisk();
    expect(h.states.get("BTCUSDT")?.mode).toBe("NORMAL");
    expect(h.engine.opportunities).toHaveLength(0);
    expect(h.opened).toHaveLength(0);

    await analyzeClosedSwing(h);
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0].signalCloseTime).toBe(START - 1000);
    expect(h.opened[0].stateVersion).toBe(2);
  });

  it("单币分析失败不会中断其他合约，并记录隔离错误", async () => {
    const failing = harness({
      symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
      dependencies: {
        analyzeMarket: async (item, _settings, context) => {
          if (item.symbol === "ETHUSDT") throw new Error("单币数据损坏");
          return opportunity(item.symbol, context?.now ?? START, context?.stateVersion ?? 0);
        },
      },
    });
    const result = await failing.engine.scan(true);
    expect(result.map((item) => item.symbol)).toEqual(["BTCUSDT", "SOLUSDT"]);
    expect(failing.events.some((event) => event.category === "单币扫描失败" && event.symbol === "ETHUSDT")).toBe(true);
  });

  it.each([100, 150])("%i 个合约的全池扫描保持最多 3 个并发且有界完成", async (count) => {
    const symbols = Array.from({ length: count }, (_, index) => `COIN${index}USDT`);
    let active = 0;
    let maximum = 0;
    let completed = 0;
    const h = harness({
      symbols,
      settings: { universeSize: count },
      dependencies: {
        analyzeMarket: async (item, _settings, context) => {
          active += 1;
          maximum = Math.max(maximum, active);
          await settle();
          active -= 1;
          completed += 1;
          return opportunity(item.symbol, context?.now ?? START, context?.stateVersion ?? 0);
        },
      },
    });
    const result = await h.engine.scan(true);
    expect(completed).toBe(count);
    expect(result).toHaveLength(count);
    expect(maximum).toBeLessThanOrEqual(3);
  });

  it("状态迁移持久化版本和审计，收盘开仓只通过统一执行入口", async () => {
    const highRisk: EngineRiskData = {
      ...normalRiskData,
      currentAtr: 90,
      atrBaseline: Array.from({ length: 2016 }, (_, index) => index < 1815 ? 90 : 100),
    };
    const h = harness({
      settings: { autoTrade: true },
      states: { BTCUSDT: { ...state("BTCUSDT"), confirmationCount: 1 } },
      riskData: highRisk,
    });
    await h.engine.scan(true);
    expect(h.states.get("BTCUSDT")?.mode).toBe("HIGH");
    expect(h.states.get("BTCUSDT")?.version).toBe(1);
    expect(h.savedStates.length).toBeGreaterThan(0);
    expect(h.events.some((event) => event.category === "三态迁移" && event.message.includes("NORMAL→HIGH"))).toBe(true);
    expect(h.opened).toHaveLength(0);

    await analyzeClosedSwing(h);
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0].stateVersion).toBe(1);
  });

  it("相同合约池重复刷新不会重复启动监测器", async () => {
    const h = harness();
    await h.engine.refreshMarkets();
    await h.engine.refreshMarkets();
    await h.engine.refreshMarkets();
    expect(h.monitorStarts()).toBe(1);
  });

  it("引擎检查后断流时，Task 4 动态健康准入仍拒绝开仓", async () => {
    let admission: boolean | undefined;
    const h = harness({
      settings: { autoTrade: true },
      dependencies: {
        openPaperPosition: async (_item, executionHealthy) => {
          h.setSourceHealthy(false);
          admission = executionHealthy();
          return { ok: false, reason: admission ? "错误放行" : "行情监测断开，禁止开仓" };
        },
      },
    });
    await analyzeClosedSwing(h);
    expect(admission).toBe(false);
    expect(h.opened).toHaveLength(0);
    expect(h.events.some((event) => event.category === "风险拒绝" && event.message.includes("行情监测断开"))).toBe(true);
  });

  it("失败事件等待期间发生恢复时，旧扫描不能发布另一币的积压信号", async () => {
    const analysisStarted = deferred();
    const heldAnalysis = deferred<Opportunity>();
    const failureEventStarted = deferred();
    const releaseFailureEvent = deferred();
    const h = harness({
      symbols: ["BTCUSDT", "ETHUSDT"],
      stableSince: START - 180_000,
      states: {
        BTCUSDT: state("BTCUSDT"),
        ETHUSDT: state("ETHUSDT"),
      },
      dependencies: {
        analyzeMarket: async (item, _settings, context) => {
          if (item.symbol === "ETHUSDT") {
            analysisStarted.resolve();
            return heldAnalysis.promise;
          }
          return opportunity(item.symbol, context?.now ?? START, context?.stateVersion ?? 0);
        },
        addEvent: async (level, category, message, symbol) => {
          h.events.push({ level, category, message, symbol });
          if (category === "单币扫描失败") {
            failureEventStarted.resolve();
            await releaseFailureEvent.promise;
          }
        },
      },
    });
    const scanning = h.engine.scan(true);
    await analysisStarted.promise;
    heldAnalysis.reject(new Error("ETH 数据失败"));
    await failureEventStarted.promise;

    for (const symbol of ["BTCUSDT", "ETHUSDT"]) {
      h.states.set(symbol, { ...state(symbol, "EXTREME"), stableSince: START - 180_000 });
    }
    await h.engine.reevaluateRisk();
    releaseFailureEvent.resolve();
    await scanning;

    expect(h.states.get("BTCUSDT")?.mode).toBe("NORMAL");
    expect(h.states.get("BTCUSDT")?.version).toBe(2);
    expect(h.engine.opportunities).toHaveLength(0);
  });

  it("挂起的旧分析跨越恢复后完成时也不能发布", async () => {
    const analysisStarted = deferred();
    const heldAnalysis = deferred();
    const h = harness({
      stableSince: START - 180_000,
      states: { BTCUSDT: state("BTCUSDT") },
      dependencies: {
        analyzeMarket: async (item, _settings, context) => {
          analysisStarted.resolve();
          await heldAnalysis.promise;
          return opportunity(item.symbol, context?.now ?? START, context?.stateVersion ?? 0);
        },
      },
    });
    const scanning = h.engine.scan(true);
    await analysisStarted.promise;
    h.states.set("BTCUSDT", { ...state("BTCUSDT", "EXTREME"), stableSince: START - 180_000 });
    await h.engine.reevaluateRisk();
    heldAnalysis.resolve();
    await scanning;

    expect(h.states.get("BTCUSDT")?.mode).toBe("NORMAL");
    expect(h.states.get("BTCUSDT")?.version).toBe(2);
    expect(h.engine.opportunities).toHaveLength(0);
  });

  it("单币执行抛错会审计且继续后续合约", async () => {
    const h = harness({
      symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
      settings: { autoTrade: true },
      dependencies: {
        openPaperPosition: async (item) => {
          if (item.symbol === "ETHUSDT") throw new Error("执行连接中断");
          h.opened.push(item);
          return { ok: true, positionId: item.id, reason: "模拟开仓成交" };
        },
      },
    });
    for (const symbol of ["BTCUSDT", "ETHUSDT", "SOLUSDT"]) {
      await analyzeClosedSwing(h, symbol);
    }
    expect(h.opened.map((item) => item.symbol)).toEqual(["BTCUSDT", "SOLUSDT"]);
    expect(h.events.some((event) => event.category === "单币执行失败" && event.symbol === "ETHUSDT")).toBe(true);
  });

  it("单币风险状态持久化失败会失败关闭且不影响其他合约", async () => {
    const h = harness({
      symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT"],
      dependencies: {
        saveVolatilityState: async (next) => {
          if (next.symbol === "ETHUSDT") throw new Error("状态写入失败");
          h.states.set(next.symbol, next);
          h.savedStates.push(next);
        },
      },
    });
    const result = await h.engine.scan(true);
    expect(result.map((item) => item.symbol)).toEqual(["BTCUSDT", "SOLUSDT"]);
    expect(h.events.some((event) => event.category === "单币风控失败" && event.symbol === "ETHUSDT")).toBe(true);
  });

  it("启动行情不可用时持久化零指标和零时间且保持 EXTREME", async () => {
    const h = harness({ quality: { valid: false, reasons: ["等待行情"], bookAgeMs: null, markAgeMs: null, candleAgeMs: null } });
    h.monitor.getSymbolMetrics = () => undefined;

    await h.engine.refreshMarkets();
    await h.engine.reevaluateRisk();

    expect(h.savedStates).toEqual([expect.objectContaining({
      symbol: "BTCUSDT",
      mode: "EXTREME",
      metrics: { atrQuantile: 0, tickSigma: 0, spreadRatio: 0 },
      lastDataAt: 0,
    })]);
    expect(h.events.filter((event) => event.level === "ERROR")).toEqual([]);
  });

  it("相同风控错误不重复写入审计，变化及恢复后的错误仍保留", async () => {
    let failure = "启动数据不可用";
    let shouldFail = true;
    const h = harness({
      dependencies: {
        saveVolatilityState: async () => {
          if (shouldFail) throw new Error(failure);
        },
      },
    });

    await h.engine.refreshMarkets();
    await h.engine.reevaluateRisk();
    await h.engine.reevaluateRisk();
    expect(h.events.filter((event) => event.category === "单币风控失败").map((event) => event.message)).toEqual([
      "启动数据不可用",
    ]);

    failure = "数据库连接失败";
    await h.engine.reevaluateRisk();
    expect(h.events.filter((event) => event.category === "单币风控失败").map((event) => event.message)).toEqual([
      "启动数据不可用",
      "数据库连接失败",
    ]);

    shouldFail = false;
    await h.engine.reevaluateRisk();
    shouldFail = true;
    await h.engine.reevaluateRisk();
    expect(h.events.filter((event) => event.category === "单币风控失败").map((event) => event.message)).toEqual([
      "启动数据不可用",
      "数据库连接失败",
      "数据库连接失败",
    ]);
  });

  it("150 合约 Dashboard 使用一次只读观测快照，不按 symbol 重算聚合或刷新监测状态", () => {
    const symbols = Array.from({ length: 150 }, (_, index) => `S${index}USDT`);
    const metrics = {
      running: true,
      source: "MAINNET" as const,
      sourceHealthy: true,
      connections: 10,
      openConnections: 10,
      reconnects: 0,
      messages: 150,
      malformedMessages: 0,
      missedMessages: 0,
      rateLimits: 0,
      degradedSymbols: 0,
      lastMessageAt: START,
      averageLatencyMs: 1,
      maxLatencyMs: 1,
    };
    const getMetrics = vi.fn(() => metrics);
    const getSymbolMetrics = vi.fn(() => undefined);
    const getObservabilitySnapshot = vi.fn(() => ({
      metrics,
      symbols: Object.fromEntries(symbols.map((symbol) => [symbol, {
        symbol,
        connected: true,
        degraded: false,
        quality: validQuality,
        stableSince: START,
        snapshot: null,
        oneMinute: null,
        reconnects: 0,
        messages: 1,
        missedMessages: 0,
        lastMessageAt: START,
        averageLatencyMs: 1,
        maxLatencyMs: 1,
      }])),
    }));
    const engine = createTradingEngine({
      monitor: {
        start: vi.fn(),
        stop: vi.fn(),
        getMetrics,
        getSymbolMetrics,
        getObservabilitySnapshot,
      },
    });
    engine.markets = symbols.map(market);

    const result = engine.getDashboardObservability();

    expect(getObservabilitySnapshot).toHaveBeenCalledTimes(1);
    expect(getMetrics).not.toHaveBeenCalled();
    expect(getSymbolMetrics).not.toHaveBeenCalled();
    expect(Object.keys(result.quality)).toHaveLength(150);
    expect(result.monitor).toBe(metrics);
  });

  it("重复未收盘 1M 事件替换当前收益而不追加独立基线", async () => {
    const closed = [100, 101].map((close, index): Candle => {
      const time = START - (2 - index) * 60_000;
      return { time: time / 1000, closeTime: time + 59_999, open: close, high: close, low: close, close, volume: 1 };
    });
    let latest = {
      candle: { ...closed[1], close: 102 },
      eventTime: START + 1,
      closed: false,
      usage: "RISK_ONLY" as const,
      formalSignalEligible: false as const,
    };
    const h = harness({
      oneMinute: () => latest,
      localCandles: (_symbol, interval) => interval === "1m" ? closed : [],
    });

    const initial = await h.engine["loadRiskData"]("BTCUSDT", h.settings);
    const repeated = await h.engine["loadRiskData"]("BTCUSDT", h.settings);

    expect(initial.tickReturnBaseline).toHaveLength(0);
    expect(repeated.currentTickReturn).toBeCloseTo(102 / 100 - 1, 10);
    expect(repeated.tickReturnBaseline).toHaveLength(0);

    latest = {
      ...latest,
      candle: { ...closed[1], time: closed[1].time + 60, closeTime: closed[1].closeTime + 60_000, close: 103 },
      eventTime: START + 2,
      closed: true,
    };
    const nextPeriod = await h.engine["loadRiskData"]("BTCUSDT", h.settings);
    expect(nextPeriod.currentTickReturn).toBeCloseTo(103 / 102 - 1, 10);
    expect(nextPeriod.tickReturnBaseline).toEqual([102 / 100 - 1]);
  });

  it("数据源切换使持久化旧状态与机会失效并强制保护性重估", async () => {
    const h = harness();
    await h.engine.refreshMarkets();
    h.states.set("BTCUSDT", state("BTCUSDT", "EXTREME"));
    h.engine.opportunities = [opportunity("BTCUSDT", START, 0)];

    h.setDataSource("TESTNET");
    await h.engine.refreshMarkets();

    expect(h.states.get("BTCUSDT")?.mode).toBe("NORMAL");
    expect(h.engine.opportunities).toHaveLength(0);
  });

  it("数据源切换重新加载 ATR 而不复用另一源派生缓存", async () => {
    const series = (range: number): Candle[] => Array.from({ length: 20 }, (_, index) => {
      const time = START - (20 - index) * 300_000;
      return { time: time / 1000, closeTime: time + 299_999, open: 100, high: 100 + range, low: 100, close: 100, volume: 1 };
    });
    const h = harness({ baselineCandles: (source) => series(source === "MAINNET" ? 1 : 3) });

    const main = await h.engine["loadRiskData"]("BTCUSDT", h.settings);
    h.setDataSource("TESTNET");
    await h.engine.refreshMarkets();
    const test = await h.engine["loadRiskData"]("BTCUSDT", h.settings);

    expect(main.currentAtr).toBeCloseTo(1, 10);
    expect(test.currentAtr).toBeCloseTo(3, 10);
  });

  it("执行准入回调在锁内使用最新 EXTREME 状态而不只检查行情质量", async () => {
    let admission: boolean | undefined;
    const h = harness({
      settings: { autoTrade: true },
      dependencies: {
        openPaperPosition: async (_item, executionHealthy) => {
          h.states.set("BTCUSDT", state("BTCUSDT", "EXTREME"));
          await h.engine.reevaluateRisk();
          admission = executionHealthy();
          return { ok: false, reason: admission ? "错误放行" : "EXTREME禁止新增风险" };
        },
      },
    });

    await analyzeClosedSwing(h);

    expect(admission).toBe(false);
  });

  it("执行准入回调拒绝收盘分析后发生的数据源代际切换", async () => {
    let admission: boolean | undefined;
    const h = harness({
      settings: { autoTrade: true },
      dependencies: {
        openPaperPosition: async (_item, executionHealthy) => {
          h.setDataSource("TESTNET");
          admission = executionHealthy();
          return { ok: false, reason: admission ? "错误放行" : "数据源已切换" };
        },
      },
    });

    await analyzeClosedSwing(h);

    expect(admission).toBe(false);
  });

  it("Task 5 扫描池与 OPEN 持仓保持订阅并集，退出事务结束后才移除", async () => {
    const openPosition = position("ETHUSDT");
    let positions = [openPosition];
    const h = harness({ dependencies: { getOpenPositions: async () => positions } });

    await h.engine.refreshMarkets();
    expect(h.monitoredSymbols.at(-1)).toEqual(["BTCUSDT", "ETHUSDT"]);

    positions = [{ ...openPosition, exitPending: true }];
    await h.engine.refreshMarkets();
    expect(h.monitoredSymbols).toHaveLength(1);
    expect(h.monitoredSymbols[0]).toContain("ETHUSDT");

    positions = [];
    await h.engine.refreshMarkets();
    expect(h.monitoredSymbols.at(-1)).toEqual(["BTCUSDT"]);
  });

  it("Task 5 TESTNET 拒绝 Rust MOMENTUM frame 和 candidate 且不进入协调器", async () => {
    const observeMomentumFrame = vi.fn(async () => undefined);
    const receiveMomentumFrame = vi.fn(async () => undefined);
    const coordinator = {
      open: vi.fn(),
      observeMomentumFrame,
      receiveMomentumFrame,
      positions: vi.fn(async () => []),
    };
    const h = harness({
      settings: { momentumEnabled: true, strategyMode: "MOMENTUM" },
      dependencies: { executionCoordinator: coordinator as never },
    });
    h.setDataSource("TESTNET");

    const candidate = await h.engine.receiveMomentumCandidate(momentumCandidateForTest());
    const frame = await h.engine.receiveMomentumFrame(momentumCandidateForTest().frame);

    expect(candidate).toEqual({ ok: false, reason: "Rust MOMENTUM 仅支持 MAINNET" });
    expect(frame).toEqual({ ok: false, reason: "Rust MOMENTUM 仅支持 MAINNET" });
    expect(observeMomentumFrame).not.toHaveBeenCalled();
    expect(receiveMomentumFrame).not.toHaveBeenCalled();
    expect(h.analyses()).toBe(0);
  });

  it("重复 startAutomation 调用只保留一个 interval 和一套自动化", async () => {
    const scope = globalThis as typeof globalThis & { __waveSentryAutomation?: Promise<void> };
    const previous = scope.__waveSentryAutomation;
    vi.useFakeTimers();
    const tick = vi.spyOn(productionEngine, "tick").mockResolvedValue();
    delete scope.__waveSentryAutomation;
    try {
      const first = startAutomation();
      const second = startAutomation();
      expect(second).toBe(first);
      await first;
      expect(vi.getTimerCount()).toBe(1);
      expect(tick).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2000);
      expect(tick).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.clearAllTimers();
      vi.restoreAllMocks();
      vi.useRealTimers();
      if (previous) scope.__waveSentryAutomation = previous;
      else delete scope.__waveSentryAutomation;
    }
  });

  it("manual scans use the existing market snapshot without universe REST", async () => {
    const getMarkets = vi.fn(async () => [market("BTCUSDT")]);
    const h = harness({ dependencies: { getOpenPositions: vi.fn(async () => []) } });
    Object.assign(h.engine, { markets: [market("BTCUSDT")] });
    const localEngine = createTradingEngine({
      now: () => START,
      market: {
        dataSource: "MAINNET", sourceGeneration: 0, isConnected: true,
        getMarkets,
        getMarketSnapshot: vi.fn(), getCandles: vi.fn(), getBaselineCandles: vi.fn(),
      },
      candles: h.candles as never,
      monitor: h.monitor,
      getSettings: async () => h.settings,
      getOpenPositions: async () => [],
      getAccountSnapshot: async () => account,
      saveEquitySnapshot: async () => undefined,
      manageOpenPositions: async () => undefined,
      getVolatilityState: async () => null,
      saveVolatilityState: async () => undefined,
      addEvent: async () => undefined,
      riskData: async () => normalRiskData,
      analyzeMarket: async (item, _settings, context) => opportunity(item.symbol, context?.now ?? START, 0),
      openPaperPosition: async () => ({ ok: false, reason: "diagnostic only" }),
      concurrency: 1,
    });
    localEngine.markets = [market("BTCUSDT")];

    await localEngine.scan(true);

    expect(getMarkets).not.toHaveBeenCalled();
  });

  it("refreshes the eligible universe only on the low-frequency budgeted schedule", async () => {
    const getMarkets = vi.fn(async () => [market("BTCUSDT")]);
    const h = harness();
    const scheduled = createTradingEngine({
      now: h.engine["deps"].now,
      market: {
        dataSource: "MAINNET", sourceGeneration: 0, isConnected: true,
        getMarkets,
        getMarketSnapshot: vi.fn(), getCandles: vi.fn(), getBaselineCandles: vi.fn(),
      },
      candles: h.candles as never,
      monitor: h.monitor,
      getSettings: async () => h.settings,
      getOpenPositions: async () => [],
      getAccountSnapshot: async () => account,
      saveEquitySnapshot: async () => undefined,
      manageOpenPositions: async () => undefined,
      getVolatilityState: async () => null,
      saveVolatilityState: async () => undefined,
      addEvent: async () => undefined,
      riskData: async () => normalRiskData,
      analyzeMarket: async () => { throw new Error("not used"); },
      openPaperPosition: async () => ({ ok: false, reason: "not used" }),
      concurrency: 1,
    });

    await scheduled.tick();
    expect(getMarkets).toHaveBeenCalledTimes(1);
    h.advance(299_999);
    await scheduled.tick();
    expect(getMarkets).toHaveBeenCalledTimes(1);
    h.advance(1);
    await scheduled.tick();
    expect(getMarkets).toHaveBeenCalledTimes(2);
  });

  it("sorts the scan/open-position union so reordering does not restart monitoring", async () => {
    let positions = [position("ETHUSDT")];
    const h = harness({
      symbols: ["SOLUSDT", "BTCUSDT"],
      dependencies: { getOpenPositions: async () => positions },
    });

    await h.engine.refreshMarkets();
    expect(h.monitoredSymbols[0]).toEqual(["BTCUSDT", "ETHUSDT", "SOLUSDT"]);
    positions = [position("ETHUSDT"), position("BTCUSDT")];
    await h.engine.refreshMarkets();
    expect(h.monitorStarts()).toBe(1);
    positions = [];
    await h.engine.refreshMarkets();
    expect(h.monitoredSymbols.at(-1)).toEqual(["BTCUSDT", "SOLUSDT"]);
  });

  it("logs and reports every sanitized position-management aggregate cause", async () => {
    const { log } = await import("../lib/logger");
    const errorLog = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const cause = new BinanceSignedError(
      "Binance GET /fapi/v2/account request failed with status 400 (code -1021) api-key signature=secret body=private",
      { status: 400, code: -1021 },
    );
    const h = harness({
      dependencies: {
        manageOpenPositions: async () => {
          throw new AggregateError([cause], "one stage failed with api-key");
        },
      },
    });

    try {
      await h.engine.tick();

      const logs = JSON.stringify(errorLog.mock.calls);
      const events = JSON.stringify(h.events);
      expect(logs).toContain("stage=POSITION_MANAGEMENT");
      expect(logs).toContain("/fapi/v2/account");
      expect(logs).toContain("400");
      expect(logs).toContain("-1021");
      expect(events).toContain("stage=POSITION_MANAGEMENT");
      expect(events).toContain("/fapi/v2/account");
      for (const secret of ["api-key", "secret", "private", "signature="]) {
        expect(logs).not.toContain(secret);
        expect(events).not.toContain(secret);
      }
    } finally {
      errorLog.mockRestore();
    }
  });

  it("backs off failed universe refreshes and throttles repeated tick error logs", async () => {
    const { log } = await import("../lib/logger");
    const errorLog = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const getMarkets = vi.fn(async () => { throw new Error("universe REST unavailable"); });
    const h = harness({
      dependencies: {
        market: {
          dataSource: "MAINNET",
          sourceGeneration: 0,
          isConnected: true,
          getMarkets,
          getMarketSnapshot: vi.fn(),
          getCandles: vi.fn(),
          getBaselineCandles: vi.fn(),
        },
      },
    });
    h.engine.markets = [];

    try {
      await h.engine.tick();
      h.advance(1000);
      await h.engine.tick();
      expect(getMarkets).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalledTimes(1);

      h.advance(4000);
      await h.engine.tick();
      expect(getMarkets).toHaveBeenCalledTimes(2);
      expect(errorLog).toHaveBeenCalledTimes(2);
      expect(errorLog).toHaveBeenLastCalledWith("engine tick failed", { error: "universe REST unavailable" });
    } finally {
      errorLog.mockRestore();
    }
  });
});
