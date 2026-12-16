ALTER TABLE `routines` ADD `deleted_at` integer;
--> statement-breakpoint
ALTER TABLE `routines` ADD `purge_after` integer;
--> statement-breakpoint
CREATE INDEX `routines_owner_deleted_idx` ON `routines` (`owner`,`deleted_at`);
--> statement-breakpoint
CREATE INDEX `routines_purge_after_idx` ON `routines` (`purge_after`);
--> statement-breakpoint
CREATE TABLE `account_deletions` (
	`user_id` text PRIMARY KEY NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`requested_at` integer NOT NULL,
	`scheduled_purge_at` integer NOT NULL,
	`export_downloaded_at` integer,
	`reason` text DEFAULT '' NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_deletions_purge_idx` ON `account_deletions` (`scheduled_purge_at`);
--> statement-breakpoint
CREATE TABLE `ledger_sync_state` (
	`singleton` integer PRIMARY KEY NOT NULL,
	`ledger_id` text NOT NULL,
	`last_applied_seq` integer DEFAULT 0 NOT NULL,
	`last_applied_mac` text NOT NULL,
	`replayed_at` integer NOT NULL
);
