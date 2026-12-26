CREATE TABLE `__new_latency_rollups` (
	`source_machine_id` text NOT NULL,
	`target_machine_id` text NOT NULL,
	`transport` text NOT NULL,
	`method` text NOT NULL,
	`resolution` text NOT NULL,
	`bucket` integer NOT NULL,
	`min_rtt_ms` real,
	`avg_rtt_ms` real,
	`max_rtt_ms` real,
	`jitter_ms` real,
	`packet_loss_pct` real,
	`probe_count` integer DEFAULT 0 NOT NULL,
	`success_count` integer DEFAULT 0 NOT NULL,
	`reachable_count` integer DEFAULT 0 NOT NULL,
	`sample_count` integer DEFAULT 0 NOT NULL,
	`coverage_ms` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`source_machine_id`, `target_machine_id`, `transport`, `method`, `resolution`, `bucket`)
);
--> statement-breakpoint
INSERT INTO `__new_latency_rollups` (
	`source_machine_id`, `target_machine_id`, `transport`, `method`, `resolution`, `bucket`,
	`min_rtt_ms`, `avg_rtt_ms`, `max_rtt_ms`, `jitter_ms`, `packet_loss_pct`,
	`probe_count`, `success_count`, `reachable_count`, `sample_count`, `coverage_ms`
)
SELECT
	`source_machine_id`, `target_machine_id`, `transport`, `method`, `resolution`, `bucket`,
	`min_rtt_ms`, `avg_rtt_ms`, `max_rtt_ms`, `jitter_ms`, `packet_loss_pct`,
	`probe_count`, `success_count`, `reachable_count`, `sample_count`, `coverage_ms`
FROM `latency_rollups`;
--> statement-breakpoint
DROP TABLE `latency_rollups`;
--> statement-breakpoint
ALTER TABLE `__new_latency_rollups` RENAME TO `latency_rollups`;
--> statement-breakpoint
CREATE INDEX `latency_rollups_bucket_idx` ON `latency_rollups` (`resolution`,`bucket`);
