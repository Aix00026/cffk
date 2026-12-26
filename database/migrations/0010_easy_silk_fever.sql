ALTER TABLE `order` ADD `manualProofImage` text;--> statement-breakpoint
ALTER TABLE `order` ADD `manualProofStatus` text;--> statement-breakpoint
ALTER TABLE `order` ADD `manualProofNote` text;--> statement-breakpoint
ALTER TABLE `order` ADD `manualProofAt` integer;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `order_seller_createdAt_idx` ON `order` (`seller`,`createdAt`);