CREATE INDEX `delivery_status_createdAt_idx` ON `delivery` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `transfer_state_updatedAt_idx` ON `transfer` (`state`,`updated_at`);