CREATE TABLE `blocked_emails` (
	`value` text PRIMARY KEY NOT NULL,
	`reason` text,
	`user_id` text,
	`created_at` integer NOT NULL
);
