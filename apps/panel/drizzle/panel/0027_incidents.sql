CREATE TABLE `incident_evidence` (
	`id` text PRIMARY KEY NOT NULL,
	`incident_id` text NOT NULL,
	`node_id` text NOT NULL,
	`check` text NOT NULL,
	`status` text NOT NULL,
	`finding` text DEFAULT '' NOT NULL,
	`output` text DEFAULT '' NOT NULL,
	`truncated` integer DEFAULT false NOT NULL,
	`since` integer,
	`until` integer,
	`ran_at` integer NOT NULL,
	FOREIGN KEY (`incident_id`) REFERENCES `incidents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `incident_evidence_incident_idx` ON `incident_evidence` (`incident_id`);--> statement-breakpoint
CREATE TABLE `incident_nodes` (
	`incident_id` text NOT NULL,
	`node_id` text NOT NULL,
	`node_name` text NOT NULL,
	`last_seen_at` integer NOT NULL,
	`back_at` integer,
	`rebooted` integer DEFAULT false NOT NULL,
	`address` text,
	PRIMARY KEY(`incident_id`, `node_id`),
	FOREIGN KEY (`incident_id`) REFERENCES `incidents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `incident_nodes_node_idx` ON `incident_nodes` (`node_id`);--> statement-breakpoint
CREATE TABLE `incidents` (
	`id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`started_at` integer NOT NULL,
	`detected_at` integer NOT NULL,
	`ended_at` integer,
	`cause` text,
	`cause_label` text,
	`confidence` text,
	`analysis` text DEFAULT 'waiting' NOT NULL,
	`analysis_error` text,
	`analyzed_at` integer,
	`model` text,
	`checks_run` integer DEFAULT 0 NOT NULL,
	`cost_micro_usd` integer DEFAULT 0 NOT NULL,
	`verdict` text,
	`first_looks` text DEFAULT '[]' NOT NULL,
	`traffic` text DEFAULT '[]' NOT NULL,
	`log` text DEFAULT '[]' NOT NULL,
	`reminders` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `incidents_started_idx` ON `incidents` (`started_at`);--> statement-breakpoint
CREATE INDEX `incidents_status_idx` ON `incidents` (`status`);--> statement-breakpoint
ALTER TABLE `ai_usage` ADD `source` text DEFAULT 'assistant' NOT NULL;