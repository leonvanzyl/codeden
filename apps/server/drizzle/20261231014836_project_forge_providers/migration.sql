ALTER TABLE `projects` ADD `forge` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `forge_mode` text;--> statement-breakpoint
ALTER TABLE `github_prs` ADD `head_cross_repository` integer;