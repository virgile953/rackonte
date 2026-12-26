ALTER TABLE `machines` ADD `platform` text;--> statement-breakpoint
ALTER TABLE `machine_collectors` ADD `supported` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `machine_collectors` ADD `reason` text;--> statement-breakpoint
ALTER TABLE `agent_releases` ADD `platform` text DEFAULT 'linux' NOT NULL;--> statement-breakpoint
DROP INDEX `agent_releases_version_arch_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_releases_version_platform_arch_unique` ON `agent_releases` (`version`,`platform`,`arch`);
