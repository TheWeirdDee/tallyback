CREATE TABLE "projection_dirty" (
	"invoice_onchain_id" text PRIMARY KEY NOT NULL,
	"marked_at" timestamp with time zone DEFAULT now() NOT NULL
);
