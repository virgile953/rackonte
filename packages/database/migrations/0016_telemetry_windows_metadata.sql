ALTER TABLE `telemetry_snapshots` ADD `memory_commit_used_bytes` integer;--> statement-breakpoint
ALTER TABLE `telemetry_snapshots` ADD `memory_commit_limit_bytes` integer;--> statement-breakpoint
ALTER TABLE `telemetry_snapshots` ADD `memory_commit_peak_bytes` integer;--> statement-breakpoint
ALTER TABLE `filesystem_samples` ADD `label` text;--> statement-breakpoint
ALTER TABLE `network_interface_samples` ADD `display_name` text;--> statement-breakpoint
ALTER TABLE `network_interface_samples` ADD `description` text;--> statement-breakpoint
ALTER TABLE `network_interface_samples` ADD `mac` text;--> statement-breakpoint
ALTER TABLE `network_interface_samples` ADD `mtu` integer;--> statement-breakpoint
ALTER TABLE `network_interfaces` ADD `display_name` text;--> statement-breakpoint
ALTER TABLE `network_interfaces` ADD `description` text;--> statement-breakpoint
ALTER TABLE `network_interfaces` ADD `mac` text;--> statement-breakpoint
ALTER TABLE `network_interfaces` ADD `mtu` integer;
