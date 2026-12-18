CREATE TABLE `mail_quota_counters` (
	`period_type` text NOT NULL,
	`period_key` text NOT NULL,
	`sent_count` integer DEFAULT 0 NOT NULL,
	`reserved_count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`period_type`, `period_key`)
);
--> statement-breakpoint
CREATE TABLE `mail_delivery_log` (
	`idempotency_key` text PRIMARY KEY NOT NULL,
	`mail_type` text NOT NULL,
	`recipient_hash` text NOT NULL,
	`status` text NOT NULL,
	`provider` text NOT NULL,
	`provider_message_id` text DEFAULT '' NOT NULL,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`http_status` integer,
	`error_code` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `mail_delivery_log_expires_idx` ON `mail_delivery_log` (`expires_at`);
--> statement-breakpoint
CREATE INDEX `mail_delivery_log_status_idx` ON `mail_delivery_log` (`status`, `updated_at`);
