import {
  mysqlTable,
  bigint,
  varchar,
  text,
  longtext,
  timestamp,
  int,
  double,
  decimal,
  boolean,
  index,
  uniqueIndex,
} from "drizzle-orm/mysql-core";

export const simulationAccounts = mysqlTable("simulation_accounts", {
  id: int("id").primaryKey().default(1),
  initialBalance: double("initial_balance").notNull().default(100000),
  cash: double("cash").notNull().default(100000),
  realizedPnl: double("realized_pnl").notNull().default(0),
  dayStartEquity: double("day_start_equity").notNull().default(100000),
  dayKey: varchar("day_key", { length: 16 }).notNull().default(""),
  dailyLockDay: varchar("daily_lock_day", { length: 16 }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const tradingSettings = mysqlTable("trading_settings", {
  id: int("id").primaryKey().default(1),
  executionMode: varchar("execution_mode", { length: 16 }).notNull().default("PAPER"),
  strategyMode: varchar("strategy_mode", { length: 16 }).notNull().default("SWING"),
  momentumEnabled: boolean("momentum_enabled").notNull().default(false),
  autoTrade: boolean("auto_trade").notNull().default(false),
  riskPerTradePct: double("risk_per_trade_pct").notNull().default(0.35),
  marginPerTradePct: double("margin_per_trade_pct").notNull().default(2),
  maxPositions: int("max_positions").notNull().default(4),
  totalMarginCapPct: double("total_margin_cap_pct").notNull().default(8),
  dailyLossLimitPct: double("daily_loss_limit_pct").notNull().default(2),
  leverageMode: varchar("leverage_mode", { length: 24 }).notNull().default("SYMBOL_MAX"),
  fixedLeverage: int("fixed_leverage").notNull().default(20),
  takerFeeBps: double("taker_fee_bps").notNull().default(5),
  slippageBps: double("slippage_bps").notNull().default(2),
  minQuoteVolume: double("min_quote_volume").notNull().default(25000000),
  maxSpreadBps: double("max_spread_bps").notNull().default(3),
  atrBaselineDays: int("atr_baseline_days").notNull().default(7),
  atrBaselineMinSamples: int("atr_baseline_min_samples").notNull().default(2016),
  atrHighPercentile: double("atr_high_percentile").notNull().default(90),
  atrExtremePercentile: double("atr_extreme_percentile").notNull().default(99),
  tickHighSigma: double("tick_high_sigma").notNull().default(3),
  tickExtremeSigma: double("tick_extreme_sigma").notNull().default(5),
  minTickVolatility: double("min_tick_volatility").notNull().default(0.0001),
  highVolatilityConfirmations: int("high_volatility_confirmations").notNull().default(2),
  stableRecoverySeconds: int("stable_recovery_seconds").notNull().default(180),
  normalScanIntervalSeconds: int("normal_scan_interval_seconds").notNull().default(45),
  highRiskCheckIntervalSeconds: int("high_risk_check_interval_seconds").notNull().default(10),
  highVolatilityRiskMultiplier: double("high_volatility_risk_multiplier").notNull().default(0.5),
  portfolioStopRiskPct: double("portfolio_stop_risk_pct").notNull().default(1),
  correlatedDirectionRiskPct: double("correlated_direction_risk_pct").notNull().default(0.5),
  correlationThreshold: double("correlation_threshold").notNull().default(0.8),
  correlationWindow: int("correlation_window").notNull().default(60),
  maxSignalAgeSeconds: int("max_signal_age_seconds").notNull().default(15),
  bookStaleSeconds: int("book_stale_seconds").notNull().default(5),
  candleStaleSeconds: int("candle_stale_seconds").notNull().default(90),
  spreadBaselineMinSamples: int("spread_baseline_min_samples").notNull().default(120),
  universeSize: int("universe_size").notNull().default(100),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const liveControls = mysqlTable("live_controls", {
  id: int("id").primaryKey().default(1),
  armed: boolean("armed").notNull().default(false),
  emergencyGeneration: int("emergency_generation").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const binanceCredentials = mysqlTable("binance_credentials", {
  id: int("id").primaryKey().default(1),
  exchange: varchar("exchange", { length: 16 }).notNull().default("BINANCE"),
  environment: varchar("environment", { length: 16 }).notNull().default("MAINNET"),
  ciphertext: text("ciphertext").notNull(),
  iv: varchar("iv", { length: 32 }).notNull(),
  tag: varchar("tag", { length: 32 }).notNull(),
  keyVersion: int("key_version").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const positions = mysqlTable("positions", {
  id: varchar("id", { length: 36 }).primaryKey(),
  signalId: varchar("signal_id", { length: 160 }),
  strategyType: varchar("strategy_type", { length: 16 }).notNull().default("SWING"),
  breakoutPrice: double("breakout_price"),
  exitPending: boolean("exit_pending").notNull().default(false),
  exitReason: varchar("exit_reason", { length: 64 }),
  exitClaimId: varchar("exit_claim_id", { length: 36 }),
  exitClaimedAt: timestamp("exit_claimed_at", { fsp: 3 }),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  side: varchar("side", { length: 8 }).notNull(),
  status: varchar("status", { length: 12 }).notNull().default("OPEN"),
  initialQty: double("initial_qty").notNull(),
  qty: double("qty").notNull(),
  entryPrice: double("entry_price").notNull(),
  stopPrice: double("stop_price").notNull(),
  targetPrice: double("target_price").notNull(),
  liquidationPrice: double("liquidation_price").notNull(),
  leverage: int("leverage").notNull(),
  margin: double("margin").notNull(),
  fees: double("fees").notNull().default(0),
  fundingPnl: double("funding_pnl").notNull().default(0),
  realizedPnl: double("realized_pnl").notNull().default(0),
  maxFavorableR: double("max_favorable_r").notNull().default(0),
  initialRisk: double("initial_risk").notNull(),
  openedAt: timestamp("opened_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
  closedAt: timestamp("closed_at"),
}, (table) => ({
  statusIdx: index("positions_status_idx").on(table.status),
  signalUnique: uniqueIndex("positions_signal_unique").on(table.signalId),
}));

export const volatilityStates = mysqlTable("volatility_states", {
  symbol: varchar("symbol", { length: 24 }).primaryKey(),
  mode: varchar("mode", { length: 8 }).notNull().default("NORMAL"),
  confirmationCount: int("confirmation_count").notNull().default(0),
  stableSince: bigint("stable_since", { mode: "number" }),
  atrQuantile: double("atr_quantile"),
  tickSigma: double("tick_sigma"),
  spreadRatio: double("spread_ratio"),
  lastDataAt: bigint("last_data_at", { mode: "number" }).notNull(),
  version: int("version").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const momentumFrames = mysqlTable("momentum_frames", {
  symbol: varchar("symbol", { length: 24 }).primaryKey(),
  eventTime: bigint("event_time", { mode: "number" }).notNull(),
  receivedTime: bigint("received_time", { mode: "number" }).notNull(),
  sequence: bigint("sequence", { mode: "number" }).notNull(),
  generation: bigint("generation", { mode: "number" }).notNull(),
  quality: varchar("quality", { length: 32 }).notNull(),
  configHash: varchar("config_hash", { length: 64 }).notNull(),
  markPrice: double("mark_price"),
  microprice: double("microprice"),
  spreadBps: double("spread_bps"),
  depthImbalance: double("depth_imbalance"),
  aggressiveBuyVolume: double("aggressive_buy_volume").notNull(),
  aggressiveSellVolume: double("aggressive_sell_volume").notNull(),
  shortReturn: double("short_return"),
  burstZ: double("burst_z"),
  realizedVolatility: double("realized_volatility"),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
});

export const executionOrders = mysqlTable("execution_orders", {
  id: varchar("id", { length: 36 }).primaryKey(),
  positionId: varchar("position_id", { length: 36 }).notNull(),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  side: varchar("side", { length: 8 }).notNull(),
  purpose: varchar("purpose", { length: 32 }).notNull(),
  qty: double("qty").notNull(),
  price: double("price").notNull(),
  fee: double("fee").notNull(),
  status: varchar("status", { length: 16 }).notNull().default("FILLED"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({ positionIdx: index("orders_position_idx").on(table.positionId) }));

export const executionIntents = mysqlTable("execution_intents", {
  id: varchar("id", { length: 36 }).primaryKey(),
  status: varchar("status", { length: 24 }).notNull().default("PENDING_SEND"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
}, (table) => ({ statusIdx: index("execution_intents_status_idx").on(table.status) }));

export const fundingSettlements = mysqlTable("funding_settlements", {
  id: varchar("id", { length: 36 }).primaryKey(),
  positionId: varchar("position_id", { length: 36 }).notNull(),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  fundingTime: bigint("funding_time", { mode: "number" }).notNull(),
  rate: double("rate").notNull(),
  notional: double("notional").notNull(),
  amount: double("amount").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  positionFundingUnique: uniqueIndex("funding_position_time_unique").on(table.positionId, table.fundingTime),
  symbolTimeIdx: index("funding_symbol_time_idx").on(table.symbol, table.fundingTime),
}));

export const closedTrades = mysqlTable("closed_trades", {
  id: varchar("id", { length: 36 }).primaryKey(),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  side: varchar("side", { length: 8 }).notNull(),
  qty: double("qty").notNull(),
  entryPrice: double("entry_price").notNull(),
  exitPrice: double("exit_price").notNull(),
  pnl: double("pnl").notNull(),
  returnPct: double("return_pct").notNull(),
  fees: double("fees").notNull(),
  fundingPnl: double("funding_pnl").notNull().default(0),
  holdingMinutes: double("holding_minutes").notNull(),
  exitReason: varchar("exit_reason", { length: 64 }).notNull(),
  openedAt: timestamp("opened_at").notNull(),
  closedAt: timestamp("closed_at").notNull().defaultNow(),
}, (table) => ({ closedIdx: index("trades_closed_idx").on(table.closedAt) }));

export const systemEvents = mysqlTable("system_events", {
  id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
  level: varchar("level", { length: 12 }).notNull(),
  category: varchar("category", { length: 32 }).notNull(),
  symbol: varchar("symbol", { length: 24 }),
  message: text("message").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({ createdIdx: index("events_created_idx").on(table.createdAt) }));

export const equitySnapshots = mysqlTable("equity_snapshots", {
  id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
  equity: double("equity").notNull(),
  cash: double("cash").notNull(),
  unrealized: double("unrealized").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const validationReports = mysqlTable("validation_reports", {
  id: varchar("id", { length: 36 }).primaryKey(),
  symbolsJson: text("symbols_json").notNull(),
  timeframe: varchar("timeframe", { length: 8 }).notNull(),
  bars: int("bars").notNull(),
  reportJson: longtext("report_json").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({ createdIdx: index("validation_reports_created_idx").on(table.createdAt) }));

export const backtestRuns = mysqlTable("backtest_runs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  timeframe: varchar("timeframe", { length: 8 }).notNull(),
  bars: int("bars").notNull(),
  resultJson: text("result_json").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

const money = (name: string) => decimal(name, { precision: 65, scale: 30 }).notNull();

export const liveIntents = mysqlTable("live_intents", {
  id: varchar("id", { length: 36 }).primaryKey(),
  signalId: varchar("signal_id", { length: 160 }).notNull(),
  strategyType: varchar("strategy_type", { length: 16 }).notNull().default("SWING"),
  manualCanary: boolean("manual_canary").notNull().default(false),
  breakoutPrice: decimal("breakout_price", { precision: 65, scale: 30 }),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  side: varchar("side", { length: 8 }).notNull(),
  positionSide: varchar("position_side", { length: 8 }),
  marginType: varchar("margin_type", { length: 16 }),
  entrySemantics: varchar("entry_semantics", { length: 16 }),
  status: varchar("status", { length: 24 }).notNull().default("PENDING_SEND"),
  quantity: money("quantity"),
  limitPrice: money("limit_price"),
  stopPrice: money("stop_price"),
  tickSize: decimal("tick_size", { precision: 65, scale: 30 }),
  liquidationPrice: money("liquidation_price"),
  liquidationPriceSource: varchar("liquidation_price_source", { length: 24 }).notNull().default("LEGACY_UNKNOWN"),
  leverage: int("leverage").notNull(),
  effectiveLeverage: int("effective_leverage"),
  notional: money("notional"),
  maintenanceBracket: int("maintenance_bracket"),
  maintMarginRatio: decimal("maint_margin_ratio", { precision: 65, scale: 30 }),
  cumMaintenance: decimal("cum_maintenance", { precision: 65, scale: 30 }),
  notionalCap: decimal("notional_cap", { precision: 65, scale: 30 }),
  notionalFloor: decimal("notional_floor", { precision: 65, scale: 30 }),
  initialLeverage: int("initial_leverage"),
  accountModeFingerprint: varchar("account_mode_fingerprint", { length: 64 }),
  compatibilityFrozen: boolean("compatibility_frozen").notNull().default(true),
  reservedMargin: money("reserved_margin"),
  reservedRisk: money("reserved_risk"),
  version: int("version").notNull().default(1),
  expiresAt: timestamp("expires_at", { fsp: 3 }).notNull(),
  leaseOwner: varchar("lease_owner", { length: 80 }),
  leaseExpiresAt: timestamp("lease_expires_at", { fsp: 3 }),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  signalUnique: uniqueIndex("live_intents_signal_unique").on(table.signalId),
  statusIdx: index("live_intents_status_idx").on(table.status),
  leaseIdx: index("live_intents_lease_idx").on(table.leaseExpiresAt),
}));

export const liveOrders = mysqlTable("live_orders", {
  id: varchar("id", { length: 36 }).primaryKey(),
  intentId: varchar("intent_id", { length: 36 }).notNull(),
  clientOrderId: varchar("client_order_id", { length: 64 }).notNull(),
  exchangeOrderId: varchar("exchange_order_id", { length: 64 }),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  side: varchar("side", { length: 8 }).notNull(),
  positionSide: varchar("position_side", { length: 8 }),
  marginType: varchar("margin_type", { length: 16 }),
  entrySemantics: varchar("entry_semantics", { length: 16 }),
  type: varchar("type", { length: 24 }).notNull(),
  status: varchar("status", { length: 24 }).notNull(),
  price: money("price"),
  maxEntryPrice: decimal("max_entry_price", { precision: 65, scale: 30 }),
  originalQuantity: money("original_quantity"),
  executedQuantity: money("executed_quantity"),
  reduceOnly: boolean("reduce_only").notNull().default(false),
  effectiveLeverage: int("effective_leverage"),
  maintenanceBracket: int("maintenance_bracket"),
  maintMarginRatio: decimal("maint_margin_ratio", { precision: 65, scale: 30 }),
  cumMaintenance: decimal("cum_maintenance", { precision: 65, scale: 30 }),
  notionalCap: decimal("notional_cap", { precision: 65, scale: 30 }),
  notionalFloor: decimal("notional_floor", { precision: 65, scale: 30 }),
  initialLeverage: int("initial_leverage"),
  liquidationPriceSource: varchar("liquidation_price_source", { length: 24 }).notNull().default("LEGACY_UNKNOWN"),
  accountModeFingerprint: varchar("account_mode_fingerprint", { length: 64 }),
  compatibilityFrozen: boolean("compatibility_frozen").notNull().default(true),
  admissionGeneration: int("admission_generation"),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  clientOrderUnique: uniqueIndex("live_orders_client_order_unique").on(table.clientOrderId),
  exchangeOrderUnique: uniqueIndex("live_orders_exchange_order_unique").on(table.symbol, table.exchangeOrderId),
  intentIdx: index("live_orders_intent_idx").on(table.intentId),
  statusIdx: index("live_orders_status_idx").on(table.status),
}));

export const liveFills = mysqlTable("live_fills", {
  id: varchar("id", { length: 36 }).primaryKey(),
  orderId: varchar("order_id", { length: 36 }).notNull(),
  exchangeTradeId: varchar("exchange_trade_id", { length: 64 }).notNull(),
  exchangeOrderId: varchar("exchange_order_id", { length: 64 }).notNull(),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  side: varchar("side", { length: 8 }).notNull(),
  price: money("price"),
  quantity: money("quantity"),
  quoteQuantity: money("quote_quantity"),
  commission: money("commission"),
  commissionAsset: varchar("commission_asset", { length: 12 }).notNull(),
  realizedPnl: money("realized_pnl"),
  isMaker: boolean("is_maker").notNull().default(false),
  executedAt: timestamp("executed_at", { fsp: 3 }).notNull(),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull().defaultNow(),
}, (table) => ({
  tradeUnique: uniqueIndex("live_fills_trade_unique").on(table.symbol, table.exchangeTradeId),
  orderIdx: index("live_fills_order_idx").on(table.orderId),
  exchangeOrderIdx: index("live_fills_exchange_order_idx").on(table.exchangeOrderId),
}));

export const livePositions = mysqlTable("live_positions", {
  id: varchar("id", { length: 36 }).primaryKey(),
  signalId: varchar("signal_id", { length: 160 }),
  strategyType: varchar("strategy_type", { length: 16 }).notNull().default("SWING"),
  breakoutPrice: decimal("breakout_price", { precision: 65, scale: 30 }),
  exitPending: boolean("exit_pending").notNull().default(false),
  exitReason: varchar("exit_reason", { length: 64 }),
  exitClaimId: varchar("exit_claim_id", { length: 36 }),
  exitClaimedAt: timestamp("exit_claimed_at", { fsp: 3 }),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  side: varchar("side", { length: 8 }).notNull(),
  positionSide: varchar("position_side", { length: 8 }),
  marginType: varchar("margin_type", { length: 16 }),
  entrySemantics: varchar("entry_semantics", { length: 16 }),
  status: varchar("status", { length: 16 }).notNull().default("OPEN"),
  initialQuantity: money("initial_quantity"),
  quantity: money("quantity"),
  entryPrice: money("entry_price"),
  initialStopPrice: decimal("initial_stop_price", { precision: 65, scale: 30 }),
  markPrice: money("mark_price"),
  liquidationPrice: money("liquidation_price"),
  liquidationPriceSource: varchar("liquidation_price_source", { length: 24 }).notNull().default("LEGACY_UNKNOWN"),
  isolatedWallet: money("isolated_wallet"),
  leverage: money("leverage"),
  effectiveLeverage: int("effective_leverage"),
  maintenanceBracket: int("maintenance_bracket").notNull(),
  maintMarginRatio: money("maint_margin_ratio"),
  cumMaintenance: money("cum_maintenance"),
  accountModeFingerprint: varchar("account_mode_fingerprint", { length: 64 }),
  compatibilityFrozen: boolean("compatibility_frozen").notNull().default(true),
  openedAt: timestamp("opened_at", { fsp: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
  closedAt: timestamp("closed_at", { fsp: 3 }),
}, (table) => ({
  symbolStatusIdx: index("live_positions_symbol_status_idx").on(table.symbol, table.status),
}));

export const liveAccountSnapshots = mysqlTable("live_account_snapshots", {
  id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
  asset: varchar("asset", { length: 12 }).notNull(),
  walletBalance: money("wallet_balance"),
  availableBalance: money("available_balance"),
  crossWalletBalance: money("cross_wallet_balance"),
  observedAt: timestamp("observed_at", { fsp: 3 }).notNull(),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull().defaultNow(),
}, (table) => ({
  assetObservedIdx: index("live_account_asset_observed_idx").on(table.asset, table.observedAt),
}));

export const liveDailyRisk = mysqlTable("live_daily_risk", {
  dayKey: varchar("day_key", { length: 10 }).primaryKey(),
  dayStartEquity: money("day_start_equity"),
  dailyLocked: boolean("daily_locked").notNull().default(false),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
});

export const liveLedgerEntries = mysqlTable("live_ledger_entries", {
  id: varchar("id", { length: 36 }).primaryKey(),
  exchangeTransactionId: varchar("exchange_transaction_id", { length: 64 }).notNull(),
  symbol: varchar("symbol", { length: 24 }),
  asset: varchar("asset", { length: 12 }).notNull(),
  entryType: varchar("entry_type", { length: 32 }).notNull(),
  amount: money("amount"),
  occurredAt: timestamp("occurred_at", { fsp: 3 }).notNull(),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull().defaultNow(),
}, (table) => ({
  transactionUnique: uniqueIndex("live_ledger_transaction_unique").on(table.exchangeTransactionId),
  occurredIdx: index("live_ledger_occurred_idx").on(table.occurredAt),
}));

export const liveAccountingCursors = mysqlTable("live_accounting_cursors", {
  scope: varchar("scope", { length: 128 }).primaryKey(),
  cursor: varchar("cursor", { length: 64 }).notNull(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
});

export const reconciliationIssues = mysqlTable("reconciliation_issues", {
  id: varchar("id", { length: 36 }).primaryKey(),
  category: varchar("category", { length: 32 }).notNull(),
  severity: varchar("severity", { length: 16 }).notNull(),
  status: varchar("status", { length: 16 }).notNull().default("OPEN"),
  symbol: varchar("symbol", { length: 24 }),
  expectedValue: decimal("expected_value", { precision: 65, scale: 30 }),
  actualValue: decimal("actual_value", { precision: 65, scale: 30 }),
  message: text("message").notNull(),
  detectedAt: timestamp("detected_at", { fsp: 3 }).notNull(),
  resolvedAt: timestamp("resolved_at", { fsp: 3 }),
  issueKey: varchar("issue_key", { length: 64 }),
  occurrenceCount: int("occurrence_count").notNull().default(1),
  lastDetectedAt: timestamp("last_detected_at", { fsp: 3 }),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  statusSeverityIdx: index("reconciliation_status_severity_idx").on(table.status, table.severity),
  issueKeyUnique: uniqueIndex("reconciliation_issue_key_unique").on(table.issueKey),
}));

export const exchangeRateCooldowns = mysqlTable("exchange_rate_cooldowns", {
  source: varchar("source", { length: 16 }).primaryKey(),
  blockedUntil: bigint("blocked_until", { mode: "number" }).notNull(),
  reason: varchar("reason", { length: 128 }).notNull(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
});

export const marketBars = mysqlTable("market_bars", {
  source: varchar("source", { length: 16 }).notNull(),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  interval: varchar("interval", { length: 8 }).notNull(),
  openTime: bigint("open_time", { mode: "number" }).notNull(),
  closeTime: bigint("close_time", { mode: "number" }).notNull(),
  open: money("open"),
  high: money("high"),
  low: money("low"),
  close: money("close"),
  volume: money("volume"),
  marker: varchar("marker", { length: 32 }).notNull().default("TRADE"),
  createdAt: timestamp("created_at", { fsp: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  identityUnique: uniqueIndex("market_bars_identity_unique")
    .on(table.source, table.symbol, table.interval, table.openTime),
}));

export const marketRecoveryCursors = mysqlTable("market_recovery_cursors", {
  source: varchar("source", { length: 16 }).notNull(),
  symbol: varchar("symbol", { length: 24 }).notNull(),
  lastAggregateTradeId: bigint("last_aggregate_trade_id", { mode: "number" }),
  lastTradeTime: bigint("last_trade_time", { mode: "number" }),
  lastClosedTime: bigint("last_closed_time", { mode: "number" }),
  sourceGeneration: bigint("source_generation", { mode: "number" }).notNull().default(0),
  state: varchar("state", { length: 16 }).notNull().default("BOOTSTRAPPING"),
  errorReason: text("error_reason"),
  updatedAt: timestamp("updated_at", { fsp: 3 }).notNull().defaultNow().onUpdateNow(),
}, (table) => ({
  identityUnique: uniqueIndex("market_recovery_cursors_identity_unique").on(table.source, table.symbol),
}));
