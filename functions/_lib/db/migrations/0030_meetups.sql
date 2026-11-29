CREATE TABLE `meetup_participants` (
	`key` text PRIMARY KEY NOT NULL,
	`meetup_id` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`origin` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`meetup_id`) REFERENCES `meetups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `meetup_participants_meetup_idx` ON `meetup_participants` (`meetup_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `meetups` (
	`id` text PRIMARY KEY NOT NULL,
	`organizer_user_id` text,
	`size` integer NOT NULL,
	`ready_notified_at` integer,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`organizer_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `meetups_expires_idx` ON `meetups` (`expires_at`);