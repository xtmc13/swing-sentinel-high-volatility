# Realtime Trade Aggregation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用 Binance aggTrade 本地实时聚合多周期 K 线，替换常规全池 REST 扫描，并以 LIVE_MAINNET 真实下单、原生止损、退出和对账链路完成最终验收。

**Architecture:** TypeScript `CandleService` 是唯一权威实时 K 线入口；`MarketMonitor` 接收 aggTrade/bookTicker/markPrice，聚合器生成 1M/5M/15M/1H/4H，数据库保存已收盘 bars 与恢复游标。共享限流层先阻断 418/429 重试风暴，随后策略、图表和持仓管理统一切换到本地行情；Rust 仅保留主网 MOMENTUM 候选。

**Tech Stack:** TypeScript、React、Hono/tRPC、Drizzle、MariaDB/MySQL、Vitest、Binance USDⓈ-M REST/WebSocket、现有 Rust MOMENTUM。

**Spec:** `docs/superpowers/specs/2026-11-06-realtime-trade-aggregation-design.md`

## Global Constraints

- 全部功能以 LIVE_MAINNET 真实交易链路为最终验收对象；PAPER 仅作辅助回归，不替代真实链路。
- 不自动长期开启自动交易，不修改币安账户配置；真实 canary 前必须重新确认 BTC、方向、限价、止损和批准数量，且资金满足最小数量/名义价值。
- 不取消白名单、TRADING、tick/step/minQty/minNotional、费用/滑点、armed、组合风险、私有 WS、对账或原生 STOP_MARKET。
- 普通 SWING 只使用已收盘 K 线；MOMENTUM 保持现有盘中候选、750ms TTL 和策略参数，不用未收盘高周期 bars 改写指标。
- 稳定运行时不做全池 K 线 REST；REST 只用于启动/补缺、受控行情对账及账户/订单操作。
- 订阅池始终是 eligible 扫描池与全部 OPEN PAPER/LIVE 持仓 symbol 的并集。
- Rust MOMENTUM 继续限定 MAINNET；TS 其他数据源必须拒绝其 frame/candidate，跨源评估禁止放行。
- 不新增依赖，不把凭据写入日志、文档或提交，不在 aggTrade 高频回调执行完整账户 REST 管理。

## Review Focus

- 无成交或迟到成交可能让恢复永远不结束或改写已收盘历史：Task 2/4 覆盖精确区间 REST 确认、`SYNTHETIC_EMPTY` 和不可确认时失败关闭。
- 持仓退出扫描池后失去实时保护：Task 5/7 覆盖订阅并集、池刷新和持仓结束后的退订。
- 高频事件导致重复开仓/平仓或账户 REST 放大：Task 6/7 覆盖信号去重、执行串行化、UNKNOWN 对账与轻量事件路径。
- 一个进程收到 418 而其他进程继续请求：Task 1/5 覆盖持久冷却、TS/Rust 共享和订单不重放。
- 本地 forming bar 被误作正式 SWING 信号或跨数据源混用：Task 2/6 覆盖 closed 标志、source+generation 和同一 closeTime 去重。

---

### Task 1: 全局限速与持久化 418/429 冷却

**Files:**
- Create: `api/services/binanceRequestBudget.ts`
- Create: `api/services/binanceRequestBudget.test.ts`
- Modify: `api/services/binance.ts`
- Modify: `api/live/binanceSigned.ts`
- Modify: `db/schema.ts`
- Create: `db/migrations/0017_realtime_rate_limit.sql`
- Modify: `rust-core/src/public_market.rs`
- Modify: `api/boot.ts`
- Test: `api/services/binance.test.ts`, `api/live/binanceSigned.test.ts`, `rust-core/tests/public_market.rs`

**Interfaces:**
- Produces: `BinanceRequestBudget.beforeRequest(source: DataSource, weight: number, now?: number): Promise<void>`；冷却未结束时抛出不带重试的 `BinanceCooldownError`。
- Produces: `recordResponse(source, status, headers, body?, now?): Promise<void>`；读取 `X-MBX-USED-WEIGHT*`、完整 `Retry-After` 和 418 banned-until。
- Produces: `getCooldown(source): Promise<{ blockedUntil: number; reason: string } | null>` 和仅绑定回环地址的 `GET /internal/binance/cooldown?source=...`；Rust 使用现有 HTTP 客户端读取，不新增 Rust 数据库依赖。
- Produces: 按 source 持久化的 `exchange_rate_cooldowns`；MAINNET/TESTNET 不共享封禁状态，但同一 source 的 TS/Rust 必须共享。

- [ ] **Step 1:** 写失败测试：429 Retry-After=120 必须完整等待；418 解析 banned-until；冷却后允许单个受控请求；公共、签名和 Rust 读取同一冷却；写订单在冷却中拒绝且 UNKNOWN 不重放。
- [ ] **Step 2:** 运行上述测试，确认当前公共客户端无冷却、签名客户端无 418 共享状态、Rust 无冷却检查而失败。
- [ ] **Step 3:** 实现迁移、共享预算和客户端接入；按端点权重保守排队，数据库只写冷却/封禁状态，不为每笔 aggTrade 写库。
- [ ] **Step 4:** 运行专用测试及数据库迁移测试，确认 418 后无后续请求；提交 `feat: add shared Binance rate-limit cooldown`。

### Task 2: 纯 aggTrade 多周期聚合器

**Files:**
- Create: `api/services/candleAggregator.ts`
- Create: `api/services/candleAggregator.test.ts`
- Modify: `contracts/trading.ts`

**Interfaces:**
- Produces: `AggregateTradeInput { source, sourceGeneration, symbol, aggregateTradeId, tradeTime, eventTime, price, quantity }`。
- Produces: `CandleInterval = "1m" | "5m" | "15m" | "1h" | "4h"` 和 `CandleUpdate { symbol, interval, candle, closed, synthetic }`。
- Produces: `new CandleAggregator(source: DataSource, sourceGeneration: number)`、`apply(trade: AggregateTradeInput): CandleUpdate[]`、`closeDue(now: number): CandleUpdate[]`；构造绑定当前数据源代际，所有周期直接消费同一笔成交，不通过低周期重复累计。
- Produces: UTC `openTime=floor(T/intervalMs)*intervalMs`、`closeTime=openTime+intervalMs-1`，并保持 Candle.time 秒、closeTime 毫秒。

- [ ] **Step 1:** 写失败测试：首笔 OHLCV、high/low/close/volume 更新、五个周期边界、跨 UTC 日、重复 ID、乱序/迟到、非法价格/数量/时间、旧 generation、wall-clock 收盘和已收盘不可变。
- [ ] **Step 2:** 运行 `npx vitest run api/services/candleAggregator.test.ts`，确认因聚合器不存在而失败。
- [ ] **Step 3:** 实现纯内存聚合和显式异常结果；不假设 aggTrade ID 跨 symbol 可比较或必然连续，不用未来成交修改已确认历史。
- [ ] **Step 4:** 重跑测试并确认全部通过；提交 `feat: aggregate realtime candles from trades`。

### Task 3: K 线与恢复游标持久化

**Files:**
- Create: `api/services/candleRepository.ts`
- Create: `api/services/candleRepository.integration.test.ts`
- Modify: `db/schema.ts`
- Create: `db/migrations/0018_realtime_candles.sql`

**Interfaces:**
- Consumes: Task 2 的 `CandleInterval`、`CandleUpdate` 和 source/generation。
- Produces: `loadBars(source,symbol,interval,limit)`、`saveClosedBars(source,symbol,interval,bars)`、`loadCursor(source,symbol)`、`saveCursorAndBars(...)`。
- Produces: `market_bars` 唯一键 `(source,symbol,interval,openTime)`，decimal OHLCV、bigint 毫秒和 `SYNTHETIC_EMPTY` 标记；`market_recovery_cursors` 唯一键 `(source,symbol)`。

- [ ] **Step 1:** 在独立测试库写失败测试：迁移、唯一键、幂等 upsert、decimal 往返、source/interval 隔离、游标与 bars 原子提交、重启读取和保留窗口。
- [ ] **Step 2:** 运行集成测试并确认因表和 repository 不存在而失败。
- [ ] **Step 3:** 实现 Drizzle schema、SQL 迁移和事务 repository；forming bars 不作为已确认历史持久化，清理至少保留 220 根 4H 与 7 天 5M ATR 窗口。
- [ ] **Step 4:** 重跑真实 MariaDB/MySQL 集成测试并确认回滚无半提交；提交 `feat: persist realtime candles and recovery cursors`。

### Task 4: CandleService 启动接缝、缺口恢复与对账

**Files:**
- Create: `api/services/candleService.ts`
- Create: `api/services/candleService.test.ts`
- Modify: `api/services/binance.ts`
- Modify: `api/services/binance.test.ts`

**Interfaces:**
- Consumes: Task 1 限流、Task 2 聚合器、Task 3 repository。
- Produces: `start(symbols,sourceGeneration): Promise<void>`、`stop()`、`ingest(trade)`、`getCandles(symbol,interval,limit): Promise<Candle[]>`、`onClosed(listener)`、`getHealth(symbol?)`。
- Produces: 状态 `BOOTSTRAPPING | LIVE_STREAMING | RECOVERING | STOPPED`；未就绪读取返回明确错误，不返回伪造完整历史。
- Produces: Binance 范围读取 `getCandlesRange(symbol,interval,startTime,endTime,limit?)`，所有请求经过 Task 1 预算。

- [ ] **Step 1:** 写失败测试：WS 先缓冲再 REST 补历史、接缝去重、恢复前禁止信号、范围补缺、重连、迟到成交、本地/REST 分歧、数据源切换和空区间终止条件。
- [ ] **Step 2:** 运行测试并确认当前客户端缺少范围读取及统一恢复服务。
- [ ] **Step 3:** 实现启动状态机和恢复队列；只有精确 REST 证明为空且前后接缝有效时生成 `SYNTHETIC_EMPTY`，否则保持 RECOVERING； forming bars 与 closed bars 明确分离。
- [ ] **Step 4:** 写历史窗口对照测试，按明确数值容差比较本地聚合与 REST K 线；分歧必须失败关闭。
- [ ] **Step 5:** 运行全部 CandleService/Binance 测试并确认恢复后无常规轮询；提交 `feat: add recoverable realtime candle service`。

### Task 5: MarketMonitor aggTrade 接入与持仓订阅并集

**Files:**
- Modify: `api/services/marketMonitor.ts`
- Modify: `api/services/marketMonitor.test.ts`
- Modify: `api/services/engine.ts`
- Modify: `api/services/engine.test.ts`
- Modify: `api/boot.ts`
- Modify: `api/live/productionServices.ts`

**Interfaces:**
- Consumes: Task 4 的 `ingest/getHealth`。
- Produces: MarketMonitor MARKET 流订阅 `aggTrade + markPrice@1s`，PUBLIC 保留 bookTicker；原始 `a/T/E/p/q` 完整传入 CandleService。
- Produces: `start(symbols)` 接收扫描池与 OPEN 持仓并集；池更新只移除不再需要且无未结退出事务的 symbol。
- Produces: 真实缺口/恢复计数、最后成交时间和恢复状态；无检测依据时 missedMessages 仍为 null。

- [ ] **Step 1:** 写失败测试：aggTrade 解析与代际隔离、连接分组数量、重连触发恢复、OPEN 持仓离开扫描池仍保留、平仓完成后退订、TESTNET 拒绝 Rust 候选。
- [ ] **Step 2:** 运行测试，确认当前 kline_1m-only 和扫描池-only 行为失败。
- [ ] **Step 3:** 接入 CandleService 生命周期并保留现有 book/mark 质量门；WS 故障不撤销原生止损，418 共享冷却期间不启动 REST 恢复风暴。
- [ ] **Step 4:** 运行 monitor/engine/boot 测试并提交 `feat: stream trades for monitored and open symbols`。

### Task 6: SWING、MOMENTUM、风控与手动扫描统一切换

**Files:**
- Modify: `api/services/opportunity.ts`
- Modify: `api/services/engine.ts`
- Modify: `api/services/executionCoordinator.ts`
- Modify: `api/services/paper.ts`
- Modify: `api/live/productionServices.ts`
- Modify: `api/tradingRouter.ts`
- Test: `api/services/engine.test.ts`, `api/services/strategy.test.ts`, `api/services/momentum.test.ts`, `api/services/executionCoordinator.test.ts`, `api/services/paper.integration.test.ts`, `api/live/livePreflight.test.ts`

**Interfaces:**
- Consumes: Task 4 `getCandles/onClosed/getHealth`。
- Produces: `analyzeMarket(market,settings,context,candleProvider)`，不再直接导入全局 binance。
- Produces: 5M closed 事件驱动 SWING；现有 signalId/TTL/stateVersion/sourceGeneration 继续作为最终门。
- Produces: 手动 scan 仅分析本地缓存并返回未就绪原因；MOMENTUM、ATR、相关性、衰竭和预检全部读取同一 CandleService。

- [ ] **Step 1:** 写失败测试：未收盘 5M 不开仓、同一 closeTime 只触发一次、收盘立即分析、MOMENTUM 盘中候选不变、缓存未就绪明确失败、稳定运行各路径零 K 线 REST。
- [ ] **Step 2:** 运行测试并确认当前 opportunity/候选/衰竭/预检仍有直接 REST 调用。
- [ ] **Step 3:** 逐路径注入 CandleService，保留所有风险参数与执行审批；删除常规 45 秒全池 REST 扫描，不把高频事件变成重复订单。
- [ ] **Step 4:** 运行上述测试及真实订单状态机回归，确认 LIVE 预检、armed 和最终批准未被绕过；提交 `feat: drive all strategies from local realtime candles`。

### Task 7: LIVE 实时止盈止损与衰竭退出

**Files:**
- Modify: `api/services/executionCoordinator.ts`
- Modify: `api/live/liveExecution.ts`
- Modify: `api/live/orderStateMachine.ts`
- Modify: `api/services/paper.ts`
- Test: `api/services/executionCoordinator.test.ts`, `api/live/liveExecution.management.test.ts`, `api/live/orderStateMachine.test.ts`, `api/services/paper.integration.test.ts`

**Interfaces:**
- Consumes: Task 5 实时 price/mark/book 事件、Task 6 本地 bars、现有私有账户 WS 持仓视图。
- Produces: 轻量 `onRiskPrice(symbol,price,eventTime,sourceGeneration)` 和 closed-bar 衰竭重估；不得逐笔调用完整 manage 或签名 REST。
- Produces: 实际退出仍经 ExecutionCoordinator/订单状态机，按 symbol+positionSide 串行去重并保留 UNKNOWN/CANCEL 语义。

- [ ] **Step 1:** 写失败测试：价格事件立即评估目标/移动止损、每帧反转退出不回归、收盘衰竭立即重估、重复事件只产生一个退出意图、断流不撤销 STOP_MARKET。
- [ ] **Step 2:** 运行测试并确认当前 NORMAL 20 秒轮询和衰竭定时路径不能满足实时要求。
- [ ] **Step 3:** 实现本地持仓视图上的轻量风险判断；原生止损创建/撤换 NEW 确认、失败 REDUCE 兜底和重启恢复保持不变。
- [ ] **Step 4:** 运行 PAPER/LIVE 管理、双向平仓、UNKNOWN 恢复测试；提交 `feat: react to live exits from realtime market events`。

### Task 8: 本地图表与实时健康展示

**Files:**
- Modify: `api/tradingRouter.ts`
- Modify: `contracts/trading.ts`
- Modify: `src/components/MarketChart.tsx`
- Modify: `src/components/MomentumExhaustion.tsx`
- Modify: `src/pages/Home.tsx`
- Modify: `src/pages/UniversePage.tsx`
- Test: `api/tradingRouter.test.ts`, `src/components/MarketChart.test.tsx`, `src/pages/Home.test.ts`, `src/pages/UniversePage.test.ts`

**Interfaces:**
- Consumes: Task 4 本地 bars/health 和 Task 6 本地扫描结果。
- Produces: `trading.candles` 只读 CandleService；响应区分 forming/closed，未就绪/RECOVERING 返回可见状态。
- Produces: 页面展示最后成交、最近收盘、恢复状态、418/429 cooldown 和 REST 对账结果；无数据时按既有固定格式显示 0，不伪造行情。

- [ ] **Step 1:** 写失败测试：图表轮询不调用 Binance、forming bar 可更新但不能标记为已收盘、手动扫描显示未就绪原因、健康字段完整。
- [ ] **Step 2:** 运行测试并确认当前 resolver 直接调用 `binance.getCandles`。
- [ ] **Step 3:** 修改 resolver 和现有终端风格 UI；本地图表刷新不增加交易所请求，保留键盘/移动端行为。
- [ ] **Step 4:** 运行 API/UI 测试和构建；提交 `feat: expose realtime candle health without REST polling`。

### Task 9: 全量验证、真实链路部署与最小 canary 门

**Files:** 仅根据失败证据修改前述实现、测试和迁移；不新增另一套交易路径。

- [ ] **Step 1:** 运行 `npm test && npm run check && npm run lint && npm run build && cargo test --manifest-path rust-core/Cargo.toml`，再跑全部独立数据库集成测试；任何失败都不得隐藏或跳过。
- [ ] **Step 2:** 独立全分支审查：重点核对空区间、断流接缝、数据源隔离、持仓订阅并集、重复订单、全局限流和原生止损；修复全部 Critical/Important 后重跑验证。
- [ ] **Step 3:** 备份服务器数据库并部署迁移；保持 autoTrade=0、armed=0，验证真实账户、私有 WS、REST 对账、实时扫描和页面，确认无全池 K 线 REST、无持续 418。
- [ ] **Step 4:** 在只读状态抽样比较本地 bars 与币安 REST，并观察真实行情事件到策略/退出评估的链路；分歧或恢复不完全时不得进入真实 canary。
- [ ] **Step 5:** 重新读取真实余额、BTC 实际杠杆/档位和最小数量/名义价值；向用户列出方向、限价、止损、批准数量，取得单独确认后才允许最小 IOC canary。提交后核对交易所订单、实际成交、持仓、原生止损、私有 WS 和对账；IOC 未成交不等于故障，UNKNOWN 先查询且禁止盲目重试。
