CREATE TABLE `live_accounting_cursors` (
  `scope` varchar(128) NOT NULL,
  `cursor` varchar(64) NOT NULL,
  `updated_at` timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT `live_accounting_cursors_scope` PRIMARY KEY(`scope`)
);
