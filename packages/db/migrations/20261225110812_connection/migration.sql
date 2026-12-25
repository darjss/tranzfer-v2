CREATE TABLE `connection` (
	`id` text PRIMARY KEY,
	`pair` text NOT NULL UNIQUE,
	`inviter_id` text NOT NULL,
	`invitee_email` text NOT NULL,
	`invitee_id` text,
	`status` text NOT NULL,
	`blocked_by_inviter` integer DEFAULT false NOT NULL,
	`blocked_by_invitee` integer DEFAULT false NOT NULL,
	`emailed_at` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_connection_inviter_id_user_id_fk` FOREIGN KEY (`inviter_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_connection_invitee_id_user_id_fk` FOREIGN KEY (`invitee_id`) REFERENCES `user`(`id`)
);
--> statement-breakpoint
CREATE INDEX `connection_inviterId_idx` ON `connection` (`inviter_id`);--> statement-breakpoint
CREATE INDEX `connection_inviteeId_idx` ON `connection` (`invitee_id`);--> statement-breakpoint
CREATE INDEX `connection_inviteeEmail_idx` ON `connection` (`invitee_email`);