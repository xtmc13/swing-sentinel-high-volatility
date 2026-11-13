import type { AggregateTradeInput, Candle, CandleInterval, DataSource, MarketQuality } from "@contracts/trading";
import {
  BinanceNetworkError,
  BinanceRequestError,
  binance,
  createMarketSnapshot,
  type MarketSnapshot,
} from "./binance";
import { BinanceCooldownError } from "./binanceRequestBudget";
import { log } from "../lib/logger";
import {
  CandleService,
  type CandleHealth,
  type CandleRestClient,
} from "./candleService";

type StreamCategory = "PUBLIC" | "MARKET";
type StreamData = Record<string, unknown>;

function isStreamData(value: unknown): value is StreamData {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const STREAM_BASES: Record<DataSource, Record<StreamCategory, string>> = {
  MAINNET: {
    PUBLIC: "wss://fstream.binance.com/public",
    MARKET: "wss://fstream.binance.com/market",
  },
  TESTNET: {
    PUBLIC: "wss://stream.binancefuture.com",
    MARKET: "wss://stream.binancefuture.com",
  },
};

export interface WebSocketLike {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface MarketDataClient {
  readonly dataSource: DataSource;
  readonly sourceGeneration: number;
  getMarketSnapshot(symbol: string): Promise<MarketSnapshot>;
  getCandles(symbol: string, interval: string, limit?: number): Promise<Candle[]>;
  getCandlesRange?(
    symbol: string,
    interval: string,
    startTime: number,
    endTime: number,
    limit?: number,
  ): Promise<Candle[]>;
}

export interface MonitorCandleService {
  start(symbols: string[], sourceGeneration: number): Promise<unknown>;
  stop(): Promise<void>;
  ingest(trade: AggregateTradeInput): Promise<void>;
  handleReconnect(symbol: string): Promise<void>;
  getHealth(symbol: string): CandleHealth;
  getFormingCandle(symbol: string, interval: CandleInterval): Candle | null;
}

export interface OneMinuteRiskData {
  candle: Candle;
  eventTime: number;
  closed: boolean;
  usage: "RISK_ONLY";
  formalSignalEligible: false;
}

export interface SymbolMonitorMetrics {
  symbol: string;
  connected: boolean;
  degraded: boolean;
  quality: MarketQuality;
  stableSince: number | null;
  snapshot: MarketSnapshot | null;
  oneMinute: OneMinuteRiskData | null;
  reconnects: number;
  messages: number;
  missedMessages: number | null;
  lastMessageAt: number | null;
  averageLatencyMs: number | null;
  maxLatencyMs: number | null;
  recoveryCount?: number;
  recoveryState?: CandleHealth["state"] | null;
  lastTradeAt?: number | null;
  lastRecoveryAt?: number | null;
}

export interface MonitorMetrics {
  running: boolean;
  source: DataSource;
  sourceHealthy: boolean;
  connections: number;
  openConnections: number;
  reconnects: number;
  messages: number;
  malformedMessages: number;
  missedMessages: number | null;
  rateLimits: number;
  degradedSymbols: number;
  lastMessageAt: number | null;
  averageLatencyMs: number | null;
  maxLatencyMs: number | null;
  recoveryCount?: number;
  lastTradeAt?: number | null;
}

export interface MonitorObservabilitySnapshot {
  metrics: MonitorMetrics;
  symbols: Record<string, SymbolMonitorMetrics>;
}

export interface MarketMonitorOptions {
  client?: MarketDataClient;
  candleService?: MonitorCandleService;
  now?: () => number;
  webSocketFactory?: WebSocketFactory;
  maxStreamsPerConnection?: number;
  reconnectDelayMs?: number;
  restPollIntervalMs?: number;
  bookStaleMs?: number;
  candleStaleMs?: number;
  onRiskPrice?: (symbol: string, price: number, eventTime: number, sourceGeneration: number) => void | Promise<void>;
}

interface SymbolState {
  symbol: string;
  connected: boolean;
  links: Record<StreamCategory, boolean>;
  transportReason: string | null;
  candleError: string | null;
  stableSince: number | null;
  snapshot: MarketSnapshot | null;
  oneMinute: OneMinuteRiskData | null;
  reconnects: number;
  messages: number;
  missedMessages: number | null;
  lastTradeAt: number | null;
  lastRecoveryAt: number | null;
  lastMessageAt: number | null;
  latencyTotalMs: number;
  latencySamples: number;
  maxLatencyMs: number | null;
}

interface ConnectionGroup {
  symbols: string[];
  category: StreamCategory;
  generation: number;
  retired: boolean;
  socket: WebSocketLike;
  open: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

function invalidQuality(reason: string): MarketQuality {
  return { valid: false, reasons: [reason], bookAgeMs: null, markAgeMs: null, candleAgeMs: null };
}

function latencyMetrics(state: SymbolState) {
  return {
    lastMessageAt: state.lastMessageAt,
    averageLatencyMs: state.latencySamples > 0 ? state.latencyTotalMs / state.latencySamples : null,
    maxLatencyMs: state.maxLatencyMs,
  };
}

export class MarketMonitor {
  private readonly client: MarketDataClient;
  private readonly candleService?: MonitorCandleService;
  private readonly now: () => number;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly maxStreamsPerConnection: number;
  private readonly reconnectDelayMs: number;
  private readonly restPollIntervalMs: number;
  private readonly bookStaleMs: number;
  private readonly candleStaleMs: number;
  private readonly onRiskPrice?: MarketMonitorOptions["onRiskPrice"];
  private source: DataSource;
  private runSourceGeneration = 0;
  private generation = 0;
  private running = false;
  private sourceHealthy = true;
  private states = new Map<string, SymbolState>();
  private groups = new Set<ConnectionGroup>();
  private restTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryInFlight: Promise<void> | null = null;
  private recoveryNotBefore = 0;
  private reconnects = 0;
  private messages = 0;
  private malformedMessages = 0;
  private rateLimits = 0;
  private lastMessageAt: number | null = null;
  private latencyTotalMs = 0;
  private latencySamples = 0;
  private maxLatencyMs: number | null = null;

  constructor(options: MarketMonitorOptions = {}) {
    this.client = options.client ?? binance;
    this.candleService = options.candleService ?? (this.client.getCandlesRange
      ? new CandleService({ client: this.client as CandleRestClient, now: options.now ?? Date.now })
      : undefined);
    this.source = this.client.dataSource;
    this.now = options.now ?? Date.now;
    this.webSocketFactory = options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.maxStreamsPerConnection = options.maxStreamsPerConnection ?? 200;
    if (!Number.isInteger(this.maxStreamsPerConnection) || this.maxStreamsPerConnection < 3 || this.maxStreamsPerConnection > 1024) {
      throw new Error("maxStreamsPerConnection must be an integer from 3 to 1024");
    }
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1000;
    this.restPollIntervalMs = options.restPollIntervalMs ?? 15_000;
    this.bookStaleMs = options.bookStaleMs ?? 5000;
    this.candleStaleMs = options.candleStaleMs ?? 90_000;
    this.onRiskPrice = options.onRiskPrice;
  }

  start(symbols: string[]) {
    const uniqueSymbols = [...new Set(symbols.map((symbol) => symbol.toUpperCase()))].sort();
    const sourceChanged = this.source !== this.client.dataSource
      || this.runSourceGeneration !== this.client.sourceGeneration;
    if (this.running && !sourceChanged) {
      const selected = new Set(uniqueSymbols);
      const previous = new Set(this.states.keys());
      if (selected.size === previous.size && [...selected].every(symbol => previous.has(symbol))) return;
      const generation = this.generation;
      const removed = new Set([...previous].filter(symbol => !selected.has(symbol)));
      const affectedGroups = [...this.groups].filter(group => group.symbols.some(symbol => removed.has(symbol)));
      const survivors = new Set(affectedGroups.flatMap(group => group.symbols)
        .filter(symbol => !removed.has(symbol)));
      for (const symbol of survivors) {
        const state = this.states.get(symbol);
        if (state) {
          state.connected = false;
          state.links = { PUBLIC: false, MARKET: false };
          state.transportReason = "行情连接重组，K线恢复中";
          state.stableSince = null;
          state.lastRecoveryAt = this.now();
        }
        if (this.candleService) {
          void this.candleService.handleReconnect(symbol).then(() => {
            if (this.generation !== generation || this.states.get(symbol) !== state) return;
            if (state) state.candleError = null;
            this.refreshRestoredFormingCandles(generation, [symbol]);
          }).catch(error => this.onCandleFailure(generation, symbol, error));
        }
      }
      const reopened = new Set<string>();
      for (const group of affectedGroups) {
        for (const symbol of group.symbols) if (!removed.has(symbol)) reopened.add(symbol);
        group.retired = true;
        group.open = false;
        if (group.reconnectTimer) clearTimeout(group.reconnectTimer);
        group.reconnectTimer = null;
        group.socket.close(1000, "monitor pool update");
        this.groups.delete(group);
      }
      for (const symbol of removed) this.states.delete(symbol);
      for (const symbol of uniqueSymbols) {
        if (this.states.has(symbol)) continue;
        this.states.set(symbol, this.createSymbolState(symbol));
        reopened.add(symbol);
      }
      const changed = [...reopened].sort();
      const symbolsPerConnection = Math.max(1, Math.floor(this.maxStreamsPerConnection / 3));
      for (let offset = 0; offset < changed.length; offset += symbolsPerConnection) {
        const group = changed.slice(offset, offset + symbolsPerConnection);
        this.openConnection(group, "MARKET", false, generation);
        this.openConnection(group, "PUBLIC", false, generation);
      }
      if (this.candleService) {
        void this.candleService.start(uniqueSymbols, this.runSourceGeneration).then(() => {
          this.refreshRestoredFormingCandles(generation, uniqueSymbols);
        }).catch((error) => this.onCandleFailure(generation, null, error));
      }
      return;
    }

    this.retire(false);
    this.states.clear();
    this.reconnects = 0;
    this.messages = 0;
    this.malformedMessages = 0;
    this.rateLimits = 0;
    this.lastMessageAt = null;
    this.latencyTotalMs = 0;
    this.latencySamples = 0;
    this.maxLatencyMs = null;
    this.source = this.client.dataSource;
    this.runSourceGeneration = this.client.sourceGeneration;
    this.recoveryNotBefore = 0;
    this.sourceHealthy = true;
    this.running = true;
    const generation = this.generation;
    for (const symbol of uniqueSymbols) this.states.set(symbol, this.createSymbolState(symbol));

    if (this.candleService) {
      const lifecycle = uniqueSymbols.length > 0
        ? this.candleService.start(uniqueSymbols, this.runSourceGeneration)
        : this.candleService.stop();
      void lifecycle.then(() => {
        this.refreshRestoredFormingCandles(generation, uniqueSymbols);
      }).catch((error) => this.onCandleFailure(generation, null, error));
    }
    const symbolsPerConnection = Math.max(1, Math.floor(this.maxStreamsPerConnection / 3));
    for (let offset = 0; offset < uniqueSymbols.length; offset += symbolsPerConnection) {
      const group = uniqueSymbols.slice(offset, offset + symbolsPerConnection);
      this.openConnection(group, "MARKET", false, generation);
      this.openConnection(group, "PUBLIC", false, generation);
    }
    if (this.restPollIntervalMs > 0) {
      this.restTimer = setInterval(() => void this.recoverDegraded(), this.restPollIntervalMs);
    }
  }

  private createSymbolState(symbol: string): SymbolState {
    return {
      symbol,
      connected: false,
      links: { PUBLIC: false, MARKET: false },
      transportReason: "等待行情",
      candleError: null,
      stableSince: null,
      snapshot: null,
      oneMinute: null,
      reconnects: 0,
      messages: 0,
      missedMessages: null,
      lastTradeAt: null,
      lastRecoveryAt: null,
      lastMessageAt: null,
      latencyTotalMs: 0,
      latencySamples: 0,
      maxLatencyMs: null,
    };
  }

  stop() {
    this.retire(true);
  }

  private retire(stopCandles: boolean) {
    this.generation += 1;
    this.running = false;
    if (this.restTimer) clearInterval(this.restTimer);
    this.restTimer = null;
    const retiredGroups = [...this.groups];
    this.groups.clear();
    for (const group of retiredGroups) {
      group.retired = true;
      group.open = false;
      if (group.reconnectTimer) clearTimeout(group.reconnectTimer);
      group.reconnectTimer = null;
      group.socket.close(1000, "monitor stop");
    }
    for (const state of this.states.values()) {
      state.connected = false;
      state.links = { PUBLIC: false, MARKET: false };
    }
    if (stopCandles && this.candleService) {
      const generation = this.generation;
      void this.candleService.stop().catch((error) => this.onCandleFailure(generation, null, error));
    }
  }

  private onCandleFailure(generation: number, symbol: string | null, error: unknown) {
    if (this.generation !== generation) return;
    const reason = error instanceof Error ? error.message : String(error);
    for (const state of this.states.values()) {
      if (symbol !== null && state.symbol !== symbol) continue;
      state.candleError = reason;
      state.stableSince = null;
    }
  }

  private isCurrentSocket(group: ConnectionGroup, socket: WebSocketLike, generation: number) {
    return this.running
      && this.generation === generation
      && group.generation === generation
      && !group.retired
      && this.groups.has(group)
      && group.socket === socket;
  }

  private openConnection(
    symbols: string[],
    category: StreamCategory,
    isReconnect: boolean,
    generation: number,
    existing?: ConnectionGroup,
  ) {
    if (!this.running || this.generation !== generation || existing?.retired) return;
    const streams = symbols.flatMap((symbol) => {
      const lower = symbol.toLowerCase();
      return category === "MARKET"
        ? [`${lower}@aggTrade`, `${lower}@markPrice@1s`]
        : [`${lower}@bookTicker`];
    });
    const url = `${STREAM_BASES[this.source][category]}/stream?streams=${streams.join("/")}`;
    const socket = this.webSocketFactory(url);
    const group: ConnectionGroup = existing ?? {
      symbols,
      category,
      generation,
      retired: false,
      socket,
      open: false,
      reconnectTimer: null,
    };
    group.socket = socket;
    group.open = false;
    group.reconnectTimer = null;
    this.groups.add(group);

    socket.addEventListener("open", () => {
      if (!this.isCurrentSocket(group, socket, generation)) return;
      group.open = true;
      if (isReconnect) this.reconnects += 1;
      for (const symbol of group.symbols) {
        const state = this.states.get(symbol);
        if (!state) continue;
        state.links[group.category] = true;
        state.connected = state.links.PUBLIC && state.links.MARKET;
        state.transportReason = state.connected ? null : "WebSocket断开";
        if (isReconnect) state.reconnects += 1;
        if (isReconnect && group.category === "MARKET" && this.candleService) {
          state.lastRecoveryAt = this.now();
          void this.candleService.handleReconnect(symbol).then(() => {
            if (this.generation !== generation || this.states.get(symbol) !== state) return;
            state.candleError = null;
            this.refreshRestoredFormingCandles(generation, [symbol]);
          }).catch((error) => this.onCandleFailure(generation, symbol, error));
        }
      }
    });
    socket.addEventListener("message", (event) => this.onMessage(group, socket, generation, event));
    socket.addEventListener("close", () => {
      if (!this.isCurrentSocket(group, socket, generation)) return;
      group.open = false;
      for (const symbol of group.symbols) {
        const state = this.states.get(symbol);
        if (!state) continue;
        state.links[group.category] = false;
        state.connected = false;
        state.transportReason = "WebSocket断开";
        state.stableSince = null;
      }
      if (!group.reconnectTimer) {
        group.reconnectTimer = setTimeout(() => {
          if (this.isCurrentSocket(group, socket, generation)) {
            this.openConnection(group.symbols, group.category, true, generation, group);
          }
        }, this.reconnectDelayMs);
      }
    });
    socket.addEventListener("error", (event) => {
      if (!this.isCurrentSocket(group, socket, generation)) return;
      const message = String((event as { message?: unknown })?.message ?? "");
      if (/429|418|rate.?limit/i.test(message)) this.rateLimits += 1;
    });
  }

  private onMessage(
    group: ConnectionGroup,
    socket: WebSocketLike,
    generation: number,
    event: unknown,
  ) {
    if (!this.isCurrentSocket(group, socket, generation) || !group.open) return;
    let envelope: StreamData;
    try {
      const parsed: unknown = JSON.parse(String(isStreamData(event) ? event.data : undefined));
      if (!isStreamData(parsed)) {
        this.malformedMessages += 1;
        return;
      }
      envelope = parsed;
    } catch {
      this.malformedMessages += 1;
      return;
    }
    const data = envelope.data;
    if (!isStreamData(data)) return;
    const symbol = typeof data.s === "string" ? data.s.toUpperCase() : "";
    const state = this.states.get(symbol);
    if (!state || !group.symbols.includes(symbol) || typeof envelope.stream !== "string") return;

    if (envelope.stream === `${symbol.toLowerCase()}@aggTrade`) {
      if (group.category === "MARKET") this.onAggregateTrade(state, data, generation);
      return;
    }
    const eventTime = Number(data.E ?? data.T);
    this.recordMessage(state, eventTime);
    if (envelope.stream.endsWith("@bookTicker")) this.onBook(state, data, eventTime);
    else if (envelope.stream.endsWith("@markPrice@1s")) this.onMark(state, data, eventTime);
  }

  private recordMessage(state: SymbolState, eventTime: number) {
    this.messages += 1;
    state.messages += 1;
    state.lastMessageAt = this.now();
    this.lastMessageAt = state.lastMessageAt;
    const latency = this.now() - eventTime;
    if (Number.isFinite(latency) && latency >= 0) {
      state.latencyTotalMs += latency;
      state.latencySamples += 1;
      state.maxLatencyMs = Math.max(state.maxLatencyMs ?? 0, latency);
      this.latencyTotalMs += latency;
      this.latencySamples += 1;
      this.maxLatencyMs = Math.max(this.maxLatencyMs ?? 0, latency);
    }
  }

  private emitRiskPrice(state: SymbolState, price: number, eventTime: number) {
    if (!this.onRiskPrice || !Number.isFinite(price) || price <= 0
      || !Number.isSafeInteger(eventTime) || eventTime < 0) return;
    try {
      void Promise.resolve(this.onRiskPrice(state.symbol, price, eventTime, this.runSourceGeneration))
        .catch((error) => log.error("risk price listener failed", {
          symbol: state.symbol,
          error: error instanceof Error ? error.message : String(error),
        }));
    } catch (error) {
      log.error("risk price listener failed", {
        symbol: state.symbol,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private onAggregateTrade(state: SymbolState, data: StreamData, generation: number) {
    const aggregateTradeId = Number(data.a);
    const tradeTime = Number(data.T);
    const eventTime = Number(data.E);
    const price = Number(data.p);
    const quantity = Number(data.q);
    if (data.e !== "aggTrade"
      || !Number.isSafeInteger(aggregateTradeId) || aggregateTradeId < 0
      || !Number.isSafeInteger(tradeTime) || tradeTime < 0
      || !Number.isSafeInteger(eventTime) || eventTime < 0
      || !Number.isFinite(price) || price <= 0
      || !Number.isFinite(quantity) || quantity <= 0) {
      this.malformedMessages += 1;
      return;
    }

    this.recordMessage(state, eventTime);
    state.lastTradeAt = tradeTime;
    this.emitRiskPrice(state, price, eventTime);
    const trade: AggregateTradeInput = {
      source: this.source,
      sourceGeneration: this.runSourceGeneration,
      symbol: state.symbol,
      aggregateTradeId,
      tradeTime,
      eventTime,
      price,
      quantity,
    };
    if (!this.candleService) return;
    const ingestion = this.candleService.ingest(trade);
    this.refreshFormingCandle(state, tradeTime);
    void ingestion.then(() => {
      if (this.generation !== generation || this.states.get(state.symbol) !== state) return;
      this.refreshFormingCandle(state, tradeTime);
    }).catch((error) => this.onCandleFailure(generation, state.symbol, error));
  }

  private refreshFormingCandle(state: SymbolState, tradeTime: number) {
    try {
      const candle = this.candleService?.getFormingCandle(state.symbol, "1m");
      if (candle) {
        state.oneMinute = {
          candle,
          eventTime: tradeTime,
          closed: false,
          usage: "RISK_ONLY",
          formalSignalEligible: false,
        };
        state.candleError = null;
      }
      this.refreshSymbol(state);
    } catch {
      return;
    }
  }

  private refreshRestoredFormingCandles(generation: number, symbols: string[]) {
    if (this.generation !== generation || !this.candleService) return;
    for (const symbol of symbols) {
      const state = this.states.get(symbol);
      if (!state) continue;
      try {
        const health = this.candleService.getHealth(symbol);
        if (health.lastTradeTime !== null) this.refreshFormingCandle(state, health.lastTradeTime);
        else this.refreshSymbol(state);
      } catch (error) {
        this.onCandleFailure(generation, symbol, error);
      }
    }
  }

  private onBook(state: SymbolState, data: StreamData, eventTime: number) {
    const bid = Number(data.b);
    const ask = Number(data.a);
    this.updateSnapshot(state, {
      bid,
      ask,
      bookTime: eventTime,
      markPrice: state.snapshot?.markPrice ?? Number.NaN,
      markTime: state.snapshot?.markTime ?? Number.NaN,
    });
    if (bid > 0 && ask >= bid) this.emitRiskPrice(state, (bid + ask) / 2, eventTime);
  }

  private onMark(state: SymbolState, data: StreamData, eventTime: number) {
    const markPrice = Number(data.p);
    this.updateSnapshot(state, {
      bid: state.snapshot?.bid ?? Number.NaN,
      ask: state.snapshot?.ask ?? Number.NaN,
      bookTime: state.snapshot?.bookTime ?? Number.NaN,
      markPrice,
      markTime: eventTime,
    });
    this.emitRiskPrice(state, markPrice, eventTime);
  }

  private updateSnapshot(
    state: SymbolState,
    input: { bid: number; ask: number; bookTime: number; markPrice: number; markTime: number },
  ) {
    state.snapshot = createMarketSnapshot({
      source: this.source,
      symbol: state.symbol,
      ...input,
      candleTime: state.oneMinute?.eventTime,
    }, this.now(), this.bookStaleMs, this.candleStaleMs, true);
    if (state.connected && state.snapshot.quality.valid) {
      state.transportReason = null;
      this.sourceHealthy = true;
    }
    this.refreshSymbol(state);
  }

  private readSymbol(state: SymbolState) {
    let candleHealth: CandleHealth | null = null;
    let healthError: string | null = null;
    try {
      candleHealth = this.candleService?.getHealth(state.symbol) ?? null;
    } catch (error) {
      healthError = error instanceof Error ? error.message : String(error);
    }
    const snapshot = state.snapshot ? createMarketSnapshot({
      source: this.source,
      symbol: state.symbol,
      bid: state.snapshot.bid,
      ask: state.snapshot.ask,
      bookTime: state.snapshot.bookTime,
      markPrice: state.snapshot.markPrice,
      markTime: state.snapshot.markTime,
      candleTime: state.oneMinute?.eventTime,
    }, this.now(), this.bookStaleMs, this.candleStaleMs, true) : null;
    const base = snapshot?.quality ?? invalidQuality(state.oneMinute ? "等待行情" : "缺少1M数据");
    const recoveryReason = candleHealth && candleHealth.state !== "LIVE_STREAMING"
      ? candleHealth.errorReason ?? "K线恢复中"
      : null;
    const reasons = [state.transportReason, state.candleError, healthError, recoveryReason]
      .filter((reason): reason is string => Boolean(reason));
    const quality = reasons.length > 0
      ? { ...base, valid: false, reasons: [...new Set([...reasons, ...base.reasons])] }
      : base;
    return { snapshot, quality, candleHealth };
  }

  private refreshSymbol(state: SymbolState) {
    const { snapshot, quality } = this.readSymbol(state);
    state.snapshot = snapshot;
    if (quality.valid) {
      if (state.stableSince === null) state.stableSince = this.now();
    } else {
      state.stableSince = null;
    }
    return quality;
  }

  private candleOnlyWithFreshWs(state: SymbolState): boolean {
    if (!this.candleService || !state.connected || state.transportReason !== null || !state.snapshot) return false;
    let health: CandleHealth;
    try {
      health = this.candleService.getHealth(state.symbol);
    } catch {
      return false;
    }
    if (health.state === "LIVE_STREAMING" && state.candleError === null) return false;
    const snapshot = state.snapshot;
    const current = this.now();
    const bookAge = current - snapshot.bookTime;
    const markAge = current - snapshot.markTime;
    return Number.isFinite(snapshot.bid) && snapshot.bid > 0
      && Number.isFinite(snapshot.ask) && snapshot.ask >= snapshot.bid
      && Number.isFinite(snapshot.markPrice) && snapshot.markPrice > 0
      && Number.isSafeInteger(snapshot.bookTime) && Number.isSafeInteger(snapshot.markTime)
      && bookAge >= 0 && bookAge <= this.bookStaleMs
      && markAge >= 0 && markAge <= this.bookStaleMs;
  }

  async recoverDegraded(symbols?: string[]): Promise<void> {
    if (this.recoveryInFlight) return this.recoveryInFlight;
    const recovery = this.performRecovery(symbols);
    this.recoveryInFlight = recovery;
    try {
      await recovery;
    } finally {
      if (this.recoveryInFlight === recovery) this.recoveryInFlight = null;
    }
  }

  private async performRecovery(symbols?: string[]): Promise<void> {
    if (this.now() < this.recoveryNotBefore) return;
    const generation = this.generation;
    const source = this.source;
    const selected = symbols
      ? symbols.map((symbol) => symbol.toUpperCase())
      : [...this.states.values()].filter((state) => !this.refreshSymbol(state).valid).map((state) => state.symbol);
    await Promise.all(selected.map(async (symbol) => {
      const state = this.states.get(symbol);
      if (!state || this.candleOnlyWithFreshWs(state)) return;
      const isCurrent = () => this.running
        && this.generation === generation
        && this.source === source
        && this.states.get(symbol) === state;
      try {
        const snapshot = await this.client.getMarketSnapshot(symbol);
        if (!isCurrent()) return;
        if (snapshot.source !== source) {
          state.transportReason = "数据源切换";
          state.stableSince = null;
          return;
        }
        state.snapshot = snapshot;
        state.transportReason = null;
        this.sourceHealthy = true;
        this.refreshSymbol(state);
      } catch (error) {
        if (!isCurrent()) return;
        const status = error instanceof BinanceRequestError ? error.status : null;
        const cooldown = error instanceof BinanceCooldownError;
        const errorName = error instanceof Error ? error.name : "";
        const networkFailure = error instanceof BinanceNetworkError || errorName === "AbortError" || errorName === "TimeoutError";
        if (status === 418 || status === 429 || cooldown) {
          this.rateLimits += 1;
          this.recoveryNotBefore = Math.max(this.recoveryNotBefore,
            cooldown ? error.blockedUntil : this.now() + 60_000);
        }
        if (networkFailure || cooldown || status === 418 || status === 429 || (status !== null && status >= 500)) {
          this.sourceHealthy = false;
          for (const pooled of this.states.values()) {
            pooled.transportReason = "共享行情源故障";
            pooled.stableSince = null;
          }
        } else {
          state.transportReason = "REST补全失败";
          state.stableSince = null;
        }
      }
    }));
  }

  private aggregateMetrics(degradedSymbols: number): MonitorMetrics {
    let missedMessages: number | null = null;
    let recoveryCount = 0;
    let lastTradeAt: number | null = null;
    for (const state of this.states.values()) {
      if (state.missedMessages !== null) missedMessages = (missedMessages ?? 0) + state.missedMessages;
      let health: CandleHealth | null = null;
      try {
        health = this.candleService?.getHealth(state.symbol) ?? null;
      } catch {
        health = null;
      }
      recoveryCount += health?.recoveryCount ?? 0;
      const tradeTime = health?.lastTradeTime ?? state.lastTradeAt;
      if (tradeTime !== null) lastTradeAt = Math.max(lastTradeAt ?? tradeTime, tradeTime);
    }
    return {
      running: this.running,
      source: this.source,
      sourceHealthy: this.sourceHealthy,
      connections: this.groups.size,
      openConnections: [...this.groups].filter((group) => group.open).length,
      reconnects: this.reconnects,
      messages: this.messages,
      malformedMessages: this.malformedMessages,
      missedMessages,
      rateLimits: this.rateLimits,
      degradedSymbols,
      lastMessageAt: this.lastMessageAt,
      averageLatencyMs: this.latencySamples > 0 ? this.latencyTotalMs / this.latencySamples : null,
      maxLatencyMs: this.maxLatencyMs,
      recoveryCount,
      lastTradeAt,
    };
  }

  private symbolMetrics(
    state: SymbolState,
    snapshot: MarketSnapshot | null,
    quality: MarketQuality,
    candleHealth: CandleHealth | null,
  ): SymbolMonitorMetrics {
    return {
      symbol: state.symbol,
      connected: state.connected,
      degraded: !quality.valid,
      quality,
      stableSince: state.stableSince,
      snapshot,
      oneMinute: state.oneMinute,
      reconnects: state.reconnects,
      messages: state.messages,
      missedMessages: state.missedMessages,
      recoveryCount: candleHealth?.recoveryCount ?? 0,
      recoveryState: candleHealth?.state ?? null,
      lastTradeAt: candleHealth?.lastTradeTime ?? state.lastTradeAt,
      lastRecoveryAt: state.lastRecoveryAt,
      ...latencyMetrics(state),
    };
  }

  getMetrics(): MonitorMetrics {
    let degradedSymbols = 0;
    for (const state of this.states.values()) {
      if (!this.refreshSymbol(state).valid) degradedSymbols += 1;
    }
    return this.aggregateMetrics(degradedSymbols);
  }

  getObservabilitySnapshot(): MonitorObservabilitySnapshot {
    let degradedSymbols = 0;
    const symbols: Record<string, SymbolMonitorMetrics> = {};
    for (const state of this.states.values()) {
      const { snapshot, quality, candleHealth } = this.readSymbol(state);
      if (!quality.valid) degradedSymbols += 1;
      symbols[state.symbol] = this.symbolMetrics(state, snapshot, quality, candleHealth);
    }
    return {
      metrics: this.aggregateMetrics(degradedSymbols),
      symbols,
    };
  }

  getSymbolMetrics(symbol: string): SymbolMonitorMetrics | undefined {
    const state = this.states.get(symbol.toUpperCase());
    if (!state) return undefined;
    const quality = this.refreshSymbol(state);
    const { candleHealth } = this.readSymbol(state);
    return this.symbolMetrics(state, state.snapshot, quality, candleHealth);
  }
}
