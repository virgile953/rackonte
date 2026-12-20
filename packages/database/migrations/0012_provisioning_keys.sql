CREATE TABLE `provisioning_keys` (
	`name` text PRIMARY KEY NOT NULL,
	`public_key` text,
	`fingerprint` text,
	`key_type` text,
	`source` text DEFAULT 'external' NOT NULL,
	`file_modified_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`created_by` text,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
