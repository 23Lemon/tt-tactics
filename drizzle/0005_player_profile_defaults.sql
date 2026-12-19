ALTER TABLE `player_preferences` ADD `default_my_hand` text DEFAULT 'right' NOT NULL;--> statement-breakpoint
ALTER TABLE `player_preferences` ADD `default_rubbers` text DEFAULT '{}' NOT NULL;