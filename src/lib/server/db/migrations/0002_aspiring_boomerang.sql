CREATE TABLE `notification_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`last_notified_year` integer,
	`last_notified_month` integer,
	`last_notified_payer` text,
	`last_notified_amount` real,
	`pending_due_at` integer,
	`pending_exclude_sub_id` integer,
	`vapid_public_key` text,
	`vapid_private_key` text
);
--> statement-breakpoint
CREATE TABLE `push_subscriptions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_subscriptions_endpoint_unique` ON `push_subscriptions` (`endpoint`);
