CREATE TABLE "shift4_sandbox_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"secret_key_enc" text,
	"secret_key_hint" text,
	"public_key_enc" text,
	"public_key_hint" text,
	"webhook_token_hash" text,
	"webhook_token_hint" text,
	"webhook_token_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_webhook_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shift4_sandbox_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"operation" text NOT NULL,
	"shift4_id" text,
	"parent_id" uuid,
	"request_key" text NOT NULL,
	"amount_cents" bigint,
	"currency" text DEFAULT 'USD' NOT NULL,
	"captured" boolean,
	"captured_cents" bigint,
	"refunded_cents" bigint,
	"status" text NOT NULL,
	"failure_code" text,
	"failure_message" text,
	"card_brand" text,
	"card_last4" text,
	"reference" text,
	"http_status" integer,
	"request_enc" text,
	"needs_reconciliation" boolean DEFAULT false NOT NULL,
	"reconciled_at" timestamp with time zone,
	"last_event_at" timestamp with time zone,
	"reservation_id" uuid,
	"folio_id" uuid,
	"guest_id" uuid,
	"correlation_id" text NOT NULL,
	"fake" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shift4_sbx_txn_kind_ck" CHECK ("shift4_sandbox_transactions"."kind" in ('charge','refund','token','customer')),
	CONSTRAINT "shift4_sbx_txn_status_ck" CHECK ("shift4_sandbox_transactions"."status" in ('succeeded','failed','unknown','pending','created'))
);
--> statement-breakpoint
CREATE TABLE "shift4_sandbox_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"event_type" text,
	"event_created_at" timestamp with time zone,
	"status" text DEFAULT 'received' NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"delivery_count" integer DEFAULT 1 NOT NULL,
	"object_id" text,
	"transaction_id" uuid,
	"reservation_id" uuid,
	"folio_id" uuid,
	"guest_id" uuid,
	"payload_sanitized" jsonb,
	"error" text,
	"source_ip" text,
	"correlation_id" text,
	"fake" boolean DEFAULT false NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_delivery_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "shift4_sbx_event_status_ck" CHECK ("shift4_sandbox_webhook_events"."status" in ('received','processed','ignored','rejected','failed'))
);
--> statement-breakpoint
ALTER TABLE "shift4_activity_logs" ADD COLUMN "webhook_event_id" text;--> statement-breakpoint
ALTER TABLE "shift4_errors" ADD COLUMN "environment" text;--> statement-breakpoint
ALTER TABLE "shift4_errors" ADD COLUMN "sandbox_transaction_id" uuid;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_settings" ADD CONSTRAINT "shift4_sandbox_settings_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_settings" ADD CONSTRAINT "shift4_sandbox_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_transactions" ADD CONSTRAINT "shift4_sandbox_transactions_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_transactions" ADD CONSTRAINT "shift4_sandbox_transactions_reservation_id_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_transactions" ADD CONSTRAINT "shift4_sandbox_transactions_folio_id_folios_id_fk" FOREIGN KEY ("folio_id") REFERENCES "public"."folios"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_transactions" ADD CONSTRAINT "shift4_sandbox_transactions_guest_id_guests_id_fk" FOREIGN KEY ("guest_id") REFERENCES "public"."guests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_transactions" ADD CONSTRAINT "shift4_sandbox_transactions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_webhook_events" ADD CONSTRAINT "shift4_sandbox_webhook_events_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_webhook_events" ADD CONSTRAINT "shift4_sandbox_webhook_events_transaction_id_shift4_sandbox_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."shift4_sandbox_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_webhook_events" ADD CONSTRAINT "shift4_sandbox_webhook_events_reservation_id_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_webhook_events" ADD CONSTRAINT "shift4_sandbox_webhook_events_folio_id_folios_id_fk" FOREIGN KEY ("folio_id") REFERENCES "public"."folios"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_sandbox_webhook_events" ADD CONSTRAINT "shift4_sandbox_webhook_events_guest_id_guests_id_fk" FOREIGN KEY ("guest_id") REFERENCES "public"."guests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_sandbox_settings_property_uq" ON "shift4_sandbox_settings" USING btree ("property_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_sandbox_webhook_token_uq" ON "shift4_sandbox_settings" USING btree ("webhook_token_hash");--> statement-breakpoint
CREATE INDEX "shift4_sbx_txn_property_idx" ON "shift4_sandbox_transactions" USING btree ("property_id","created_at");--> statement-breakpoint
CREATE INDEX "shift4_sbx_txn_shift4_idx" ON "shift4_sandbox_transactions" USING btree ("property_id","shift4_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_sbx_txn_request_uq" ON "shift4_sandbox_transactions" USING btree ("property_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_sbx_event_uq" ON "shift4_sandbox_webhook_events" USING btree ("property_id","event_id");--> statement-breakpoint
CREATE INDEX "shift4_sbx_event_received_idx" ON "shift4_sandbox_webhook_events" USING btree ("property_id","received_at");