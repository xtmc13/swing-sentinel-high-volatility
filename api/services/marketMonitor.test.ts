import { afterEach, describe, expect, it, vi } from "vitest";
import type { AggregateTradeInput, Candle, CandleInterval, DataSource } from "@contracts/trading";
import { BinanceFuturesClient } from "./binance";
import { BinanceRequestBudget, InMemoryBinanceCooldownStore } from "./binanceRequestBudget";
import { MarketMonitor, type WebSocketLike } from "./marketMonitor";

const NOW = 1_800_000_000_000;

type Listener = (event: unknown) => void;

class FakeWebSocket implements WebSocketLike {
  readonly listeners = new Map<string, Listener[]>();
  readyState = 0;

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  message(payload: unknown) {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  disconnect() {
    this.readyState = 3;
    this.emit("close", { code: 1006, reason: "test disconnect" });
  }

  close() {
    this.readyState = 3;
    this.emit("close", { code: 1000, reason: "stop" });
  }
}

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => typeof body === "string" ? body : JSON.stringify(body),
    json: async () => body,
  } as Response;
}

function restBook(symbol: string, time = NOW) {
  return { symbol, bidPrice: "99", bidQty: "2", askPrice: "101", askQty: "3", time };
}

function restPremium(symbol: string, time = NOW) {
  return {
    symbol,
    markPrice: "100",
    indexPrice: "100.1",
    estimatedSettlePrice: "100.1",
    lastFundingRate: "0.0001",
    interestRate: "0.0001",
    nextFundingTime: NOW + 3_600_000,
    time,
  };
}

function bookEvent(
  symbol: string,
  updateId = 1,
  eventTime = NOW,
  prices: { bid?: string; ask?: string } = {},
) {
  return {
    stream: `${symbol.toLowerCase()}@bookTicker`,
    data: {
      e: "bookTicker",
      E: eventTime,
      s: symbol,
      u: updateId,
      b: prices.bid ?? "99",
      B: "2",
      a: prices.ask ?? "101",
      A: "3",
      T: eventTime,
    },
  };
}

function markEvent(symbol: string, eventTime = NOW) {
  return {
    stream: `${symbol.toLowerCase()}@markPrice@1s`,
    data: {
      e: "markPriceUpdate", E: eventTime, s: symbol, p: "100", i: "100.1", P: "100.1",
      r: "0.0001", T: NOW + 3_600_000,
    },
  };
}

function tradeEvent(
  symbol: string,
  aggregateTradeId = 100,
  tradeTime = NOW,
  eventTime = NOW,
  price = "100.25",
  quantity = "2.5",
) {
  return {
    stream: `${symbol.toLowerCase()}@aggTrade`,
    data: {
      e: "aggTrade",
      E: eventTime,
      s: symbol,
      a: aggregateTradeId,
      p: price,
      q: quantity,
      f: aggregateTradeId * 2,
      l: aggregateTradeId * 2 + 1,
      T: tradeTime,
      m: false,
      M: true,
    },
  };
}

class FakeCandleService {
  readonly starts: { symbols: string[]; sourceGeneration: number }[] = [];
  readonly trades: AggregateTradeInput[] = [];
  readonly reconnects: string[] = [];
  stopCalls = 0;
  private readonly startResolvers: (() => void)[] = [];
  private readonly reconnectResolvers: (() => void)[] = [];
  private readonly runtimes = new Map<string, {
    sourceGeneration: number;
    state: "BOOTSTRAPPING" | "LIVE_STREAMING" | "RECOVERING" | "STOPPED";
    lastTrade: AggregateTradeInput | null;
    recoveryCount: number;
  }>();

  constructor(
    private readonly source: DataSource = "MAINNET",
    private readonly manualLifecycle = false,
  ) {}

  async start(symbols: string[], sourceGeneration: number) {
    this.starts.push({ symbols: [...symbols], sourceGeneration });
    for (const symbol of symbols) {
      this.runtimes.set(symbol, { sourceGeneration, state: "BOOTSTRAPPING", lastTrade: null, recoveryCount: 0 });
    }
    if (this.manualLifecycle) await new Promise<void>((resolve) => this.startResolvers.push(resolve));
    for (const symbol of symbols) {
      const runtime = this.runtimes.get(symbol);
      if (runtime?.state === "BOOTSTRAPPING") runtime.state = "LIVE_STREAMING";
    }
  }

  completeNextStart() {
    this.startResolvers.shift()?.();
  }

  async stop() {
    this.stopCalls += 1;
    for (const runtime of this.runtimes.values()) runtime.state = "STOPPED";
  }

  async ingest(trade: AggregateTradeInput) {
    this.trades.push({ ...trade });
    const runtime = this.runtimes.get(trade.symbol);
    if (runtime) runtime.lastTrade = { ...trade };
  }

  async handleReconnect(symbol: string) {
    this.reconnects.push(symbol);
    const runtime = this.runtimes.get(symbol);
    if (runtime) {
      runtime.state = "RECOVERING";
      runtime.recoveryCount += 1;
    }
    if (this.manualLifecycle) await new Promise<void>((resolve) => this.reconnectResolvers.push(resolve));
    if (this.manualLifecycle && runtime?.state === "RECOVERING") runtime.state = "LIVE_STREAMING";
  }

  completeNextReconnect() {
    this.reconnectResolvers.shift()?.();
  }

  getHealth(symbol: string) {
    const runtime = this.runtimes.get(symbol);
    return {
      symbol,
      source: this.source,
      sourceGeneration: runtime?.sourceGeneration ?? 0,
      state: runtime?.state ?? "STOPPED",
      errorReason: null,
      consumerError: null,
      lastAggregateTradeId: runtime?.lastTrade?.aggregateTradeId ?? null,
      lastTradeTime: runtime?.lastTrade?.tradeTime ?? null,
      lastClosedTime: null,
      lastReconciledTime: null,
      recoveryCount: runtime?.recoveryCount ?? 0,
      bufferedTrades: 0,
    };
  }

  getFormingCandle(symbol: string, interval: CandleInterval): Candle | null {
    const runtime = this.runtimes.get(symbol);
    if (!runtime?.lastTrade || runtime.state !== "LIVE_STREAMING") return null;
    const openTimeMs = Math.floor(runtime.lastTrade.tradeTime / 60_000) * 60_000;
    void interval;
    return {
      time: openTimeMs / 1000,
      closeTime: openTimeMs + 59_999,
      open: runtime.lastTrade.price,
      high: runtime.lastTrade.price,
      low: runtime.lastTrade.price,
      close: runtime.lastTrade.price,
      volume: runtime.lastTrade.quantity,
    };
  }
}

const monitors: MarketMonitor[] = [];
let now = NOW;

function setup(options: {
  symbols?: string[];
  fetch?: typeof fetch;
  maxStreamsPerConnection?: number;
  candleService?: FakeCandleService;
  onRiskPrice?: (symbol: string, price: number, eventTime: number, sourceGeneration: number) => void;
} = {}) {
  const sockets: FakeWebSocket[] = [];
  const candles = options.candleService ?? new FakeCandleService();
  const fetchFake = options.fetch ?? (async () => { throw new Error("unexpected REST"); }) as typeof fetch;
  const client = new BinanceFuturesClient({
    source: "MAINNET",
    fetch: fetchFake,
    now: () => now,
    budget: new BinanceRequestBudget({ store: new InMemoryBinanceCooldownStore(), now: () => now }),
  });
  const monitor = new MarketMonitor({
    client,
    candleService: candles,
    now: () => now,
    webSocketFactory: (url) => {
      const socket = new FakeWebSocket(url);
      sockets.push(socket);
      return socket;
    },
    maxStreamsPerConnection: options.maxStreamsPerConnection ?? 3,
    reconnectDelayMs: 1000,
    restPollIntervalMs: 0,
    onRiskPrice: options.onRiskPrice,
  });
  monitors.push(monitor);
  monitor.start(options.symbols ?? ["BTCUSDT"]);
  return { monitor, sockets, client, candles };
}

function freshRestFetch(input: string | URL | Request): Promise<Response> {
  const url = new URL(String(input));
  const symbol = url.searchParams.get("symbol") ?? "BTCUSDT";
  if (url.pathname === "/fapi/v1/ticker/bookTicker") return Promise.resolve(response(restBook(symbol, now)));
  if (url.pathname === "/fapi/v1/premiumIndex") return Promise.resolve(response(restPremium(symbol, now)));
  if (url.pathname === "/fapi/v1/klines") {
    return Promise.resolve(response([[now - 60_000, "99", "101", "98", "100", "123", now - 1]]));
  }
  return Promise.reject(new Error(`unexpected ${url}`));
}

function openAndFeed(sockets: FakeWebSocket[], symbols: string[], oneMinuteTime = NOW) {
  sockets.forEach((socket) => socket.open());
  for (const symbol of symbols) {
    const lower = symbol.toLowerCase();
    sockets.find((socket) => socket.url.includes(`${lower}@bookTicker`))?.message(bookEvent(symbol, 1, now));
    sockets.find((socket) => socket.url.includes(`${lower}@markPrice@1s`))?.message(markEvent(symbol, now));
    sockets.find((socket) => socket.url.includes(`${lower}@aggTrade`))?.message(tradeEvent(symbol, 100, oneMinuteTime, now));
  }
}

afterEach(() => {
  for (const monitor of monitors.splice(0)) monitor.stop();
  vi.useRealTimers();
  now = NOW;
});

describe("WebSocket 快速风险监测", () => {
  it("Task 5 将 aggTrade 和标记价路由到 market、盘口保留 public 并按流数分连接", () => {
    const { sockets } = setup({ symbols: ["BTCUSDT", "ETHUSDT"], maxStreamsPerConnection: 3 });

    expect(sockets).toHaveLength(4);
    expect(sockets.map((socket) => socket.url)).toEqual([
      "wss://fstream.binance.com/market/stream?streams=btcusdt@aggTrade/btcusdt@markPrice@1s",
      "wss://fstream.binance.com/public/stream?streams=btcusdt@bookTicker",
      "wss://fstream.binance.com/market/stream?streams=ethusdt@aggTrade/ethusdt@markPrice@1s",
      "wss://fstream.binance.com/public/stream?streams=ethusdt@bookTicker",
    ]);
  });

  it("Task 7 将成交、标记价和盘口中间价转发为同代际风险事件", async () => {
    const events: [string, number, number, number][] = [];
    const { sockets } = setup({
      onRiskPrice: (...event) => { events.push(event); },
    });
    sockets.forEach((socket) => socket.open());

    sockets[0].message(tradeEvent("BTCUSDT", 100, NOW - 5, NOW - 4, "100.25"));
    sockets[0].message(markEvent("BTCUSDT", NOW - 3));
    sockets[1].message(bookEvent("BTCUSDT", 1, NOW - 2));
    sockets[1].message(bookEvent("BTCUSDT", 2, NOW - 1, { bid: "102", ask: "101" }));

    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events).toEqual([
      ["BTCUSDT", 100.25, NOW - 4, 0],
      ["BTCUSDT", 100, NOW - 3, 0],
      ["BTCUSDT", 100, NOW - 2, 0],
    ]);
  });

  it("Task 5 review 完整转发原始成交身份且不从非连续 ID 伪造缺口", async () => {
    const { monitor, sockets, candles } = setup();
    sockets[0].open();
    sockets[0].message(tradeEvent("BTCUSDT", 100, NOW - 5, NOW - 4, "100.25", "2.5"));
    await vi.waitFor(() => expect(candles.trades).toHaveLength(1));

    expect(candles.trades[0]).toEqual({
      source: "MAINNET",
      sourceGeneration: 0,
      symbol: "BTCUSDT",
      aggregateTradeId: 100,
      tradeTime: NOW - 5,
      eventTime: NOW - 4,
      price: 100.25,
      quantity: 2.5,
    });
    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ missedMessages: null, lastTradeAt: NOW - 5 });

    sockets[0].message(tradeEvent("BTCUSDT", 103, NOW - 3, NOW - 2));
    sockets[0].message(tradeEvent("BTCUSDT", 103, NOW - 3, NOW - 2));
    await vi.waitFor(() => expect(candles.trades).toHaveLength(3));
    expect(monitor.getSymbolMetrics("BTCUSDT")?.missedMessages).toBeNull();
    expect(monitor.getMetrics()).toMatchObject({ missedMessages: null, lastTradeAt: NOW - 3 });
  });

  it("Task 5 非法成交不进入 CandleService 或伪造缺口指标", () => {
    const { monitor, sockets, candles } = setup();
    sockets[0].open();
    const invalid = tradeEvent("BTCUSDT");
    invalid.data.p = "0";
    sockets[0].message(invalid);

    expect(candles.trades).toEqual([]);
    expect(monitor.getMetrics().messages).toBe(0);
    expect(monitor.getSymbolMetrics("BTCUSDT")?.missedMessages).toBeNull();
  });

  it("Task 5 跨源 restart 后旧 socket 成交被隔离且新源代际完整转发", async () => {
    const { monitor, sockets, client, candles } = setup();
    const oldMarket = sockets[0];
    oldMarket.open();
    client.setDataSource("TESTNET");
    monitor.start(["BTCUSDT"]);
    oldMarket.message(tradeEvent("BTCUSDT", 9));

    const currentMarket = sockets[2];
    currentMarket.open();
    currentMarket.message(tradeEvent("BTCUSDT", 10));
    await vi.waitFor(() => expect(candles.trades).toHaveLength(1));
    expect(candles.trades[0]).toMatchObject({ source: "TESTNET", sourceGeneration: 1, aggregateTradeId: 10 });
  });

  it("Task 5 只有真实 MARKET 重连触发恢复，418 错误不制造 REST 恢复风暴", async () => {
    vi.useFakeTimers();
    const fetchFake = vi.fn(async () => { throw new Error("unexpected REST"); }) as typeof fetch;
    const { monitor, sockets, candles } = setup({ fetch: fetchFake });
    sockets[0].open();
    sockets[0].disconnect();
    await vi.advanceTimersByTimeAsync(1000);
    sockets[2].open();
    await vi.waitFor(() => expect(candles.reconnects).toEqual(["BTCUSDT"]));

    sockets[2].emit("error", { message: "418 IP banned" });
    sockets[2].emit("error", { message: "418 IP banned" });
    expect(candles.reconnects).toEqual(["BTCUSDT"]);
    expect(fetchFake).not.toHaveBeenCalled();
    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({
      recoveryCount: 1,
      recoveryState: "RECOVERING",
      lastRecoveryAt: NOW,
    });
    expect(monitor.getMetrics().recoveryCount).toBe(1);
  });

  it("Task 5 本地 forming 1M 只用于风险预警，不能成为正式入场信号", async () => {
    const { monitor, sockets, candles } = setup();
    sockets[0].open();
    sockets[0].message(tradeEvent("BTCUSDT"));
    await vi.waitFor(() => expect(candles.trades).toHaveLength(1));

    expect(monitor.getSymbolMetrics("BTCUSDT")?.oneMinute).toMatchObject({
      closed: false,
      usage: "RISK_ONLY",
      formalSignalEligible: false,
    });
  });

  it("Task 5 review 启动恢复完成后立即发布缓冲成交形成的 1M 和质量", async () => {
    const candles = new FakeCandleService("MAINNET", true);
    const { monitor, sockets } = setup({ candleService: candles });
    sockets.forEach((socket) => socket.open());
    sockets[1].message(bookEvent("BTCUSDT"));
    sockets[0].message(markEvent("BTCUSDT"));
    sockets[0].message(tradeEvent("BTCUSDT"));
    await vi.waitFor(() => expect(candles.trades).toHaveLength(1));
    expect(monitor.getSymbolMetrics("BTCUSDT")?.oneMinute).toBeNull();

    candles.completeNextStart();
    await vi.waitFor(() => expect(monitor.getSymbolMetrics("BTCUSDT")?.oneMinute?.candle.volume).toBe(2.5));

    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality.valid).toBe(true);
    expect(monitor.getSymbolMetrics("BTCUSDT")?.oneMinute).toMatchObject({
      closed: false,
      usage: "RISK_ONLY",
      formalSignalEligible: false,
    });
  });

  it("Task 5 review 重连恢复完成后用缓冲成交刷新 forming 1M", async () => {
    vi.useFakeTimers();
    const candles = new FakeCandleService("MAINNET", true);
    const { monitor, sockets } = setup({ candleService: candles });
    candles.completeNextStart();
    await vi.advanceTimersByTimeAsync(0);
    sockets.forEach((socket) => socket.open());
    sockets[1].message(bookEvent("BTCUSDT"));
    sockets[0].message(markEvent("BTCUSDT"));
    sockets[0].message(tradeEvent("BTCUSDT", 100));
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.getSymbolMetrics("BTCUSDT")?.oneMinute?.candle.volume).toBe(2.5);

    sockets[0].disconnect();
    await vi.advanceTimersByTimeAsync(1000);
    sockets[2].open();
    sockets[1].message(bookEvent("BTCUSDT", 2));
    sockets[2].message(markEvent("BTCUSDT"));
    sockets[2].message(tradeEvent("BTCUSDT", 101, NOW, NOW, "101", "3"));
    candles.completeNextReconnect();
    await vi.advanceTimersByTimeAsync(0);

    expect(monitor.getSymbolMetrics("BTCUSDT")?.oneMinute?.candle).toMatchObject({ close: 101, volume: 3 });
    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality.valid).toBe(true);
  });

  it("单连接断开只降级该连接上的符号", () => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const { monitor, sockets } = setup({ symbols });
    openAndFeed(sockets, symbols);

    sockets[0].disconnect();
    sockets[1].message(bookEvent("BTCUSDT", 2));

    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ connected: false, degraded: true, stableSince: null });
    expect(monitor.getSymbolMetrics("ETHUSDT")).toMatchObject({ connected: true, degraded: false });
    expect(monitor.getSymbolMetrics("ETHUSDT")?.quality.valid).toBe(true);
    expect(monitor.getMetrics()).toMatchObject({ sourceHealthy: true, degradedSymbols: 1, openConnections: 3 });
  });

  it("REST 只补盘口和标记价，缺少本地 1M 时不伪造质量恢复", async () => {
    const { monitor, sockets } = setup({ fetch: freshRestFetch as typeof fetch });
    sockets[0].open();
    sockets[0].disconnect();

    await monitor.recoverDegraded();
    const recovered = monitor.getSymbolMetrics("BTCUSDT");
    expect(recovered).toMatchObject({ connected: false, degraded: true, stableSince: null });
    expect(recovered?.snapshot).toMatchObject({ bid: 99, ask: 101, markPrice: 100 });
    expect(recovered?.quality.valid).toBe(false);
    expect(recovered?.oneMinute).toBeNull();

    now += 1000;
    await monitor.recoverDegraded();
    expect(monitor.getSymbolMetrics("BTCUSDT")?.stableSince).toBeNull();
  });

  it("重连保留延迟和消息指标并将丢包明确标为不可用", async () => {
    vi.useFakeTimers();
    const { monitor, sockets } = setup();
    sockets[1].open();
    sockets[1].disconnect();
    await vi.advanceTimersByTimeAsync(1000);

    expect(sockets).toHaveLength(3);
    sockets[2].open();
    sockets[2].message(bookEvent("BTCUSDT", 100, NOW - 20));
    sockets[2].message(bookEvent("BTCUSDT", 103, NOW - 20));

    expect(monitor.getMetrics()).toMatchObject({
      reconnects: 1,
      messages: 2,
      missedMessages: null,
      averageLatencyMs: 20,
      maxLatencyMs: 20,
      openConnections: 1,
    });
    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ reconnects: 1, messages: 2, missedMessages: null });
  });

  it("同一连接上的多符号重连只计一次全局重连", async () => {
    vi.useFakeTimers();
    const { monitor, sockets } = setup({ symbols: ["BTCUSDT", "ETHUSDT"], maxStreamsPerConnection: 6 });
    sockets[1].open();
    sockets[1].disconnect();
    await vi.advanceTimersByTimeAsync(1000);
    sockets[2].open();

    expect(monitor.getMetrics().reconnects).toBe(1);
    expect(monitor.getSymbolMetrics("BTCUSDT")?.reconnects).toBe(1);
    expect(monitor.getSymbolMetrics("ETHUSDT")?.reconnects).toBe(1);
  });

  it("共享 REST 数据源故障降级整个池并记录限流", async () => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const limitedFetch = (async () => response({ code: -1003, msg: "too many requests" }, 429)) as typeof fetch;
    const { monitor, sockets } = setup({ symbols, fetch: limitedFetch });
    openAndFeed(sockets, symbols);

    await monitor.recoverDegraded(["BTCUSDT"]);

    expect(monitor.getMetrics()).toMatchObject({ sourceHealthy: false, degradedSymbols: 2, rateLimits: 1 });
    expect(monitor.getSymbolMetrics("ETHUSDT")?.quality.valid).toBe(false);
    expect(monitor.getSymbolMetrics("ETHUSDT")?.stableSince).toBeNull();
  });

  it("跨源 restart 后旧 open/message/close 回调不能写入新 run 或触发重连", async () => {
    vi.useFakeTimers();
    const { monitor, sockets, client } = setup();
    const oldSockets = [...sockets];
    openAndFeed(oldSockets, ["BTCUSDT"]);
    client.setDataSource("TESTNET");
    monitor.start(["BTCUSDT"]);

    openAndFeed(oldSockets, ["BTCUSDT"]);
    oldSockets.forEach((socket) => socket.disconnect());
    await vi.advanceTimersByTimeAsync(2000);

    expect(sockets).toHaveLength(4);
    expect(monitor.getMetrics()).toMatchObject({ source: "TESTNET", messages: 0, openConnections: 0 });
    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ snapshot: null, connected: false, stableSince: null });
  });

  it("重连后旧 socket 的延迟消息不能计入当前连接", async () => {
    vi.useFakeTimers();
    const { monitor, sockets } = setup();
    const oldSocket = sockets[1];
    oldSocket.open();
    oldSocket.disconnect();
    await vi.advanceTimersByTimeAsync(1000);
    sockets[2].open();

    oldSocket.message(bookEvent("BTCUSDT", 9));

    expect(monitor.getMetrics().messages).toBe(0);
    expect(monitor.getSymbolMetrics("BTCUSDT")?.snapshot).toBeNull();
  });

  it("in-flight REST 失败后不能写入已 stop/restart 的 generation", async () => {
    let rejectBook!: (reason: Error) => void;
    const pendingBook = new Promise<Response>((_, reject) => { rejectBook = reject; });
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/fapi/v1/ticker/bookTicker") return pendingBook;
      if (url.pathname === "/fapi/v1/premiumIndex") return response(restPremium("BTCUSDT", now));
      return freshRestFetch(input);
    }) as typeof fetch;
    const { monitor, client } = setup({ fetch: fetchFake });
    const recovery = monitor.recoverDegraded(["BTCUSDT"]);
    client.setDataSource("TESTNET");
    monitor.start(["BTCUSDT"]);

    rejectBook(new TypeError("old run network failure"));
    await recovery;

    expect(monitor.getMetrics()).toMatchObject({ source: "TESTNET", sourceHealthy: true });
    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ snapshot: null, stableSince: null });
    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality.reasons).not.toContain("共享行情源故障");
  });

  it("BTC 到 ETH 的 restart 清除旧状态且恢复轮询不包含旧符号", async () => {
    const calls: string[] = [];
    const fetchFake = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return freshRestFetch(input);
    }) as typeof fetch;
    const { monitor } = setup({ fetch: fetchFake });

    monitor.start(["ETHUSDT"]);
    await monitor.recoverDegraded();

    expect(monitor.getSymbolMetrics("BTCUSDT")).toBeUndefined();
    expect(monitor.getSymbolMetrics("ETHUSDT")).toBeDefined();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((url) => !url.includes("BTCUSDT"))).toBe(true);
  });

  it("缺失 1M 且 REST 补全失败时，新鲜盘口也不能把质量恢复为有效", async () => {
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/fapi/v1/klines") return response({ unexpected: true });
      return freshRestFetch(input);
    }) as typeof fetch;
    const { monitor, sockets } = setup({ fetch: fetchFake });
    sockets[0].open();
    sockets[0].disconnect();

    await monitor.recoverDegraded();

    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ degraded: true, stableSince: null });
    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality.valid).toBe(false);
    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality.reasons).toContain("缺少1M数据");
  });

  it("本地 1M 超过 90 秒时 REST 盘口补全不会替换或刷新它", async () => {
    const fetchFake = vi.fn(freshRestFetch) as typeof fetch;
    const { monitor, sockets } = setup({ fetch: fetchFake });
    openAndFeed(sockets, ["BTCUSDT"]);
    sockets[0].disconnect();
    now += 90_001;

    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality).toMatchObject({ valid: false, candleAgeMs: 90_001 });
    await monitor.recoverDegraded();

    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ degraded: true, stableSince: null });
    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality).toMatchObject({ valid: false, candleAgeMs: 90_001 });
    expect(monitor.getSymbolMetrics("BTCUSDT")?.oneMinute?.formalSignalEligible).toBe(false);
    expect(fetchFake).not.toHaveBeenCalledWith(expect.stringContaining("/fapi/v1/klines"), expect.anything());
  });

  it("本地 1M 在 90 秒有效、90 秒加 1 毫秒降级并清除稳定计时", () => {
    const { monitor, sockets } = setup();
    openAndFeed(sockets, ["BTCUSDT"]);

    now += 90_000;
    sockets[0].message(bookEvent("BTCUSDT", 2, now));
    sockets[0].message(markEvent("BTCUSDT", now));
    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality).toMatchObject({ valid: true, candleAgeMs: 90_000 });
    expect(monitor.getSymbolMetrics("BTCUSDT")?.stableSince).toBe(now);

    now += 1;
    sockets[0].message(bookEvent("BTCUSDT", 3, now));
    sockets[0].message(markEvent("BTCUSDT", now));
    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality).toMatchObject({ valid: false, candleAgeMs: 90_001 });
    expect(monitor.getSymbolMetrics("BTCUSDT")?.stableSince).toBeNull();
  });

  it.each([
    { name: "NaN", eventTime: NOW, prices: { bid: "not-a-number" }, reason: "盘口价格无效" },
    { name: "非正 bid", eventTime: NOW, prices: { bid: "0" }, reason: "盘口价格无效" },
    { name: "非正 ask", eventTime: NOW, prices: { ask: "-1" }, reason: "盘口价格无效" },
    { name: "交叉", eventTime: NOW, prices: { bid: "102", ask: "101" }, reason: "盘口交叉" },
    { name: "陈旧", eventTime: NOW - 5001, prices: {}, reason: "盘口陈旧" },
  ])("WS $name盘口只降级对应符号并重置稳定计时", ({ eventTime, prices, reason }) => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const { monitor, sockets } = setup({ symbols });
    openAndFeed(sockets, symbols);
    expect(monitor.getSymbolMetrics("BTCUSDT")?.stableSince).toBe(NOW);

    sockets[1].message(bookEvent("BTCUSDT", 2, eventTime, prices));

    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ degraded: true, stableSince: null });
    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality.reasons).toContain(reason);
    expect(monitor.getSymbolMetrics("ETHUSDT")).toMatchObject({ degraded: false, stableSince: NOW });
  });

  it("符号局部 JSON 解析错误不触发共享源降级", async () => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const malformed = {
      ok: true,
      status: 200,
      text: async () => "not-json",
      json: async () => { throw new SyntaxError("Unexpected token"); },
    } as unknown as Response;
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/fapi/v1/ticker/bookTicker") return malformed;
      return freshRestFetch(input);
    }) as typeof fetch;
    const { monitor, sockets } = setup({ symbols, fetch: fetchFake });
    openAndFeed(sockets, symbols);

    await monitor.recoverDegraded(["BTCUSDT"]);

    expect(monitor.getMetrics().sourceHealthy).toBe(true);
    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ degraded: true, stableSince: null });
    expect(monitor.getSymbolMetrics("ETHUSDT")).toMatchObject({ degraded: false, stableSince: NOW });
  });

  it("response.json 的网络 TypeError 按共享源故障降级整个池", async () => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const terminated = {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => { throw new TypeError("terminated"); },
    } as unknown as Response;
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/fapi/v1/ticker/bookTicker") return terminated;
      return freshRestFetch(input);
    }) as typeof fetch;
    const { monitor, sockets } = setup({ symbols, fetch: fetchFake });
    openAndFeed(sockets, symbols);

    await monitor.recoverDegraded(["BTCUSDT"]);

    expect(monitor.getMetrics()).toMatchObject({ sourceHealthy: false, degradedSymbols: 2 });
    expect(monitor.getSymbolMetrics("ETHUSDT")?.stableSince).toBeNull();
  });

  it("非 2xx response.text 的网络 TypeError 按共享源故障降级整个池", async () => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const terminated = {
      ok: false,
      status: 500,
      text: async () => { throw new TypeError("terminated"); },
      json: async () => ({}),
    } as unknown as Response;
    const fetchFake = (async () => terminated) as typeof fetch;
    const { monitor, sockets } = setup({ symbols, fetch: fetchFake });
    openAndFeed(sockets, symbols);

    await monitor.recoverDegraded(["BTCUSDT"]);

    expect(monitor.getMetrics()).toMatchObject({ sourceHealthy: false, degradedSymbols: 2 });
    expect(monitor.getSymbolMetrics("ETHUSDT")?.stableSince).toBeNull();
  });

  it("HTTP 200 null 盘口产生的局部 TypeError 不降级共享源", async () => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const fetchFake = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/fapi/v1/ticker/bookTicker") return response(null);
      return freshRestFetch(input);
    }) as typeof fetch;
    const { monitor, sockets } = setup({ symbols, fetch: fetchFake });
    openAndFeed(sockets, symbols);

    await monitor.recoverDegraded(["BTCUSDT"]);

    expect(monitor.getMetrics().sourceHealthy).toBe(true);
    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({ degraded: true, stableSince: null });
    expect(monitor.getSymbolMetrics("ETHUSDT")).toMatchObject({ degraded: false, stableSince: NOW });
  });

  it("aggTrade 和盘口新鲜时恢复检查不发起任何 K 线 REST", async () => {
    const fetchFake = vi.fn(freshRestFetch) as typeof fetch;
    const { monitor, sockets } = setup({ fetch: fetchFake });
    openAndFeed(sockets, ["BTCUSDT"]);

    await monitor.recoverDegraded();

    expect(monitor.getSymbolMetrics("BTCUSDT")?.quality.valid).toBe(true);
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it("HTTP 5xx 保留共享源故障降级整个池", async () => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const fetchFake = (async () => response({ code: -1000, msg: "server error" }, 500)) as typeof fetch;
    const { monitor, sockets } = setup({ symbols, fetch: fetchFake });
    openAndFeed(sockets, symbols);

    await monitor.recoverDegraded(["BTCUSDT"]);

    expect(monitor.getMetrics()).toMatchObject({ sourceHealthy: false, degradedSymbols: 2 });
    expect(monitor.getSymbolMetrics("ETHUSDT")?.stableSince).toBeNull();
  });

  it("网络 TypeError 明确按共享源故障降级整个池", async () => {
    const symbols = ["BTCUSDT", "ETHUSDT"];
    const fetchFake = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const { monitor, sockets } = setup({ symbols, fetch: fetchFake });
    openAndFeed(sockets, symbols);

    await monitor.recoverDegraded(["BTCUSDT"]);

    expect(monitor.getMetrics()).toMatchObject({ sourceHealthy: false, degradedSymbols: 2 });
    expect(monitor.getSymbolMetrics("ETHUSDT")?.stableSince).toBeNull();
  });

  it("只读观测快照计算当前质量但不改写快照或 stableSince", () => {
    const { monitor, sockets } = setup();
    openAndFeed(sockets, ["BTCUSDT"]);
    const before = monitor.getSymbolMetrics("BTCUSDT");
    expect(before?.stableSince).toBe(NOW);

    now += 5001;
    const result = monitor.getObservabilitySnapshot();

    expect(result.metrics.degradedSymbols).toBe(1);
    expect(result.symbols.BTCUSDT).toMatchObject({ degraded: true, stableSince: NOW });
    expect(result.symbols.BTCUSDT.snapshot).not.toBe(before?.snapshot);
    expect(result.symbols.BTCUSDT.quality.bookAgeMs).toBe(5001);
  });

  it("stop 关闭连接且不会留下重连或恢复定时器", async () => {
    vi.useFakeTimers();
    const { monitor, sockets } = setup();
    sockets[0].open();
    sockets[0].disconnect();
    monitor.stop();

    await vi.advanceTimersByTimeAsync(10_000);

    expect(sockets).toHaveLength(2);
    expect(monitor.getMetrics()).toMatchObject({ running: false, connections: 0, openConnections: 0 });
  });

  it("stop 主动关闭仍处于打开状态的 WebSocket", () => {
    const { monitor, sockets } = setup();
    sockets[0].open();

    monitor.stop();

    expect(sockets[0].readyState).toBe(3);
  });

  it("incremental pool changes preserve unchanged sockets and never stop all candle runtimes", () => {
    const { monitor, sockets, candles } = setup({ symbols: ["BTCUSDT", "ETHUSDT"] });
    const btcSockets = sockets.filter(socket => socket.url.includes("btcusdt"));
    const ethSockets = sockets.filter(socket => socket.url.includes("ethusdt"));

    monitor.start(["BTCUSDT", "ETHUSDT", "SOLUSDT"]);

    expect(sockets).toHaveLength(6);
    expect([...btcSockets, ...ethSockets].every(socket => socket.readyState !== 3)).toBe(true);
    expect(candles.stopCalls).toBe(0);
    expect(monitor.getSymbolMetrics("BTCUSDT")).toBeDefined();
    expect(monitor.getSymbolMetrics("SOLUSDT")).toBeDefined();

    monitor.start(["BTCUSDT", "SOLUSDT"]);

    expect(btcSockets.every(socket => socket.readyState !== 3)).toBe(true);
    expect(ethSockets.every(socket => socket.readyState === 3)).toBe(true);
    expect(monitor.getSymbolMetrics("ETHUSDT")).toBeUndefined();
    expect(candles.stopCalls).toBe(0);
  });

  it("recovers every surviving symbol when removal splits a production-like combined group", async () => {
    const candles = new FakeCandleService("MAINNET", true);
    const { monitor, sockets } = setup({
      symbols: ["BTCUSDT", "ETHUSDT"],
      maxStreamsPerConnection: 6,
      candleService: candles,
    });
    candles.completeNextStart();
    await new Promise(resolve => setImmediate(resolve));
    expect(sockets).toHaveLength(2);
    expect(sockets.every(socket => socket.url.includes("btcusdt") && socket.url.includes("ethusdt"))).toBe(true);

    monitor.start(["BTCUSDT"]);

    expect(candles.reconnects).toEqual(["BTCUSDT"]);
    expect(candles.getHealth("BTCUSDT").state).not.toBe("LIVE_STREAMING");
    candles.completeNextStart();
    candles.completeNextReconnect();
    await new Promise(resolve => setImmediate(resolve));
    expect(candles.getHealth("BTCUSDT").state).toBe("LIVE_STREAMING");
  });

  it("keeps degraded recovery single-flight across overlapping timer ticks", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      await gate;
      return freshRestFetch(input);
    });
    const { monitor } = setup({ fetch: fetchMock as typeof fetch });

    const first = monitor.recoverDegraded(["BTCUSDT"]);
    const second = monitor.recoverDegraded(["BTCUSDT"]);
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    await new Promise(resolve => setImmediate(resolve));
    const callsWhilePending = fetchMock.mock.calls.length;
    release();
    await Promise.all([first, second]);

    expect(callsWhilePending).toBe(2);
  });

  it("skips snapshot REST when fresh WS book and mark are degraded only by candle recovery", async () => {
    const fetchFake = vi.fn(freshRestFetch) as typeof fetch;
    const { monitor, sockets, candles } = setup({ fetch: fetchFake });
    openAndFeed(sockets, ["BTCUSDT"]);
    await candles.handleReconnect("BTCUSDT");

    expect(monitor.getSymbolMetrics("BTCUSDT")).toMatchObject({
      recoveryState: "RECOVERING",
      degraded: true,
    });
    await monitor.recoverDegraded();

    expect(fetchFake).not.toHaveBeenCalled();
    expect(monitor.getSymbolMetrics("BTCUSDT")?.recoveryState).toBe("RECOVERING");
  });

  it("does not start another snapshot wave during an exchange cooldown", async () => {
    const limitedFetch = (async () => response({ code: -1003, msg: "too many requests" }, 429)) as typeof fetch;
    const { monitor, client } = setup({ symbols: ["BTCUSDT", "ETHUSDT"], fetch: limitedFetch });
    const snapshots = vi.spyOn(client, "getMarketSnapshot");

    await monitor.recoverDegraded();
    const attempts = snapshots.mock.calls.length;
    await monitor.recoverDegraded();

    expect(snapshots).toHaveBeenCalledTimes(attempts);
    expect(monitor.getMetrics()).toMatchObject({ sourceHealthy: false, rateLimits: 2 });
  });
});
