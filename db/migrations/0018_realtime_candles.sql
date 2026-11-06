CREATE TABLE `market_bars` (
  `source` varchar(16) NOT NULL,
  `symbol` varchar(24) NOT NULL,
  `interval` varchar(8) NOT NULL,
  `open_time` bigint NOT NULL,
  `close_time` bigint NOT NULL,
  `open` decimal(65,30) NOT NULL,
  `high` decimal(65,30) NOT NULL,
  `low` decimal(65,30) NOT NULL,
  `close` decimal(65,30) NOT NULL,
  `volume` decimal(65,30) NOT NULL,
  `marker` varchar(32) NOT NULL DEFAULT 'TRADE',
  `created_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT `market_bars_identity_unique` UNIQUE (`source`, `symbol`, `interval`, `open_time`)
);
--> statement-breakpoint
CREATE TABLE `market_recovery_cursors` (
  `source` varchar(16) NOT NULL,
  `symbol` varchar(24) NOT NULL,
  `last_aggregate_trade_id` bigint,
  `last_trade_time` bigint,
  `last_closed_time` bigint,
  `source_generation` bigint NOT NULL DEFAULT 0,
  `state` varchar(16) NOT NULL DEFAULT 'BOOTSTRAPPING',
  `error_reason` text,
  `updated_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT `market_recovery_cursors_identity_unique` UNIQUE (`source`, `symbol`)
);
