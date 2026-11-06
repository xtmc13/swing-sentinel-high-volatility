CREATE TABLE `exchange_rate_cooldowns` (
  `source` varchar(16) NOT NULL,
  `blocked_until` bigint NOT NULL,
  `reason` varchar(128) NOT NULL,
  `updated_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT `exchange_rate_cooldowns_source` PRIMARY KEY(`source`)
);
