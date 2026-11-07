# 成交流驱动的实时多周期交易设计

## 意图与原因

让多币波段系统由实时行情事件驱动，而不是依靠定时向币安 REST 重复拉取 K 线。实时计算用于及时发现机会和管理风险；实时止盈止损用于缩短风险反应时间。当前服务器已因 REST 请求过多收到币安 418/-1003，因此必须同时减少常规 REST 请求并建立全局冷却，不能只把扫描间隔缩短。

## 已确认的选择

- 参考 CCXT/NautilusTrader，采用 Binance USD-M `aggTrade` WebSocket 成交流，在本地生成实时 1M、5M、15M、1H、4H K 线。
- 不采用“每个周期都独立订阅交易所 K 线”的 Hummingbot 路线作为主方案。
- 普通 SWING 入场只由已收盘 K 线确认；现有关键 MOMENTUM 条件继续允许盘中触发，不把未收盘高周期 K 线混入原策略指标。
- 止盈、止损、动能衰竭和紧急退出实时监控；币安原生 STOP_MARKET 始终保留为最后保护。
- REST 仅用于启动/补历史、缺口恢复、受控对账，以及现有账户和订单操作，不用于稳定运行时的全池重复 K 线扫描。
- 全部行情、信号、风控、开仓、原生止损、实时退出、恢复和对账均以币安 LIVE_MAINNET 真实下单链路为最终验收对象；PAPER 只能辅助回归，不能替代真实链路验收。不擅自长期开启自动交易或修改币安账户配置，不承诺盈利能力。首笔真实 canary 必须在账户资金满足条件后，另行明确币种、方向、批准数量、限价和止损并取得确认。

## 方案取舍

1. **成交流本地聚合（已选择）**：直接消费 aggTrade，实时性和扩展性最高，稳定运行时 K 线 REST 最少；需要严格处理去重、乱序、断流、无成交区间、历史接缝和持久化恢复。
2. **各周期独立 K 线 WS**：实现较简单且直接使用交易所 K 线，但每币需要更多订阅，仍以交易所生成 K 线的速度为上限；不作为本次路线。
3. **REST 加缓存/降低频率**：改动最小，但既不是真正事件驱动，也无法从根本上避免全池限流；不采用。

实现继续以 TypeScript 为权威行情与策略服务，接入现有 `MarketMonitor` 生命周期；Rust 继续负责现有 MOMENTUM 微结构候选。本次不重写整个系统，也不建立第二套会产生交易信号的 K 线实现。

工程决定：现有 Rust MOMENTUM 数据源继续限定主网，TS 处于测试网或其他数据源时拒绝其 frame/candidate；若未来允许 Rust 切换数据源，必须先在跨进程契约中加入 source 和统一代际，不能拿另一来源的 bars 评估候选。

实时订阅池必须是“当前 eligible 扫描池 ∪ 全部 OPEN PAPER/LIVE 持仓 symbol”的并集。持仓即使离开扫描池，也继续保留 aggTrade、bookTicker、markPrice 和必要私有流，直至持仓及退出事务全部结束；不得因池刷新撤掉其风险行情。

## 目标

- 每笔有效 aggTrade 更新本地当前 K 线；所有周期使用相同 UTC 区间边界和一致的 OHLCV 语义。
- 启动后，SWING、MOMENTUM、风险基线、组合相关性、衰竭保护和图表都从同一本地 CandleService 读取。
- SWING 由 5M 收盘事件立即分析，不再等待任意相位的 45 秒轮询；同一信号只处理一次。
- MOMENTUM 保持现有盘中候选、750ms 时效、方向过滤和风控门，不等待 1M 收盘。
- 实时退出使用最新 WS 行情和本地持仓视图，不在每笔成交上触发完整账户 REST 管理。
- 418/429 后所有相关进程停止非必要 REST，直至真实封禁/冷却结束；不得继续重试扩大封禁。
- 重启后恢复足够历史窗口和恢复游标，不混用主网、测试网或不同数据源代际。

## 非目标与反目标

- 不通过提高下单频率、加杠杆、取消止损或绕过风险审批追求“更快”。
- 不让未收盘 K 线反复生成普通 SWING 正式订单。
- 不把网络断流、无成交、数据过期或 REST 封禁解释为交易信号。
- 不在 aggTrade 高频回调里执行全池扫描、全量数据库写入或完整账户对账。
- 不用本地模拟 K 线替代币安订单成交回报；订单真实性与成交完整性仍以私有 WS 和 REST 对账为准。
- 不撤掉原生止损，不在行情服务故障时撤销已有保护单。

## 统一行情服务

新增单一 `CandleService/CandleStore`，对外保持现有 `Candle[]` 读取契约，并增加当前 K 线、收盘事件、健康状态和恢复状态查询。

### 成交输入

每条输入至少包含：`source`、`sourceGeneration`、`symbol`、`aggregateTradeId (a)`、`tradeTime (T)`、`eventTime (E)`、`price (p)`、`quantity (q)`。现有 Rust `AggTrade` 没有保存 `a/T`，不能作为本设计的完整恢复依据；TypeScript 从币安原始消息保留这些字段。

价格、数量、时间必须为有限合法值，symbol 必须在当前池中，source 和 generation 必须与当前运行一致。旧连接、旧代际、重复或非法消息不得改变状态。

### 多周期聚合

- 每个周期独立从同一笔 aggTrade 更新，避免先聚合再重复累计造成成交量错误。
- `openTime = floor(tradeTime / intervalMs) * intervalMs`；`closeTime = openTime + intervalMs - 1`。
- 延续现有 `Candle.time` 为秒、`closeTime` 为毫秒的契约。
- 同区间首笔设置 OHLCV，后续只更新 high、low、close 和累计 volume；新区间追加当前 bar。
- 已收盘 bar 默认不可变。若迟到成交落入已收盘区间，不得静默改写；将该 symbol 标记为待恢复，通过受控 REST 校验后幂等修正。
- 不假设不同 symbol 的 aggTrade ID 可比较，也不假设 ID 必然连续；ID 用于单 symbol 去重、顺序与恢复辅助，缺口判定同时结合连接代际、成交时间和 REST K 线校验。

### 收盘与无成交区间

使用 wall-clock 调度在区间结束后完成收盘通知，不等待下一分钟第一笔成交。只有数据连续、恢复完成且质量有效时才发布正式收盘事件。

无成交区间不得凭猜测直接生成正式 K 线。先通过受控 REST 查询该精确区间及前后接缝：若交易所明确无该区间 K 线且相邻历史可验证，则用最后已验证收盘价生成 OHLC 相同、volume=0 的 synthetic bar，并持久化 `SYNTHETIC_EMPTY` 标记；它只用于连续时间轴和指标，不构成盘中突破或独立入场信号。若无法确认是真实空区间还是数据缺失，则保持 RECOVERING 并禁止该 symbol 新增仓位。已有持仓的原生止损不受影响。

## 启动、恢复与持久化

### 启动接缝

1. 建立 WS 并暂存新成交，避免 REST 历史请求期间漏数据。
2. 优先读取本地持久化 bars；不足部分按周期通过全局限流器补历史，保证至少满足现有 220 根及 ATR 基线窗口。
3. 合并暂存成交，按 symbol、周期、openTime 去重；验证排序、边界和连续性。
4. 与最新受控 REST K 线样本核对接缝；未完成前该 symbol 不开放新信号。
5. 恢复完成后原子切换为 LIVE_STREAMING，再发布新收盘事件，不回放启动期间已经过期的入场信号。

### 数据库

新增迁移：

- `market_bars`：以 `source + symbol + interval + openTime` 唯一，保存已收盘 OHLCV、closeTime、来源和校验信息；使用 bigint 毫秒与 decimal，读取边界再转换为现有 Candle。
- `market_recovery_cursors`：以 `source + symbol` 唯一，保存最后 aggTrade ID、tradeTime、最后已收盘时间、恢复状态、代际和错误原因。

已收盘 bars 幂等 upsert，游标与对应批次尽量同事务提交。当前 forming bars 主要保存在内存，崩溃后从历史与恢复流程重建。保留窗口至少覆盖 220 根 4H 和现有 7 天 ATR 基线，清理不得破坏启动指标。

### 断流和缺口

WS 重连、时间倒退、迟到成交、序列异常或本地/交易所 K 线分歧都进入 RECOVERING。恢复使用带 `startTime/endTime` 的范围 REST 读取，而不是全量重新扫描；恢复期间禁止受影响 symbol 新开仓。主网/测试网切换清空并隔离全部 bars、游标和订阅代际。

## 策略与扫描接入

### SWING

`opportunity.ts` 不再直接导入全局 `binance`，显式注入 CandleService。5M 已收盘事件触发单 symbol 分析，已收盘 4H/1H/15M/5M 均从本地读取。沿用现有 `signalId`、15 秒 TTL、风险状态版本、行情质量和 executionHealthy 门；同一 closeTime 和方向不得重复开仓。

“立即扫描”改为对本地缓存执行同步分析，不向每个合约重新请求 REST。缓存未就绪或处于恢复时，返回明确原因和就绪状态，不伪造扫描完成。

### MOMENTUM

现有 Rust aggTrade 特征帧与候选入口保持盘中运行。`engine.receiveMomentumCandidate()` 的 4H/1H/15M/1M 读取切换到本地服务；高周期方向、15M 结构和前序 1M 滚动窗口仍只使用已收盘 bars。候选 TTL、突破、主动量、burst、P80 和组合风险规则不因本任务擅自改参。

### 风险、相关性和衰竭

ATR 基线、1M 收益、15M 相关性、LIVE 预检、PAPER 开仓相关性和 MOMENTUM 衰竭保护统一读取 CandleService。常规运行不得各自再调用 Binance K 线 REST。15M 精确对齐、衰竭缺口/重复/乱序检查和数据陈旧门继续有效。

## 实时持仓与退出

- bookTicker、markPrice 和 aggTrade 更新实时盈亏、目标/结构退出和移动止损评估；PAPER 使用同一最新行情视图。
- 现有每帧 MOMENTUM 反转退出继续立即执行；衰竭在相关已收盘 bar 更新时立即重估，同时保留低频兜底检查。
- LIVE 高频路径只使用已确认的本地持仓与最新价格，不逐笔读取签名 REST。账户/持仓 WS 更新本地视图，低频 REST 对账继续验证。
- 实际平仓仍经现有 ExecutionCoordinator 和订单状态机，按 symbol+positionSide 串行化、去重并处理 UNKNOWN/CANCEL；不得因实时事件重复发送平仓单。
- 原生 STOP_MARKET 的创建、撤换确认、失败兜底和重启恢复保持原语义。聚合器或 WS 故障不能取消它。

## 图表与可观测性

`trading.candles` 改为读取本地 CandleService，浏览器刷新不再产生币安 K 线 REST。图表可缩短本地查询间隔以展示 forming bar，但必须标明当前 bar 未收盘。

页面展示每币行情状态、最后成交时间、当前周期、恢复状态、最近收盘时间和本地/REST 最近对账结果。共享状态展示 WS 连接、实际缺口/恢复次数、418/429 cooldown 截止时间和 REST 请求预算；`missedMessages` 不再在无检测能力时伪造数值。

## 全局限流与熔断

在削减 K 线 REST 之前先建立共享 `BinanceRequestBudget`：

- 公共与签名 TypeScript 客户端发送前统一检查；记录 `X-MBX-USED-WEIGHT*`，按端点权重和保守余量排队。
- 429/418 读取完整 Retry-After；418 响应中的 banned-until 作为最早恢复时间。没有可靠时间时使用保守冷却，不立即重试。
- 冷却状态持久化并由 TS/Rust 共享，避免两个进程各自继续请求。数据库只承担跨进程冷却/封禁状态，不为每笔高频行情写库。
- 订单提交、撤单和查单继续沿用现有重试规则；UNKNOWN 不自动重放。冷却期间不提交新的风险增加订单，原生止损继续保留。
- 多实例部署若未来启用，必须共享同一 IP 的预算与冷却，不能按进程各自满额请求。

## 测试与验收

先用失败测试固定行为，再逐层实现：

1. 聚合器：OHLCV 更新、全部周期边界、UTC 跨日、秒/毫秒、去重、乱序、迟到、非法值、无成交、wall-clock 收盘和已收盘不可变。
2. 接缝与恢复：启动暂存、历史合并、缺口范围恢复、重连、主网/测试网隔离、源代际切换、本地与 REST 分歧失败关闭。
3. 数据库：唯一键、幂等 upsert、游标原子性、崩溃恢复、保留窗口和真实 MariaDB/MySQL 集成。
4. 策略：SWING 未收盘不开仓且同一收盘只触发一次；MOMENTUM 盘中候选不变；所有常规 K 线读取点不再访问 REST。
5. 退出：实时目标/移动止损、每帧反转、衰竭收盘重估、订单去重、UNKNOWN 对账和原生止损独立保留。
6. 限流：公共/签名/跨进程 418/429 冷却、Retry-After/banned-until、权重预算、冷却后受控恢复和无重试风暴。
7. API/UI：图表和立即扫描只读本地数据，未就绪/恢复原因可见，forming/closed 状态明确。
8. 一致性：选定历史窗口中，本地 aggTrade 聚合结果与币安 REST K 线按明确数值容差对比；分歧不得静默通过。

完整运行 `npm test`、`npm run check`、`npm run lint`、`npm run build`、`cargo test`，并使用独立数据库执行迁移和集成测试。部署后先验证 LIVE_MAINNET 的 WS/REST 抽样一致性、真实账户读取、完整预检、订单状态机和实时退出，确认稳定运行时无全池 K 线 REST、无持续 418。最终用最小真实 canary 验证实际报单、成交、持仓、原生止损、平仓和对账；canary 仍需按前述具体参数单独确认，且受余额、最小数量/名义价值、armed 和全部风控限制。
