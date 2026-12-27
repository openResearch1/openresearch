CREATE TABLE `collab_run` (
	`id` text PRIMARY KEY,
	`agent_id` text NOT NULL,
	`parent_agent_id` text NOT NULL,
	`parent_run_id` text,
	`binding` text NOT NULL,
	`initiator` text NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`status` text NOT NULL,
	`time_started` integer NOT NULL,
	`time_ended` integer,
	`summary` text,
	`steps` integer DEFAULT 0 NOT NULL,
	`tokens` integer DEFAULT 0 NOT NULL,
	`cost` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_collab_run_agent_id_collab_agent_id_fk` FOREIGN KEY (`agent_id`) REFERENCES `collab_agent`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `collab_message` ADD `sender_run_id` text;--> statement-breakpoint
ALTER TABLE `collab_message` ADD `recipient_run_id` text;--> statement-breakpoint
ALTER TABLE `collab_message` ADD `request_id` text;--> statement-breakpoint
ALTER TABLE `collab_message` ADD `delivery_id` text;--> statement-breakpoint
ALTER TABLE `collab_message` ADD `time_injected` integer;--> statement-breakpoint
ALTER TABLE `collab_message` ADD `step_id` text;--> statement-breakpoint
CREATE INDEX `collab_msg_sender_run_idx` ON `collab_message` (`sender_agent_id`,`run_id`,`kind`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `collab_msg_request_idx` ON `collab_message` (`recipient_agent_id`,`run_id`,`request_id`);--> statement-breakpoint
CREATE INDEX `collab_run_agent_idx` ON `collab_run` (`agent_id`,`time_started`);