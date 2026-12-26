CREATE TABLE `agent_update_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`machine_id` text NOT NULL,
	`release_id` text NOT NULL,
	`version` text NOT NULL,
	`previous_version` text,
	`operation` text DEFAULT 'update' NOT NULL,
	`platform` text DEFAULT 'windows' NOT NULL,
	`arch` text DEFAULT 'amd64' NOT NULL,
	`checksum` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`detail` text,
	`command_id` text,
	`requested_by` text,
	`download_expires_at` integer NOT NULL,
	`confirmed_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`machine_id`) REFERENCES `machines`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`release_id`) REFERENCES `agent_releases`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `agent_update_jobs_machine_idx` ON `agent_update_jobs` (`machine_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `agent_update_jobs_state_idx` ON `agent_update_jobs` (`state`,`created_at`);
--> statement-breakpoint
CREATE INDEX `agent_update_jobs_command_idx` ON `agent_update_jobs` (`command_id`);
--> statement-breakpoint
CREATE TABLE `agent_update_transitions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`job_id` text NOT NULL,
	`state` text NOT NULL,
	`detail` text,
	`at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `agent_update_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_update_transitions_job_idx` ON `agent_update_transitions` (`job_id`,`id`);
