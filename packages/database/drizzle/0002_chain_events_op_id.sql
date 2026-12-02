ALTER TABLE "chain_events" ADD COLUMN "op_id" text;--> statement-breakpoint
CREATE INDEX "chain_events_op_idx" ON "chain_events" USING btree ("op_id");