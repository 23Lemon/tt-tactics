CREATE TABLE `account_controls` (
	`user_id` text PRIMARY KEY NOT NULL,
	`disabled_at` integer,
	`disabled_reason` text DEFAULT '' NOT NULL,
	`disabled_by` text DEFAULT '' NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_controls_disabled_idx` ON `account_controls` (`disabled_at`);
--> statement-breakpoint
CREATE TABLE `site_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `daily_active_users` (
	`day_utc` text NOT NULL,
	`user_hash` text NOT NULL,
	`last_active_at` integer NOT NULL,
	PRIMARY KEY(`day_utc`, `user_hash`)
);
--> statement-breakpoint
CREATE INDEX `daily_active_users_last_active_idx` ON `daily_active_users` (`last_active_at`);
--> statement-breakpoint
CREATE TABLE `feature_usage_daily` (
	`day_utc` text NOT NULL,
	`feature_key` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`day_utc`, `feature_key`)
);
--> statement-breakpoint
CREATE INDEX `feature_usage_daily_feature_idx` ON `feature_usage_daily` (`feature_key`,`day_utc`);
--> statement-breakpoint
CREATE TABLE `admin_audit_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`admin_user_id` text NOT NULL,
	`action` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text DEFAULT '' NOT NULL,
	`detail_json` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `admin_audit_logs_created_idx` ON `admin_audit_logs` (`created_at`);
