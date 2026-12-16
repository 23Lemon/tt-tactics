CREATE TABLE `routines` (
	`id` text NOT NULL,
	`owner` text NOT NULL,
	`title` text NOT NULL,
	`mode` text NOT NULL,
	`hand` text NOT NULL,
	`my_hand` text DEFAULT 'right' NOT NULL,
	`steps` text NOT NULL,
	`category` text DEFAULT '' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`reviews` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`owner`, `id`)
);
--> statement-breakpoint
CREATE INDEX `routines_owner_updated` ON `routines` (`owner`,`updated_at`);
--> statement-breakpoint
CREATE TABLE `player_preferences` (
	`owner` text PRIMARY KEY NOT NULL,
	`receive_groups` text NOT NULL,
	`default_my_hand` text DEFAULT 'right' NOT NULL,
	`default_hand` text DEFAULT 'right' NOT NULL,
	`default_rubbers` text DEFAULT '{}' NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `routine_imports` (
	`owner` text NOT NULL,
	`import_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`routine_count` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`owner`, `import_id`)
);
