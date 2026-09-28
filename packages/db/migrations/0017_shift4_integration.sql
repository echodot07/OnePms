CREATE TABLE "shift4_activity_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"actor_user_id" uuid,
	"actor_system" text,
	"operation" text NOT NULL,
	"environment" text NOT NULL,
	"endpoint_category" text NOT NULL,
	"method" text,
	"path" text,
	"invoice" text,
	"reservation_id" uuid,
	"folio_id" uuid,
	"amount_cents" bigint,
	"device_id" uuid,
	"http_status" integer,
	"result" text NOT NULL,
	"duration_ms" integer,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"correlation_id" text NOT NULL,
	"request_sanitized" jsonb,
	"response_sanitized" jsonb,
	"is_test" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shift4_certification_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"test_key" text NOT NULL,
	"mode" text NOT NULL,
	"result" text NOT NULL,
	"details" jsonb,
	"evidence" text,
	"correlation_id" text,
	"shift4_transaction_id" uuid,
	"reservation_id" uuid,
	"folio_id" uuid,
	"duration_ms" integer,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shift4_cert_runs_result_ck" CHECK ("shift4_certification_runs"."result" in ('passed','failed','blocked'))
);
--> statement-breakpoint
CREATE TABLE "shift4_certification_status" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"status" text DEFAULT 'development' NOT NULL,
	"analyst_name" text,
	"case_ref" text,
	"script_received" boolean DEFAULT false NOT NULL,
	"start_date" date,
	"approval_date" date,
	"approved_by" text,
	"notes" text,
	"checklist" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shift4_cert_status_ck" CHECK ("shift4_certification_status"."status" in ('not_started','development','ready','in_progress','changes_required','approved','production_enabled')),
	CONSTRAINT "shift4_cert_approved_ck" CHECK ("shift4_certification_status"."status" not in ('approved','production_enabled') or ("shift4_certification_status"."approval_date" is not null and "shift4_certification_status"."analyst_name" is not null and "shift4_certification_status"."approved_by" is not null))
);
--> statement-breakpoint
CREATE TABLE "shift4_certification_tests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"key" text NOT NULL,
	"section" text NOT NULL,
	"label" text NOT NULL,
	"source" text DEFAULT 'script' NOT NULL,
	"script_ref" text,
	"description" text,
	"requires_device" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shift4_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"environment" text DEFAULT 'mock' NOT NULL,
	"method" text DEFAULT 'commerce_engine_cloud' NOT NULL,
	"timeout_seconds" integer DEFAULT 60 NOT NULL,
	"production_enabled_at" timestamp with time zone,
	"production_enabled_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shift4_connections_env_ck" CHECK ("shift4_connections"."environment" in ('mock','certification','production')),
	CONSTRAINT "shift4_connections_method_ck" CHECK ("shift4_connections"."method" in ('commerce_engine_cloud','host_direct','hybrid','utg','commerce_engine_onprem')),
	CONSTRAINT "shift4_connections_prod_ck" CHECK ("shift4_connections"."environment" <> 'production' or "shift4_connections"."production_enabled_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "shift4_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"terminal_id" text NOT NULL,
	"name" text NOT NULL,
	"location" text,
	"station_id" uuid,
	"status" text DEFAULT 'unknown' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"environment" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"is_test" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shift4_errors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"transaction_id" uuid,
	"correlation_id" text,
	"kind" text NOT NULL,
	"message" text NOT NULL,
	"operation" text,
	"retryable" boolean DEFAULT false NOT NULL,
	"is_test" boolean DEFAULT false NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"resolution" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shift4_merchant_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"access_token_enc" text NOT NULL,
	"token_hint" text,
	"correlation_id" text,
	"obtained_by" uuid,
	"obtained_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"revoke_reason" text
);
--> statement-breakpoint
CREATE TABLE "shift4_transaction_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"transaction_id" uuid NOT NULL,
	"reservation_id" uuid,
	"folio_id" uuid,
	"guest_id" uuid
);
--> statement-breakpoint
CREATE TABLE "shift4_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"payment_transaction_id" uuid,
	"operation" text NOT NULL,
	"request_key" text,
	"invoice" text,
	"parent_invoice" text,
	"amount_cents" bigint,
	"approved_cents" bigint,
	"currency" text DEFAULT 'USD' NOT NULL,
	"card_brand" text,
	"card_last4" text,
	"token_ref" text,
	"token_enc" text,
	"status" text NOT NULL,
	"needs_reconciliation" boolean DEFAULT false NOT NULL,
	"reconciled_at" timestamp with time zone,
	"reconciled_by" uuid,
	"response_code" text,
	"response_text" text,
	"http_status" integer,
	"environment" text NOT NULL,
	"device_id" uuid,
	"employee_id" uuid,
	"correlation_id" text NOT NULL,
	"is_test" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shift4_activity_logs" ADD CONSTRAINT "shift4_activity_logs_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_activity_logs" ADD CONSTRAINT "shift4_activity_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_certification_runs" ADD CONSTRAINT "shift4_certification_runs_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_certification_runs" ADD CONSTRAINT "shift4_certification_runs_shift4_transaction_id_shift4_transactions_id_fk" FOREIGN KEY ("shift4_transaction_id") REFERENCES "public"."shift4_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_certification_runs" ADD CONSTRAINT "shift4_certification_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_certification_status" ADD CONSTRAINT "shift4_certification_status_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_certification_status" ADD CONSTRAINT "shift4_certification_status_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_certification_tests" ADD CONSTRAINT "shift4_certification_tests_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_certification_tests" ADD CONSTRAINT "shift4_certification_tests_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_connections" ADD CONSTRAINT "shift4_connections_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_connections" ADD CONSTRAINT "shift4_connections_production_enabled_by_users_id_fk" FOREIGN KEY ("production_enabled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_connections" ADD CONSTRAINT "shift4_connections_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_devices" ADD CONSTRAINT "shift4_devices_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_devices" ADD CONSTRAINT "shift4_devices_station_id_stations_id_fk" FOREIGN KEY ("station_id") REFERENCES "public"."stations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_devices" ADD CONSTRAINT "shift4_devices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_errors" ADD CONSTRAINT "shift4_errors_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_errors" ADD CONSTRAINT "shift4_errors_transaction_id_shift4_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."shift4_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_errors" ADD CONSTRAINT "shift4_errors_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_merchant_tokens" ADD CONSTRAINT "shift4_merchant_tokens_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_merchant_tokens" ADD CONSTRAINT "shift4_merchant_tokens_obtained_by_users_id_fk" FOREIGN KEY ("obtained_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_merchant_tokens" ADD CONSTRAINT "shift4_merchant_tokens_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transaction_links" ADD CONSTRAINT "shift4_transaction_links_transaction_id_shift4_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."shift4_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transaction_links" ADD CONSTRAINT "shift4_transaction_links_reservation_id_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "public"."reservations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transaction_links" ADD CONSTRAINT "shift4_transaction_links_folio_id_folios_id_fk" FOREIGN KEY ("folio_id") REFERENCES "public"."folios"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transaction_links" ADD CONSTRAINT "shift4_transaction_links_guest_id_guests_id_fk" FOREIGN KEY ("guest_id") REFERENCES "public"."guests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transactions" ADD CONSTRAINT "shift4_transactions_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transactions" ADD CONSTRAINT "shift4_transactions_payment_transaction_id_payment_transactions_id_fk" FOREIGN KEY ("payment_transaction_id") REFERENCES "public"."payment_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transactions" ADD CONSTRAINT "shift4_transactions_reconciled_by_users_id_fk" FOREIGN KEY ("reconciled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transactions" ADD CONSTRAINT "shift4_transactions_device_id_shift4_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."shift4_devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shift4_transactions" ADD CONSTRAINT "shift4_transactions_employee_id_users_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shift4_activity_property_idx" ON "shift4_activity_logs" USING btree ("property_id","created_at");--> statement-breakpoint
CREATE INDEX "shift4_activity_corr_idx" ON "shift4_activity_logs" USING btree ("correlation_id");--> statement-breakpoint
CREATE INDEX "shift4_cert_runs_idx" ON "shift4_certification_runs" USING btree ("property_id","test_key","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_cert_status_property_uq" ON "shift4_certification_status" USING btree ("property_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_cert_tests_uq" ON "shift4_certification_tests" USING btree ("property_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_connections_property_uq" ON "shift4_connections" USING btree ("property_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_devices_terminal_uq" ON "shift4_devices" USING btree ("property_id","environment","terminal_id");--> statement-breakpoint
CREATE INDEX "shift4_errors_open_idx" ON "shift4_errors" USING btree ("property_id","resolved_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_tokens_active_uq" ON "shift4_merchant_tokens" USING btree ("property_id","environment") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "shift4_links_txn_idx" ON "shift4_transaction_links" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "shift4_links_res_idx" ON "shift4_transaction_links" USING btree ("reservation_id");--> statement-breakpoint
CREATE INDEX "shift4_txn_property_idx" ON "shift4_transactions" USING btree ("property_id","created_at");--> statement-breakpoint
CREATE INDEX "shift4_txn_invoice_idx" ON "shift4_transactions" USING btree ("property_id","invoice");--> statement-breakpoint
CREATE UNIQUE INDEX "shift4_txn_request_uq" ON "shift4_transactions" USING btree ("property_id","request_key") WHERE request_key is not null;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shift4_activity_logs', 'shift4_certification_runs'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION onepms_reject_change()', t || '_append_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION onepms_reject_change()', t || '_no_truncate', t);
  END LOOP;
END $$;
