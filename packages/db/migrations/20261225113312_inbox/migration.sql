CREATE TABLE `delivery_recipient` (
	`delivery_id` text NOT NULL,
	`recipient_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`file_count` integer NOT NULL,
	`total_bytes` integer NOT NULL,
	`files_saved` integer DEFAULT 0 NOT NULL,
	`started_at` integer,
	`hidden_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `delivery_recipient_pk` PRIMARY KEY(`delivery_id`, `recipient_id`),
	CONSTRAINT `fk_delivery_recipient_delivery_id_delivery_id_fk` FOREIGN KEY (`delivery_id`) REFERENCES `delivery`(`id`),
	CONSTRAINT `fk_delivery_recipient_recipient_id_user_id_fk` FOREIGN KEY (`recipient_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_delivery_recipient_connection_id_connection_id_fk` FOREIGN KEY (`connection_id`) REFERENCES `connection`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `recipient_download` (
	`transfer_id` text NOT NULL,
	`recipient_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`saved_at` integer,
	CONSTRAINT `recipient_download_pk` PRIMARY KEY(`transfer_id`, `recipient_id`),
	CONSTRAINT `fk_recipient_download_transfer_id_transfer_id_fk` FOREIGN KEY (`transfer_id`) REFERENCES `transfer`(`id`),
	CONSTRAINT `fk_recipient_download_recipient_id_user_id_fk` FOREIGN KEY (`recipient_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `delivery_recipient_recipientId_createdAt_idx` ON `delivery_recipient` (`recipient_id`,`created_at`);