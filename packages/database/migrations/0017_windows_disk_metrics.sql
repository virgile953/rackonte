ALTER TABLE `disk_io_samples` ADD `read_bps` real;--> statement-breakpoint
ALTER TABLE `disk_io_samples` ADD `write_bps` real;--> statement-breakpoint
ALTER TABLE `disk_io_samples` ADD `read_iops` real;--> statement-breakpoint
ALTER TABLE `disk_io_samples` ADD `write_iops` real;--> statement-breakpoint
ALTER TABLE `disk_io_samples` ADD `read_latency_ms` real;--> statement-breakpoint
ALTER TABLE `disk_io_samples` ADD `write_latency_ms` real;--> statement-breakpoint
ALTER TABLE `disk_io_samples` ADD `queue_length` real;
