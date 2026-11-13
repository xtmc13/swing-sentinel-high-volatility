import { AsyncLocalStorage } from "node:async_hooks";
import type {
  AggregateTradeInput,
  Candle,
  CandleInterval,
  CandleUpdate,
  DataSource,
} from "@contracts/trading";
import { binance } from "./binance";
import { CandleAggregationError, CandleAggregator } from "./candleAggregator";
import {
  DrizzleCandleRepository,
  type CandleRecoveryCursor,
  type CandleRecoveryState,
  type CandleRepository,
} from "./candleRepository";

const INTERVALS: CandleInterval[] = ["1m", "5m", "15m", "1h", "4h"];
const INTERVAL_MS: Record<CandleInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
};
const DEFAULT_HISTORY_LIMITS: Record<CandleInterval, number> = {
  "1m": 220,
  "5m": 2016,
  "15m": 220,
  "1h": 220,
  "4h": 220,
};

export interface CandleRestClient {
  readonly dataSource: DataSource;
  readonly sourceGeneration: number;
  getCandlesRange(
    symbol: string,
    interval: CandleInterval,
    startTime: number,
    endTime: number,
    limit?: number,
  ): Promise<Candle[]>;
}

export interface CandleServiceOptions {
  client?: CandleRestClient;
  repository?: CandleRepository;
  now?: () => number;
  historyLimits?: Partial<Record<CandleInterval, number>>;
  comparisonTolerance?: number;
  closeCheckIntervalMs?: number;
  maxBufferedTrades?: number;
  recoveryBackoffMs?: number;
  recoveryConcurrency?: number;
}

export interface CandleHealth {
  symbol: string;
  source: DataSource;
  sourceGeneration: number;
  state: CandleRecoveryState;
  errorReason: string | null;
  consumerError: string | null;
  lastAggregateTradeId: number | null;
  lastTradeTime: number | null;
  lastClosedTime: number | null;
  lastReconciledTime: number | null;
  recoveryCount: number;
  bufferedTrades: number;
}

export type ClosedCandleListener = (update: CandleUpdate) => void | Promise<void>;

export class CandleNotReadyError extends Error {
  readonly symbol: string;
  readonly state: CandleRecoveryState;

  constructor(symbol: string, state: CandleRecoveryState) {
    super(`Candles for ${symbol} are not ready while ${state}`);
    this.name = "CandleNotReadyError";
    this.symbol = symbol;
    this.state = state;
  }
}

class CandleConsumerError extends Error {
  constructor(message: string, failures: unknown[]) {
    super(message, { cause: new AggregateError(failures, message) });
    this.name = "CandleConsumerError";
  }
}

interface SymbolRuntime {
  readonly symbol: string;
  readonly source: DataSource;
  readonly sourceGeneration: number;
  readonly runId: number;
  state: CandleRecoveryState;
  errorReason: string | null;
  consumerError: string | null;
  aggregator: CandleAggregator;
  closed: Record<CandleInterval, Map<number, CandleUpdate>>;
  forming: Map<CandleInterval, Candle>;
  buffered: AggregateTradeInput[];
  lastTrade: AggregateTradeInput | null;
  lastClosedTime: number | null;
  lastReconciledTime: number | null;
  recoveryCount: number;
  transition: number;
  retryNotBefore: number;
  recoveryFrom: number | null;
  overflowRecovery: boolean;
  recoveryScheduled: boolean;
  unverifiedInitial: Map<CandleInterval, Set<number>>;
  queue: Promise<void>;
  pending: Set<Promise<void>>;
}

interface RecoveryWaiter {
  runtime: SymbolRuntime;
  transition: number;
  resolve: (acquired: boolean) => void;
}

function emptyClosed(): Record<CandleInterval, Map<number, CandleUpdate>> {
  return Object.fromEntries(INTERVALS.map(interval => [interval, new Map()])) as Record<CandleInterval, Map<number, CandleUpdate>>;
}

function openTime(candle: Candle): number {
  return candle.time * 1000;
}

function latestClosedOpen(now: number, interval: CandleInterval): number {
  return Math.floor(now / INTERVAL_MS[interval]) * INTERVAL_MS[interval] - INTERVAL_MS[interval];
}

function copyCandle(candle: Candle): Candle {
  return { ...candle };
}

function copyUpdate(update: CandleUpdate): CandleUpdate {
  return { ...update, candle: copyCandle(update.candle) };
}

export class CandleService {
  private readonly client: CandleRestClient;
  private readonly repository: CandleRepository;
  private readonly now: () => number;
  private readonly historyLimits: Record<CandleInterval, number>;
  private readonly comparisonTolerance: number;
  private readonly closeCheckIntervalMs: number;
  private readonly maxBufferedTrades: number;
  private readonly recoveryBackoffMs: number;
  private readonly recoveryConcurrency: number;
  private readonly runtimes = new Map<string, SymbolRuntime>();
  private readonly listeners = new Set<ClosedCandleListener>();
  private readonly listenerContext = new AsyncLocalStorage<SymbolRuntime>();
  private readonly recoveryWaiters: RecoveryWaiter[] = [];
  private activeRecoveries = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private runId = 0;

  constructor(options: CandleServiceOptions = {}) {
    this.client = options.client ?? binance;
    this.repository = options.repository ?? new DrizzleCandleRepository();
    this.now = options.now ?? Date.now;
    this.historyLimits = { ...DEFAULT_HISTORY_LIMITS, ...options.historyLimits };
    this.comparisonTolerance = options.comparisonTolerance ?? 1e-8;
    this.closeCheckIntervalMs = options.closeCheckIntervalMs ?? 1000;
    this.maxBufferedTrades = options.maxBufferedTrades ?? 10_000;
    this.recoveryBackoffMs = options.recoveryBackoffMs ?? 5_000;
    this.recoveryConcurrency = options.recoveryConcurrency ?? 2;
    for (const limit of Object.values(this.historyLimits)) {
      if (!Number.isSafeInteger(limit) || limit < 2) throw new Error("Candle history limits must be at least two");
    }
    if (!Number.isFinite(this.comparisonTolerance) || this.comparisonTolerance < 0) {
      throw new Error("Candle comparison tolerance must be non-negative");
    }
    if (!Number.isSafeInteger(this.closeCheckIntervalMs) || this.closeCheckIntervalMs < 1) {
      throw new Error("Candle close check interval must be positive");
    }
    if (!Number.isSafeInteger(this.maxBufferedTrades) || this.maxBufferedTrades < 1) {
      throw new Error("Candle recovery buffer must be positive");
    }
    if (!Number.isSafeInteger(this.recoveryBackoffMs) || this.recoveryBackoffMs < 1) {
      throw new Error("Candle recovery backoff must be positive");
    }
    if (!Number.isSafeInteger(this.recoveryConcurrency) || this.recoveryConcurrency < 1) {
      throw new Error("Candle recovery concurrency must be positive");
    }
  }

  private createRuntime(symbol: string, sourceGeneration: number, runId: number): SymbolRuntime {
    return {
      symbol,
      source: this.client.dataSource,
      sourceGeneration,
      runId,
      state: "BOOTSTRAPPING",
      errorReason: null,
      consumerError: null,
      aggregator: new CandleAggregator(this.client.dataSource, sourceGeneration),
      closed: emptyClosed(),
      forming: new Map(),
      buffered: [],
      lastTrade: null,
      lastClosedTime: null,
      lastReconciledTime: null,
      recoveryCount: 0,
      transition: 0,
      retryNotBefore: 0,
      recoveryFrom: null,
      overflowRecovery: false,
      recoveryScheduled: false,
      unverifiedInitial: new Map(),
      queue: Promise.resolve(),
      pending: new Set(),
    };
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const runtime of this.runtimes.values()) {
        if (runtime.state === "LIVE_STREAMING") {
          void this.synchronize(runtime).catch(error => this.recordBackgroundFailure(runtime, error));
        } else if (runtime.state === "RECOVERING" && this.now() >= runtime.retryNotBefore) {
          void this.recoverScheduled(runtime).catch(error => this.recordBackgroundFailure(runtime, error));
        }
      }
    }, this.closeCheckIntervalMs);
    this.timer.unref?.();
  }

  async start(symbols: string[], sourceGeneration: number): Promise<CandleHealth[]> {
    const uniqueSymbols = [...new Set(symbols)].sort();
    if (uniqueSymbols.some(symbol => !symbol || symbol.length > 24)) throw new Error("Invalid candle symbol");
    if (!Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0
      || sourceGeneration !== this.client.sourceGeneration) {
      throw new Error("Candle source generation does not match the REST client");
    }
    if (uniqueSymbols.length === 0) {
      await this.stop();
      return [];
    }

    const fullRestart = this.timer === null || [...this.runtimes.values()].some(runtime =>
      runtime.source !== this.client.dataSource || runtime.sourceGeneration !== sourceGeneration
    );
    if (fullRestart) {
      const stopping = this.stop();
      const runId = this.runId;
      const started = uniqueSymbols.map(symbol => {
        const runtime = this.createRuntime(symbol, sourceGeneration, runId);
        this.runtimes.set(symbol, runtime);
        return runtime;
      });
      await stopping;
      if (runId !== this.runId) return [];
      this.ensureTimer();
      await Promise.allSettled(started.map(runtime =>
        this.enqueue(runtime, () => this.restore(runtime, null, true, 0))
      ));
      return started.map(runtime => this.health(runtime));
    }

    const selected = new Set(uniqueSymbols);
    const removed = [...this.runtimes.values()].filter(runtime => !selected.has(runtime.symbol));
    for (const runtime of removed) {
      runtime.state = "STOPPED";
      runtime.errorReason = null;
      runtime.buffered = [];
      runtime.transition += 1;
      this.cancelRecoveryWaiters(runtime);
    }
    await Promise.all(removed.map(async runtime => {
      await Promise.allSettled([...runtime.pending]);
      await this.repository.saveCursorAndBars(
        runtime.source, runtime.symbol, this.cursor(runtime, "STOPPED"), [],
      );
      if (this.runtimes.get(runtime.symbol) === runtime) this.runtimes.delete(runtime.symbol);
    }));

    const added = uniqueSymbols.filter(symbol => !this.runtimes.has(symbol)).map(symbol => {
      const runtime = this.createRuntime(symbol, sourceGeneration, this.runId);
      this.runtimes.set(symbol, runtime);
      return runtime;
    });
    this.ensureTimer();
    await Promise.allSettled(added.map(runtime =>
      this.enqueue(runtime, () => this.restore(runtime, null, true, 0))
    ));
    return uniqueSymbols.map(symbol => this.getHealth(symbol));
  }

  async stop(): Promise<void> {
    const listenerRuntime = this.listenerContext.getStore();
    this.runId += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const stopping = [...this.runtimes.values()];
    for (const runtime of stopping) {
      runtime.state = "STOPPED";
      runtime.errorReason = null;
      runtime.buffered = [];
    }
    this.cancelRecoveryWaiters();

    const errors: unknown[] = [];
    const pending = stopping.flatMap(runtime =>
      runtime === listenerRuntime ? [] : [...runtime.pending]
    );
    const drained = await Promise.allSettled(pending);
    for (const result of drained) {
      if (result.status === "rejected" && !(result.reason instanceof CandleNotReadyError)) {
        errors.push(result.reason);
      }
    }
    const persisted = await Promise.allSettled(stopping.map(runtime =>
      this.repository.saveCursorAndBars(runtime.source, runtime.symbol, this.cursor(runtime, "STOPPED"), [])
    ));
    persisted.forEach((result, index) => {
      if (result.status === "rejected") {
        stopping[index].errorReason = `Failed to persist STOPPED cursor: ${String(result.reason)}`;
        errors.push(result.reason);
      }
    });
    if (errors.length > 0) throw new AggregateError(errors, "Candle shutdown encountered failures");
  }

  private assertTradeInput(runtime: SymbolRuntime, trade: AggregateTradeInput): void {
    if (trade.source !== runtime.source || trade.sourceGeneration !== runtime.sourceGeneration) {
      throw new Error("Trade source or generation does not match the active candle source");
    }
    if (!Number.isSafeInteger(trade.aggregateTradeId) || trade.aggregateTradeId < 0
      || !Number.isSafeInteger(trade.tradeTime) || trade.tradeTime < 0
      || !Number.isSafeInteger(trade.eventTime) || trade.eventTime < 0
      || !Number.isFinite(trade.price) || trade.price <= 0
      || !Number.isFinite(trade.quantity) || trade.quantity <= 0) {
      throw new CandleAggregationError("INVALID_TRADE", "Trade contains invalid identity, time, price or quantity");
    }
  }

  private retainRecoveryFrom(runtime: SymbolRuntime, from: number): void {
    runtime.recoveryFrom = Math.min(runtime.recoveryFrom ?? from, from);
  }

  private bufferTrade(runtime: SymbolRuntime, trade: AggregateTradeInput): void {
    if (runtime.buffered.length >= this.maxBufferedTrades) {
      const dropped = runtime.buffered.shift()!;
      runtime.overflowRecovery = true;
      runtime.errorReason = "Recovery buffer limit reached; forming and closed bars require authoritative REST repair";
      runtime.retryNotBefore = Math.max(runtime.retryNotBefore, this.now());
      const affected = [dropped.tradeTime, ...[...runtime.forming.values()].map(openTime)];
      this.retainRecoveryFrom(runtime, Math.min(...affected));
      for (const interval of INTERVALS) {
        const markers = runtime.unverifiedInitial.get(interval) ?? new Set<number>();
        markers.add(Math.floor(this.now() / INTERVAL_MS[interval]) * INTERVAL_MS[interval]);
        markers.add(Math.floor(dropped.tradeTime / INTERVAL_MS[interval]) * INTERVAL_MS[interval]);
        runtime.unverifiedInitial.set(interval, markers);
      }
    }
    runtime.buffered.push({ ...trade });
  }

  async ingest(trade: AggregateTradeInput): Promise<void> {
    const runtime = this.runtimes.get(trade.symbol);
    if (!runtime) throw new Error(`Candle symbol ${trade.symbol} is not started`);
    if (runtime.state === "STOPPED") throw new CandleNotReadyError(trade.symbol, "STOPPED");
    this.assertTradeInput(runtime, trade);
    if (runtime.state === "BOOTSTRAPPING" || runtime.state === "RECOVERING") {
      this.bufferTrade(runtime, trade);
      return;
    }

    await this.enqueue(runtime, async () => {
      if (runtime.state === "STOPPED") throw new CandleNotReadyError(trade.symbol, "STOPPED");
      this.assertTradeInput(runtime, trade);
      if (runtime.state !== "LIVE_STREAMING") {
        this.bufferTrade(runtime, trade);
        return;
      }
      if (runtime.lastClosedTime !== null && trade.tradeTime <= runtime.lastClosedTime) {
        await this.recoverInline(runtime, "Trade targets an already closed candle", trade.tradeTime);
        return;
      }
      if (runtime.lastTrade && trade.eventTime < runtime.lastTrade.eventTime) {
        await this.recoverInline(runtime, "Trade event time regressed", trade.tradeTime);
        return;
      }
      try {
        const updates = runtime.aggregator.apply(trade);
        if (updates.length > 0) {
          runtime.lastTrade = { ...trade };
          for (const update of updates) runtime.forming.set(update.interval, copyCandle(update.candle));
        }
        await this.synchronizeInline(runtime);
      } catch (error) {
        if (error instanceof CandleConsumerError) throw error;
        if (error instanceof CandleAggregationError
          && (error.code === "LATE_TRADE" || error.code === "DUPLICATE_CONFLICT")) {
          await this.recoverInline(runtime, error.message, trade.tradeTime);
          return;
        }
        if (error instanceof CandleAggregationError
          && (error.code === "INVALID_TRADE" || error.code === "STALE_SOURCE")) {
          throw error;
        }
        if (error instanceof CandleAggregationError) {
          await this.fail(runtime, error);
          throw error;
        }
        await this.fail(runtime, error);
        throw error;
      }
    });
  }

  async handleReconnect(symbol: string): Promise<void> {
    const runtime = this.requireRuntime(symbol);
    if (runtime.state === "STOPPED") throw new CandleNotReadyError(symbol, "STOPPED");
    runtime.state = "RECOVERING";
    runtime.errorReason = "WebSocket reconnected; validating the candle seam";
    runtime.recoveryCount += 1;
    const transition = ++runtime.transition;
    const from = runtime.lastClosedTime === null ? null : runtime.lastClosedTime + 1;
    if (from !== null) this.retainRecoveryFrom(runtime, from);
    if (this.now() < runtime.retryNotBefore) return;
    await this.enqueue(runtime, () => this.restore(runtime, from, false, transition));
  }

  async getCandles(symbol: string, interval: CandleInterval, limit: number): Promise<Candle[]> {
    const runtime = this.requireRuntime(symbol);
    if (runtime.state !== "LIVE_STREAMING") throw new CandleNotReadyError(symbol, runtime.state);
    if (!INTERVALS.includes(interval) || !Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("Invalid local candle request");
    }
    return [...runtime.closed[interval].values()]
      .sort((left, right) => left.candle.time - right.candle.time)
      .slice(-limit)
      .map(update => copyCandle(update.candle));
  }

  getFormingCandle(symbol: string, interval: CandleInterval): Candle | null {
    const runtime = this.requireRuntime(symbol);
    if (runtime.state !== "LIVE_STREAMING") throw new CandleNotReadyError(symbol, runtime.state);
    const candle = runtime.forming.get(interval);
    return candle ? copyCandle(candle) : null;
  }

  onClosed(listener: ClosedCandleListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getHealth(): CandleHealth[];
  getHealth(symbol: string): CandleHealth;
  getHealth(symbol?: string): CandleHealth | CandleHealth[] {
    if (symbol === undefined) return [...this.runtimes.values()].map(runtime => this.health(runtime));
    const runtime = this.runtimes.get(symbol);
    if (runtime) return this.health(runtime);
    return {
      symbol,
      source: this.client.dataSource,
      sourceGeneration: this.client.sourceGeneration,
      state: "STOPPED",
      errorReason: "Symbol is not started",
      consumerError: null,
      lastAggregateTradeId: null,
      lastTradeTime: null,
      lastClosedTime: null,
      lastReconciledTime: null,
      recoveryCount: 0,
      bufferedTrades: 0,
    };
  }

  async reconcile(symbol: string, interval: CandleInterval, startTime: number, endTime: number): Promise<void> {
    const runtime = this.requireRuntime(symbol);
    if (runtime.state !== "LIVE_STREAMING") throw new CandleNotReadyError(symbol, runtime.state);
    if (!INTERVALS.includes(interval) || !Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime)
      || startTime < 0 || startTime % INTERVAL_MS[interval] !== 0 || endTime < startTime) {
      throw new Error("Invalid candle reconciliation range");
    }
    await this.enqueue(runtime, async () => {
      try {
        const rest = await this.readConfirmedRange(symbol, interval, startTime, endTime);
        const local = runtime.closed[interval];
        const first = startTime;
        const last = Math.min(endTime, latestClosedOpen(this.now(), interval) + INTERVAL_MS[interval] - 1);
        for (let open = first; open + INTERVAL_MS[interval] - 1 <= last; open += INTERVAL_MS[interval]) {
          const localBar = local.get(open);
          const restBar = rest.get(open);
          if (localBar?.synthetic) {
            if (restBar) throw new Error(`Candle mismatch at ${symbol} ${interval} ${open}: synthetic local bar has REST trades`);
            continue;
          }
          if (!localBar || !restBar || !this.sameCandle(localBar.candle, restBar)) {
            throw new Error(`Candle mismatch at ${symbol} ${interval} ${open}`);
          }
        }
        for (const [open, restBar] of rest) {
          if (!local.has(open) && restBar.closeTime <= last) {
            throw new Error(`Candle mismatch at ${symbol} ${interval} ${open}: local bar is missing`);
          }
        }
        runtime.lastReconciledTime = this.now();
      } catch (error) {
        if (error instanceof Error && /Candle mismatch/.test(error.message)) {
          runtime.state = "RECOVERING";
          runtime.errorReason = error.message;
          runtime.recoveryCount += 1;
          this.retainRecoveryFrom(runtime, startTime);
          const transition = ++runtime.transition;
          if (this.now() < runtime.retryNotBefore) return;
          await this.restore(runtime, startTime, false, transition);
          return;
        }
        await this.fail(runtime, error);
        throw error;
      }
    });
  }

  private requireRuntime(symbol: string): SymbolRuntime {
    const runtime = this.runtimes.get(symbol);
    if (!runtime) throw new CandleNotReadyError(symbol, "STOPPED");
    return runtime;
  }

  private health(runtime: SymbolRuntime): CandleHealth {
    return {
      symbol: runtime.symbol,
      source: runtime.source,
      sourceGeneration: runtime.sourceGeneration,
      state: runtime.state,
      errorReason: runtime.errorReason,
      consumerError: runtime.consumerError,
      lastAggregateTradeId: runtime.lastTrade?.aggregateTradeId ?? null,
      lastTradeTime: runtime.lastTrade?.tradeTime ?? null,
      lastClosedTime: runtime.lastClosedTime,
      lastReconciledTime: runtime.lastReconciledTime,
      recoveryCount: runtime.recoveryCount,
      bufferedTrades: runtime.buffered.length,
    };
  }

  private cursor(runtime: SymbolRuntime, state: CandleRecoveryState, errorReason = runtime.errorReason): CandleRecoveryCursor {
    return {
      sourceGeneration: runtime.sourceGeneration,
      lastAggregateTradeId: runtime.lastTrade?.aggregateTradeId ?? null,
      lastTradeTime: runtime.lastTrade?.tradeTime ?? null,
      lastClosedTime: runtime.lastClosedTime,
      state,
      errorReason,
    };
  }

  private enqueue(runtime: SymbolRuntime, task: () => Promise<void>): Promise<void> {
    const current = runtime.queue.catch(() => undefined).then(task);
    runtime.pending.add(current);
    current.then(
      () => runtime.pending.delete(current),
      () => runtime.pending.delete(current),
    );
    runtime.queue = current.catch(() => undefined);
    return current;
  }

  private acquireRecovery(runtime: SymbolRuntime, transition: number): Promise<boolean> {
    if (!this.transitionCurrent(runtime, transition)) return Promise.resolve(false);
    if (this.activeRecoveries < this.recoveryConcurrency) {
      this.activeRecoveries += 1;
      return Promise.resolve(true);
    }
    return new Promise(resolve => this.recoveryWaiters.push({ runtime, transition, resolve }));
  }

  private releaseRecovery(): void {
    this.activeRecoveries -= 1;
    while (this.recoveryWaiters.length > 0) {
      const waiter = this.recoveryWaiters.shift()!;
      if (!this.transitionCurrent(waiter.runtime, waiter.transition)) {
        waiter.resolve(false);
        continue;
      }
      this.activeRecoveries += 1;
      waiter.resolve(true);
      return;
    }
  }

  private cancelRecoveryWaiters(runtime?: SymbolRuntime): void {
    for (let index = this.recoveryWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.recoveryWaiters[index];
      if (runtime && waiter.runtime !== runtime) continue;
      this.recoveryWaiters.splice(index, 1);
      waiter.resolve(false);
    }
  }

  private assertActive(runtime: SymbolRuntime): void {
    if (runtime.runId !== this.runId || this.runtimes.get(runtime.symbol) !== runtime
      || runtime.state === "STOPPED") {
      throw new CandleNotReadyError(runtime.symbol, "STOPPED");
    }
    if (runtime.source !== this.client.dataSource || runtime.sourceGeneration !== this.client.sourceGeneration) {
      throw new Error("Candle source or generation changed during a transition");
    }
  }

  private transitionCurrent(runtime: SymbolRuntime, transition: number): boolean {
    return runtime.runId === this.runId && this.runtimes.get(runtime.symbol) === runtime
      && runtime.state !== "STOPPED" && runtime.transition === transition;
  }

  private recoveryDelay(error: unknown): number {
    const blockedUntil = typeof error === "object" && error !== null && "blockedUntil" in error
      ? Number(error.blockedUntil) : Number.NaN;
    return Math.max(this.now() + this.recoveryBackoffMs,
      Number.isSafeInteger(blockedUntil) && blockedUntil >= 0 ? blockedUntil : 0);
  }

  private async fail(runtime: SymbolRuntime, error: unknown): Promise<void> {
    if (runtime.runId !== this.runId || runtime.state === "STOPPED") return;
    const message = error instanceof Error ? error.message : String(error);
    runtime.state = "RECOVERING";
    runtime.errorReason = message;
    runtime.retryNotBefore = Math.max(runtime.retryNotBefore, this.recoveryDelay(error));
    try {
      await this.repository.saveCursorAndBars(
        runtime.source, runtime.symbol, this.cursor(runtime, "RECOVERING"), [],
      );
    } catch (persistenceError) {
      const combinedMessage = `${message}; failed to persist RECOVERING cursor: ${String(persistenceError)}`;
      runtime.errorReason = combinedMessage;
      throw new AggregateError([error, persistenceError], combinedMessage);
    }
  }

  private recordBackgroundFailure(runtime: SymbolRuntime, error: unknown): void {
    if (runtime.runId !== this.runId || runtime.state === "STOPPED") return;
    if (error instanceof CandleConsumerError) {
      runtime.consumerError = error.message;
      return;
    }
    runtime.state = "RECOVERING";
    const message = runtime.errorReason ?? (error instanceof Error ? error.message : String(error));
    runtime.errorReason = `Background close failed: ${message}`;
    runtime.retryNotBefore = Math.max(runtime.retryNotBefore, this.recoveryDelay(error));
  }

  private async recoverInline(runtime: SymbolRuntime, reason: string, from: number): Promise<void> {
    runtime.state = "RECOVERING";
    runtime.errorReason = reason;
    runtime.recoveryCount += 1;
    this.retainRecoveryFrom(runtime, from);
    const transition = ++runtime.transition;
    if (this.now() < runtime.retryNotBefore) return;
    await this.restore(runtime, from, false, transition);
  }

  private async recoverScheduled(runtime: SymbolRuntime): Promise<void> {
    if (runtime.state !== "RECOVERING" || this.now() < runtime.retryNotBefore
      || runtime.recoveryScheduled || runtime.pending.size > 0) return;
    runtime.recoveryScheduled = true;
    runtime.retryNotBefore = this.now() + this.recoveryBackoffMs;
    runtime.recoveryCount += 1;
    const transition = ++runtime.transition;
    const from = runtime.recoveryFrom ?? (runtime.lastClosedTime === null ? null : runtime.lastClosedTime + 1);
    try {
      await this.enqueue(runtime, () => this.restore(runtime, from, false, transition));
    } finally {
      runtime.recoveryScheduled = false;
    }
  }

  private async synchronize(runtime: SymbolRuntime): Promise<void> {
    await this.enqueue(runtime, async () => {
      try {
        await this.synchronizeInline(runtime);
      } catch (error) {
        if (error instanceof CandleConsumerError) throw error;
        await this.fail(runtime, error);
        throw error;
      }
    });
  }

  private async synchronizeInline(runtime: SymbolRuntime): Promise<void> {
    if (runtime.state !== "LIVE_STREAMING") return;
    this.assertActive(runtime);
    const due = runtime.aggregator.closeDue(this.now());
    const dueOneMinute = due.filter(update => update.interval === "1m")
      .sort((left, right) => right.candle.closeTime - left.candle.closeTime)[0];
    const nextLastClosed = dueOneMinute?.candle.closeTime ?? runtime.lastClosedTime;

    const unverifiedDue = due.filter(update =>
      runtime.unverifiedInitial.get(update.interval)?.has(openTime(update.candle))
    );
    if (unverifiedDue.length > 0) {
      const from = Math.min(...unverifiedDue.map(update => openTime(update.candle)));
      runtime.state = "RECOVERING";
      runtime.errorReason = "Initial forming candle requires exact closed-bar REST parity";
      runtime.recoveryCount += 1;
      this.retainRecoveryFrom(runtime, from);
      const transition = ++runtime.transition;
      for (const update of due) runtime.forming.delete(update.interval);
      if (this.now() < runtime.retryNotBefore) return;
      await this.restore(runtime, from, false, transition);
      return;
    }

    let recoveryFrom: number | null = null;
    for (const interval of INTERVALS) {
      const latestStored = Math.max(-1, ...runtime.closed[interval].keys());
      const latestDue = Math.max(-1, ...due.filter(update => update.interval === interval)
        .map(update => openTime(update.candle)));
      const latest = Math.max(latestStored, latestDue);
      const expected = latestClosedOpen(this.now(), interval);
      if (latest < expected) {
        recoveryFrom = latest < 0 ? expected : latest + INTERVAL_MS[interval];
        break;
      }
    }

    if (recoveryFrom !== null) {
      runtime.state = "RECOVERING";
      runtime.errorReason = "Candle gap requires controlled REST recovery";
      runtime.recoveryCount += 1;
      this.retainRecoveryFrom(runtime, recoveryFrom);
      const transition = ++runtime.transition;
      await this.repository.saveCursorAndBars(runtime.source, runtime.symbol, {
        ...this.cursor(runtime, "RECOVERING"),
        lastClosedTime: nextLastClosed,
      }, due);
      this.assertActive(runtime);
      if (!this.transitionCurrent(runtime, transition)) return;
      for (const update of due) {
        runtime.closed[update.interval].set(openTime(update.candle), copyUpdate(update));
        runtime.forming.delete(update.interval);
      }
      this.updateLastClosed(runtime);
      await this.restore(runtime, recoveryFrom, false, transition);
      return;
    }

    if (due.length > 0) {
      const transition = runtime.transition;
      runtime.state = "RECOVERING";
      runtime.errorReason = "Persisting closed candles";
      await this.repository.saveCursorAndBars(runtime.source, runtime.symbol, {
        ...this.cursor(runtime, "LIVE_STREAMING", null),
        lastClosedTime: nextLastClosed,
      }, due);
      this.assertActive(runtime);
      if (!this.transitionCurrent(runtime, transition)) return;
      for (const update of due) {
        runtime.closed[update.interval].set(openTime(update.candle), copyUpdate(update));
        runtime.forming.delete(update.interval);
      }
      this.updateLastClosed(runtime);
      runtime.state = "LIVE_STREAMING";
      runtime.errorReason = null;
      if (runtime.lastClosedTime !== null) runtime.aggregator.prune(runtime.lastClosedTime);
      this.assertActive(runtime);
      await this.dispatchClosed(runtime, transition, due);
    }
  }

  private async dispatchClosed(runtime: SymbolRuntime, transition: number, due: CandleUpdate[]): Promise<void> {
    for (const update of due) {
      if (update.synthetic) continue;
      this.assertActive(runtime);
      if (!this.transitionCurrent(runtime, transition)) return;
      const listeners = [...this.listeners];
      const results = await Promise.allSettled(listeners.map(listener =>
        Promise.resolve().then(() => this.listenerContext.run(runtime, () => listener(copyUpdate(update))))
      ));
      this.assertActive(runtime);
      if (!this.transitionCurrent(runtime, transition)) return;
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failures.length > 0) {
        const succeeded = results.length - failures.length;
        const message = `Closed listener dispatch for ${update.symbol} ${update.interval} closeTime ${update.candle.closeTime}: `
          + `${failures.length} failed of ${results.length} listeners; ${succeeded} succeeded`;
        runtime.consumerError = message;
        throw new CandleConsumerError(message, failures.map(result => result.reason));
      }
    }
    runtime.consumerError = null;
  }

  private async restore(runtime: SymbolRuntime, recoveryFrom: number | null, initial: boolean, transition: number): Promise<void> {
    const acquired = await this.acquireRecovery(runtime, transition);
    if (!acquired) return;
    try {
      await this.restoreWithPermit(runtime, recoveryFrom, initial, transition);
    } finally {
      this.releaseRecovery();
    }
  }

  private async restoreWithPermit(runtime: SymbolRuntime, recoveryFrom: number | null, initial: boolean, transition: number): Promise<void> {
    let replayStarted = false;
    let replayLastTrade: AggregateTradeInput | null = null;
    let prefixCommitted = false;
    try {
      if (!this.transitionCurrent(runtime, transition)) return;
      this.assertActive(runtime);
      const nextClosed = emptyClosed();
      const now = this.now();
      const savedBars: CandleUpdate[] = [];

      for (const interval of INTERVALS) {
        const intervalMs = INTERVAL_MS[interval];
        const limit = this.historyLimits[interval];
        const latest = latestClosedOpen(now, interval);
        const first = latest - (limit - 1) * intervalMs;
        const loaded = await this.repository.loadBars(runtime.source, runtime.symbol, interval, limit);
        if (!this.transitionCurrent(runtime, transition)) return;
        const local = new Map<number, CandleUpdate>();
        const changedBars = new Map<number, CandleUpdate>();
        for (const update of loaded) {
          this.assertLocalUpdate(runtime, interval, update, now);
          local.set(openTime(update.candle), copyUpdate(update));
        }

        let fetchFrom: number | null = null;
        if (recoveryFrom !== null) {
          const affected = Math.floor(recoveryFrom / intervalMs) * intervalMs;
          if (affected <= latest) fetchFrom = Math.max(first, affected);
        }
        if (fetchFrom === null) {
          for (let open = first; open <= latest; open += intervalMs) {
            if (!local.has(open)) {
              fetchFrom = open;
              break;
            }
          }
        }

        let repaired = false;
        if (fetchFrom !== null) {
          const rest = await this.readConfirmedRange(
            runtime.symbol, interval, fetchFrom, latest + intervalMs - 1,
          );
          if (!this.transitionCurrent(runtime, transition)) return;
          const available = new Map(local);
          for (const [open, candle] of rest) {
            available.set(open, {
              symbol: runtime.symbol, interval, closed: true, synthetic: false, candle,
            });
          }
          for (let open = fetchFrom; open <= latest; open += intervalMs) {
            const localBar = local.get(open);
            const restBar = rest.get(open);
            let authoritative: CandleUpdate;
            if (restBar) {
              repaired ||= Boolean(localBar && !this.sameCandle(localBar.candle, restBar));
              authoritative = {
                symbol: runtime.symbol, interval, closed: true, synthetic: false, candle: copyCandle(restBar),
              };
            } else {
              authoritative = await this.proveEmpty(runtime.symbol, interval, open, available, now);
              repaired ||= Boolean(localBar && !localBar.synthetic);
              available.set(open, authoritative);
            }
            if (!localBar || localBar.synthetic !== authoritative.synthetic
              || !this.sameCandle(localBar.candle, authoritative.candle)) {
              changedBars.set(open, copyUpdate(authoritative));
            }
            local.set(open, authoritative);
          }
        } else {
          const localBar = local.get(latest)!;
          const seam = await this.readConfirmedRange(
            runtime.symbol, interval, latest, latest + intervalMs - 1,
          );
          if (!this.transitionCurrent(runtime, transition)) return;
          const restBar = seam.get(latest);
          const available = new Map(local);
          let authoritative: CandleUpdate;
          if (restBar) {
            repaired = !this.sameCandle(localBar.candle, restBar);
            authoritative = {
              symbol: runtime.symbol, interval, closed: true, synthetic: false, candle: copyCandle(restBar),
            };
          } else {
            repaired = !localBar.synthetic;
            authoritative = await this.proveEmpty(runtime.symbol, interval, latest, available, now);
          }
          if (localBar.synthetic !== authoritative.synthetic
            || !this.sameCandle(localBar.candle, authoritative.candle)) {
            changedBars.set(latest, copyUpdate(authoritative));
          }
          local.set(latest, authoritative);
        }

        if (repaired) {
          const verifyFrom = fetchFrom ?? latest;
          const verification = await this.readConfirmedRange(
            runtime.symbol, interval, verifyFrom, latest + intervalMs - 1,
          );
          if (!this.transitionCurrent(runtime, transition)) return;
          for (let open = verifyFrom; open <= latest; open += intervalMs) {
            const localBar = local.get(open);
            const restBar = verification.get(open);
            if (!localBar || (localBar.synthetic ? Boolean(restBar)
              : !restBar || !this.sameCandle(localBar.candle, restBar))) {
              throw new Error(`Authoritative candle verification failed at ${runtime.symbol} ${interval} ${open}`);
            }
          }
        }

        const ordered = [...local.values()]
          .filter(update => openTime(update.candle) >= first && openTime(update.candle) <= latest)
          .sort((left, right) => left.candle.time - right.candle.time);
        if (ordered.length !== limit) {
          throw new Error(`Incomplete ${interval} history for ${runtime.symbol}: ${ordered.length}/${limit}`);
        }
        ordered.forEach((update, index) => {
          if (openTime(update.candle) !== first + index * intervalMs) {
            throw new Error(`Candle gap remains at ${runtime.symbol} ${interval} ${first + index * intervalMs}`);
          }
        });
        nextClosed[interval] = new Map(ordered.map(update => [openTime(update.candle), update]));
        savedBars.push(...[...changedBars.values()]
          .sort((left, right) => left.candle.time - right.candle.time));
        this.assertActive(runtime);
        if (!this.transitionCurrent(runtime, transition)) return;
      }

      runtime.closed = nextClosed;
      const resetOverflow = runtime.overflowRecovery;
      const formingParity = initial || resetOverflow;
      if (formingParity) {
        runtime.aggregator = new CandleAggregator(runtime.source, runtime.sourceGeneration);
        runtime.forming.clear();
        runtime.lastTrade = null;
        if (resetOverflow) runtime.buffered = [];
        runtime.overflowRecovery = false;
      }
      this.updateLastClosed(runtime);
      for (const interval of INTERVALS) {
        const forming = runtime.forming.get(interval);
        const latestClosed = Math.max(-1, ...runtime.closed[interval].keys());
        if (forming && openTime(forming) <= latestClosed) runtime.forming.delete(interval);
      }
      const replay = (trades: AggregateTradeInput[]) => {
        for (const trade of trades) {
          if (trade.source !== runtime.source || trade.sourceGeneration !== runtime.sourceGeneration) {
            throw new Error("Buffered trade source or generation changed during recovery");
          }
          if (runtime.lastTrade && trade.eventTime < runtime.lastTrade.eventTime) {
            throw new Error("Trade event time regressed during buffered replay");
          }
          if (runtime.lastClosedTime !== null && trade.tradeTime <= runtime.lastClosedTime) continue;
          const updates = runtime.aggregator.apply(trade);
          runtime.lastTrade = { ...trade };
          for (const update of updates) {
            runtime.forming.set(update.interval, copyCandle(update.candle));
            if (formingParity) {
              const markers = runtime.unverifiedInitial.get(update.interval) ?? new Set<number>();
              markers.add(openTime(update.candle));
              runtime.unverifiedInitial.set(update.interval, markers);
            }
          }
        }
      };
      const buffered = [...runtime.buffered].sort((left, right) =>
        left.tradeTime - right.tradeTime || left.aggregateTradeId - right.aggregateTradeId
      );
      replayStarted = true;
      replayLastTrade = runtime.lastTrade ? { ...runtime.lastTrade } : null;
      replay(buffered);

      let verificationFrom: number | null = null;
      for (const interval of INTERVALS) {
        const latest = latestClosedOpen(now, interval);
        for (const open of runtime.unverifiedInitial.get(interval) ?? []) {
          if (open <= latest) verificationFrom = Math.min(verificationFrom ?? open, open);
        }
      }
      runtime.lastReconciledTime = now;
      if (verificationFrom !== null) {
        runtime.state = "RECOVERING";
        runtime.errorReason = "Initial forming candle requires exact closed-bar REST parity";
      }
      await this.repository.saveCursorAndBars(
        runtime.source,
        runtime.symbol,
        this.cursor(runtime, verificationFrom === null ? "LIVE_STREAMING" : "RECOVERING",
          verificationFrom === null ? null : runtime.errorReason),
        savedBars,
      );
      if (!this.transitionCurrent(runtime, transition)) return;
      this.assertActive(runtime);
      for (const interval of INTERVALS) {
        const markers = runtime.unverifiedInitial.get(interval);
        if (!markers) continue;
        const latest = latestClosedOpen(now, interval);
        for (const open of markers) if (open <= latest) markers.delete(open);
        if (markers.size === 0) runtime.unverifiedInitial.delete(interval);
      }
      runtime.buffered.splice(0, buffered.length);
      prefixCommitted = true;
      if (runtime.lastClosedTime !== null) runtime.aggregator.prune(runtime.lastClosedTime);
      if (runtime.overflowRecovery) {
        runtime.state = "RECOVERING";
        runtime.recoveryCount += 1;
        const nextTransition = ++runtime.transition;
        if (this.now() < runtime.retryNotBefore) return;
        await this.restoreWithPermit(runtime, runtime.recoveryFrom, false, nextTransition);
        return;
      }
      runtime.recoveryFrom = null;
      if (verificationFrom !== null) {
        runtime.recoveryCount += 1;
        this.retainRecoveryFrom(runtime, verificationFrom);
        const nextTransition = ++runtime.transition;
        if (this.now() < runtime.retryNotBefore) return;
        await this.restoreWithPermit(runtime, verificationFrom, false, nextTransition);
        return;
      }
      while (runtime.buffered.length > 0) {
        const residual = [...runtime.buffered].sort((left, right) =>
          left.tradeTime - right.tradeTime || left.aggregateTradeId - right.aggregateTradeId
        );
        replay(residual);
        runtime.buffered.splice(0, residual.length);
      }
      runtime.state = "LIVE_STREAMING";
      runtime.errorReason = null;
    } catch (error) {
      if (replayStarted && !prefixCommitted) runtime.lastTrade = replayLastTrade;
      if (this.transitionCurrent(runtime, transition)) await this.fail(runtime, error);
      throw error;
    }
  }

  private async proveEmpty(
    symbol: string,
    interval: CandleInterval,
    open: number,
    available: Map<number, CandleUpdate>,
    now: number,
  ): Promise<CandleUpdate> {
    const intervalMs = INTERVAL_MS[interval];
    const exact = await this.readConfirmedRange(symbol, interval, open, open + intervalMs - 1);
    if (exact.size > 0) throw new Error(`Empty interval proof failed at ${symbol} ${interval} ${open}`);
    const previous = [...available.values()]
      .filter(update => !update.synthetic && openTime(update.candle) < open)
      .sort((left, right) => right.candle.time - left.candle.time)[0];
    const next = [...available.values()]
      .filter(update => !update.synthetic && openTime(update.candle) > open)
      .sort((left, right) => left.candle.time - right.candle.time)[0];
    if (!previous || !next) throw new Error(`Unconfirmed empty interval at ${symbol} ${interval} ${open}`);

    const previousOpen = openTime(previous.candle);
    const nextOpen = openTime(next.candle);
    const [previousProof, nextProof] = await Promise.all([
      this.readConfirmedRange(symbol, interval, previousOpen, previousOpen + intervalMs - 1),
      this.readConfirmedRange(symbol, interval, nextOpen, nextOpen + intervalMs - 1),
    ]);
    const previousRest = previousProof.get(previousOpen);
    const nextRest = nextProof.get(nextOpen);
    if (!previousRest || !nextRest || nextRest.closeTime >= now
      || !this.sameCandle(previous.candle, previousRest) || !this.sameCandle(next.candle, nextRest)) {
      throw new Error(`Empty interval neighbors are invalid at ${symbol} ${interval} ${open}`);
    }
    return {
      symbol,
      interval,
      closed: true,
      synthetic: true,
      candle: {
        time: open / 1000,
        closeTime: open + intervalMs - 1,
        open: previousRest.close,
        high: previousRest.close,
        low: previousRest.close,
        close: previousRest.close,
        volume: 0,
      },
    };
  }

  private async readConfirmedRange(
    symbol: string,
    interval: CandleInterval,
    startTime: number,
    endTime: number,
  ): Promise<Map<number, Candle>> {
    const rows = await this.client.getCandlesRange(symbol, interval, startTime, endTime);
    if (!Array.isArray(rows)) throw new Error(`Invalid REST candle range for ${symbol}`);
    const result = new Map<number, Candle>();
    for (const candle of rows) {
      const open = openTime(candle);
      if (!Number.isSafeInteger(open) || open < startTime || open > endTime
        || open % INTERVAL_MS[interval] !== 0 || candle.closeTime !== open + INTERVAL_MS[interval] - 1
        || ![candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite)
        || candle.open <= 0 || candle.high <= 0 || candle.low <= 0 || candle.close <= 0 || candle.volume < 0
        || candle.high < Math.max(candle.open, candle.close) || candle.low > Math.min(candle.open, candle.close)) {
        throw new Error(`Invalid REST candle at ${symbol} ${interval} ${open}`);
      }
      if (candle.closeTime > endTime || candle.closeTime >= this.now()) continue;
      const previous = result.get(open);
      if (previous && !this.sameCandle(previous, candle)) {
        throw new Error(`Conflicting REST candle at ${symbol} ${interval} ${open}`);
      }
      result.set(open, copyCandle(candle));
    }
    return result;
  }

  private assertLocalUpdate(runtime: SymbolRuntime, interval: CandleInterval, update: CandleUpdate, now: number): void {
    const open = openTime(update.candle);
    if (!update.closed || update.symbol !== runtime.symbol || update.interval !== interval
      || !Number.isSafeInteger(open) || open % INTERVAL_MS[interval] !== 0
      || update.candle.closeTime !== open + INTERVAL_MS[interval] - 1 || update.candle.closeTime >= now) {
      throw new Error(`Invalid durable candle at ${runtime.symbol} ${interval} ${open}`);
    }
  }

  private sameCandle(local: Candle, rest: Candle): boolean {
    if (local.time !== rest.time || local.closeTime !== rest.closeTime) return false;
    return (["open", "high", "low", "close", "volume"] as const).every(field =>
      Math.abs(local[field] - rest[field]) <= this.comparisonTolerance * Math.max(1, Math.abs(rest[field]))
    );
  }

  private updateLastClosed(runtime: SymbolRuntime): void {
    const latest = [...runtime.closed["1m"].values()]
      .sort((left, right) => right.candle.time - left.candle.time)[0];
    runtime.lastClosedTime = latest?.candle.closeTime ?? null;
  }
}
