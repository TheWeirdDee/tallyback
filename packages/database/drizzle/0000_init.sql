CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"secret_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"resource" text,
	"request_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_nonces" (
	"hash" text PRIMARY KEY NOT NULL,
	"domain" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "callback_attempts" (
	"op_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"request_tx" text NOT NULL,
	"request_block" bigint NOT NULL,
	"request_log_index" bigint,
	"destination_tx" text,
	"status" text DEFAULT 'REQUESTED' NOT NULL,
	"error" text,
	"gas_limit" bigint,
	"cost_raw" numeric(78, 0),
	"native_currency" text,
	"requested_at" timestamp with time zone NOT NULL,
	"seen_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "callback_attempts_op_id_attempt_pk" PRIMARY KEY("op_id","attempt")
);
--> statement-breakpoint
CREATE TABLE "chain_events" (
	"chain_id" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" bigint NOT NULL,
	"contract" text NOT NULL,
	"topic0" text NOT NULL,
	"topics" jsonb NOT NULL,
	"data" text NOT NULL,
	"block_number" bigint NOT NULL,
	"block_timestamp" timestamp with time zone NOT NULL,
	"stream" text NOT NULL,
	"kind" text NOT NULL,
	"decoded" jsonb NOT NULL,
	"invoice_onchain_id" text,
	"canonical" boolean DEFAULT true NOT NULL,
	"finality" text DEFAULT 'included' NOT NULL,
	"first_observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"abi_version" text NOT NULL,
	CONSTRAINT "chain_events_chain_id_block_hash_tx_hash_log_index_pk" PRIMARY KEY("chain_id","block_hash","tx_hash","log_index")
);
--> statement-breakpoint
CREATE TABLE "checkpoints" (
	"chain_id" bigint NOT NULL,
	"stream" text NOT NULL,
	"last_scanned_block" bigint NOT NULL,
	"last_scanned_hash" text NOT NULL,
	"last_safe_block" bigint,
	"last_finalized_block" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkpoints_chain_id_stream_pk" PRIMARY KEY("chain_id","stream")
);
--> statement-breakpoint
CREATE TABLE "deposits" (
	"deposit_id" text PRIMARY KEY NOT NULL,
	"invoice_onchain_id" text NOT NULL,
	"invoice_uuid" uuid,
	"chain_id" bigint NOT NULL,
	"escrow" text NOT NULL,
	"payer" text NOT NULL,
	"received_raw" numeric(78, 0) NOT NULL,
	"deposited_at" timestamp with time zone NOT NULL,
	"source_tx" text NOT NULL,
	"source_block" bigint NOT NULL,
	"source_log_index" bigint NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decision" smallint DEFAULT 0 NOT NULL,
	"reason" smallint DEFAULT 0 NOT NULL,
	"decision_tx" text,
	"decision_block_timestamp" timestamp with time zone,
	"release_amount_raw" numeric(78, 0) DEFAULT '0' NOT NULL,
	"refund_amount_raw" numeric(78, 0) DEFAULT '0' NOT NULL,
	"release_op_id" text,
	"refund_op_id" text,
	"released_confirmed_raw" numeric(78, 0) DEFAULT '0' NOT NULL,
	"refunded_confirmed_raw" numeric(78, 0) DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'ESCROWED' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deposits_amount_pos" CHECK ("deposits"."received_raw" > 0),
	CONSTRAINT "deposits_conservation" CHECK ("deposits"."released_confirmed_raw" + "deposits"."refunded_confirmed_raw" <= "deposits"."received_raw"),
	CONSTRAINT "deposits_alloc_sum" CHECK ("deposits"."decision" = 0 or "deposits"."release_amount_raw" + "deposits"."refund_amount_raw" = "deposits"."received_raw")
);
--> statement-breakpoint
CREATE TABLE "evidence_runs" (
	"run_id" text PRIMARY KEY NOT NULL,
	"scenario" text NOT NULL,
	"commit_sha" text NOT NULL,
	"deployment_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"status" text NOT NULL,
	"conditions" jsonb NOT NULL,
	"links" jsonb NOT NULL,
	"measurements" jsonb NOT NULL,
	"failures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"record" jsonb NOT NULL,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "health_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" bigint NOT NULL,
	"ok" boolean NOT NULL,
	"data" jsonb NOT NULL,
	"sampled_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"workspace_id" uuid NOT NULL,
	"key" text NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"request_hash" text NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"resource_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "idempotency_keys_workspace_id_key_method_path_pk" PRIMARY KEY("workspace_id","key","method","path")
);
--> statement-breakpoint
CREATE TABLE "invoice_chains" (
	"invoice_id" uuid NOT NULL,
	"chain_id" bigint NOT NULL,
	"escrow" text NOT NULL,
	"token" text NOT NULL,
	"recipient" text NOT NULL,
	"prepare_state" text DEFAULT 'PENDING' NOT NULL,
	"open_state" text DEFAULT 'PENDING' NOT NULL,
	"close_state" text DEFAULT 'NONE' NOT NULL,
	"last_verified_at" timestamp with time zone,
	CONSTRAINT "invoice_chains_invoice_id_chain_id_pk" PRIMARY KEY("invoice_id","chain_id")
);
--> statement-breakpoint
CREATE TABLE "invoice_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"label" text NOT NULL,
	"quantity" text NOT NULL,
	"unit_amount_raw" numeric(78, 0) NOT NULL,
	"line_amount_raw" numeric(78, 0) NOT NULL,
	CONSTRAINT "invoice_items_nonneg" CHECK ("invoice_items"."unit_amount_raw" >= 0 and "invoice_items"."line_amount_raw" >= 0)
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"public_id" text NOT NULL,
	"onchain_id" text,
	"merchant" text NOT NULL,
	"salt" text NOT NULL,
	"terms_hash" text,
	"amount_raw" numeric(78, 0) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"chain_mask" smallint NOT NULL,
	"recipient_base" text,
	"recipient_unichain" text,
	"metadata_hash" text NOT NULL,
	"terms_json" jsonb NOT NULL,
	"reference" text NOT NULL,
	"title" text NOT NULL,
	"merchant_display_name" text,
	"customer_enc" text,
	"note" text,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"lifecycle" text DEFAULT 'DRAFT' NOT NULL,
	"registration_tx" text,
	"phase" smallint DEFAULT 0 NOT NULL,
	"version" smallint DEFAULT 0 NOT NULL,
	"prepare_ack_mask" smallint DEFAULT 0 NOT NULL,
	"open_ack_mask" smallint DEFAULT 0 NOT NULL,
	"winner_deposit_id" text,
	"accepted_chain_id" bigint,
	"registered_at_chain" timestamp with time zone,
	"projection_as_of" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_amount_nonneg" CHECK ("invoices"."amount_raw" >= 0),
	CONSTRAINT "invoices_chain_mask" CHECK ("invoices"."chain_mask" between 1 and 3),
	CONSTRAINT "invoices_lifecycle" CHECK ("invoices"."lifecycle" in ('DRAFT','REGISTERED')),
	CONSTRAINT "invoices_merchant_fmt" CHECK ("invoices"."merchant" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "invoices_title_len" CHECK (char_length("invoices"."title") between 1 and 140),
	CONSTRAINT "invoices_reference_len" CHECK (char_length("invoices"."reference") between 1 and 64)
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"op_id" text PRIMARY KEY NOT NULL,
	"invoice_onchain_id" text,
	"deposit_id" text,
	"kind" smallint NOT NULL,
	"destination_chain_id" bigint NOT NULL,
	"destination" text NOT NULL,
	"subject_id" text NOT NULL,
	"payload_hash" text NOT NULL,
	"version" bigint NOT NULL,
	"expected_amount_raw" numeric(78, 0),
	"expected_recipient" text,
	"state" smallint DEFAULT 1 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_tx" text NOT NULL,
	"created_at_chain" timestamp with time zone NOT NULL,
	"applied_result" smallint,
	"applied_tx" text,
	"applied_chain_id" bigint,
	"applied_amount_raw" numeric(78, 0),
	"applied_recipient" text,
	"applied_at" timestamp with time zone,
	"acked_tx" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operations_attempts_nonneg" CHECK ("operations"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"event_id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"type" text NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"source_refs" jsonb NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"eligible_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projection_conflicts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_onchain_id" text,
	"deposit_id" text,
	"op_id" text,
	"type" text NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"evidence" jsonb NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scanned_blocks" (
	"chain_id" bigint NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"parent_hash" text NOT NULL,
	"block_timestamp" timestamp with time zone NOT NULL,
	CONSTRAINT "scanned_blocks_chain_id_block_number_pk" PRIMARY KEY("chain_id","block_number")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"nonce_hash" text,
	"csrf_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet" text NOT NULL,
	"siwe_chain_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_wallet_fmt" CHECK ("users"."wallet" ~ '^0x[0-9a-f]{40}$')
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"webhook_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"request_id" text NOT NULL,
	"status_code" integer,
	"error_category" text,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"response_digest" text,
	"manual" boolean DEFAULT false NOT NULL,
	CONSTRAINT "webhook_deliveries_webhook_id_event_id_attempt_pk" PRIMARY KEY("webhook_id","event_id","attempt")
);
--> statement-breakpoint
CREATE TABLE "webhook_targets" (
	"webhook_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "webhook_targets_webhook_id_event_id_pk" PRIMARY KEY("webhook_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"url" text NOT NULL,
	"events" text[] NOT NULL,
	"secret_enc" text NOT NULL,
	"previous_secret_enc" text,
	"previous_secret_until" timestamp with time zone,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_verified_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"defaults" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_name_len" CHECK (char_length("workspaces"."name") between 1 and 80)
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "callback_attempts" ADD CONSTRAINT "callback_attempts_op_id_operations_op_id_fk" FOREIGN KEY ("op_id") REFERENCES "public"."operations"("op_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deposits" ADD CONSTRAINT "deposits_invoice_uuid_invoices_id_fk" FOREIGN KEY ("invoice_uuid") REFERENCES "public"."invoices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_chains" ADD CONSTRAINT "invoice_chains_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_items" ADD CONSTRAINT "invoice_items_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_nonce_hash_auth_nonces_hash_fk" FOREIGN KEY ("nonce_hash") REFERENCES "public"."auth_nonces"("hash") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."webhooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event_id_outbox_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."outbox"("event_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_targets" ADD CONSTRAINT "webhook_targets_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."webhooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_targets" ADD CONSTRAINT "webhook_targets_event_id_outbox_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."outbox"("event_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_prefix_uq" ON "api_keys" USING btree ("key_prefix");--> statement-breakpoint
CREATE INDEX "api_keys_workspace_idx" ON "api_keys" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "audit_workspace_time_idx" ON "audit_events" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "auth_nonces_expiry_idx" ON "auth_nonces" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "chain_events_height_idx" ON "chain_events" USING btree ("chain_id","canonical","block_number");--> statement-breakpoint
CREATE INDEX "chain_events_invoice_idx" ON "chain_events" USING btree ("invoice_onchain_id","canonical");--> statement-breakpoint
CREATE INDEX "chain_events_tx_idx" ON "chain_events" USING btree ("tx_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "deposits_chain_escrow_deposit_uq" ON "deposits" USING btree ("chain_id","escrow","deposit_id");--> statement-breakpoint
CREATE INDEX "deposits_invoice_idx" ON "deposits" USING btree ("invoice_onchain_id");--> statement-breakpoint
CREATE INDEX "deposits_payer_idx" ON "deposits" USING btree ("payer");--> statement-breakpoint
CREATE INDEX "evidence_runs_started_idx" ON "evidence_runs" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "health_snapshots_chain_time_idx" ON "health_snapshots" USING btree ("chain_id","sampled_at");--> statement-breakpoint
CREATE INDEX "idempotency_expiry_idx" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_items_ordinal_uq" ON "invoice_items" USING btree ("invoice_id","ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_public_id_uq" ON "invoices" USING btree ("public_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_onchain_id_uq" ON "invoices" USING btree ("onchain_id");--> statement-breakpoint
CREATE INDEX "invoices_workspace_created_idx" ON "invoices" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
CREATE INDEX "invoices_workspace_phase_idx" ON "invoices" USING btree ("workspace_id","phase");--> statement-breakpoint
CREATE INDEX "invoices_workspace_reference_idx" ON "invoices" USING btree ("workspace_id","reference");--> statement-breakpoint
CREATE INDEX "operations_invoice_idx" ON "operations" USING btree ("invoice_onchain_id");--> statement-breakpoint
CREATE INDEX "operations_deposit_idx" ON "operations" USING btree ("deposit_id");--> statement-breakpoint
CREATE INDEX "operations_state_idx" ON "operations" USING btree ("state");--> statement-breakpoint
CREATE INDEX "outbox_status_eligible_idx" ON "outbox" USING btree ("status","eligible_at");--> statement-breakpoint
CREATE INDEX "outbox_workspace_idx" ON "outbox" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "projection_conflicts_status_idx" ON "projection_conflicts" USING btree ("status","detected_at");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expiry_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "users_wallet_uq" ON "users" USING btree ("wallet");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_due_idx" ON "webhook_deliveries" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhook_targets_due_idx" ON "webhook_targets" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhooks_workspace_idx" ON "webhooks" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspaces_slug_uq" ON "workspaces" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "workspaces_owner_idx" ON "workspaces" USING btree ("owner_id");