ALTER TABLE `reconciliation_issues`
  ADD COLUMN `issue_key` varchar(64),
  ADD COLUMN `occurrence_count` int NOT NULL DEFAULT 1,
  ADD COLUMN `last_detected_at` timestamp(3),
  ADD CONSTRAINT `reconciliation_issue_key_unique` UNIQUE (`issue_key`);
--> statement-breakpoint
UPDATE `reconciliation_issues`
SET `last_detected_at` = `detected_at`
WHERE `last_detected_at` IS NULL;
