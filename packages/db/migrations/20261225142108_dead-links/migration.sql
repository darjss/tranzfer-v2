CREATE TABLE `delivery_ask` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`delivery_id` text NOT NULL,
	`name` text NOT NULL,
	`note` text NOT NULL,
	`email` text,
	`created_at` integer NOT NULL,
	`dismissed_at` integer,
	CONSTRAINT `fk_delivery_ask_delivery_id_delivery_id_fk` FOREIGN KEY (`delivery_id`) REFERENCES `delivery`(`id`)
);
--> statement-breakpoint
ALTER TABLE `delivery` ADD `revives` text REFERENCES delivery(id);--> statement-breakpoint
CREATE UNIQUE INDEX `delivery_revives_unique` ON `delivery` (`revives`);--> statement-breakpoint
CREATE INDEX `delivery_ask_deliveryId_idx` ON `delivery_ask` (`delivery_id`);--> statement-breakpoint
CREATE INDEX `delivery_ask_email_idx` ON `delivery_ask` (`id`) WHERE "delivery_ask"."email" is not null;