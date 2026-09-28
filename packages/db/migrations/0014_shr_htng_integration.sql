CREATE TABLE "integration_certification_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"integration_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"test_key" text NOT NULL,
	"status" text NOT NULL,
	"evidence" text,
	"test_run_id" uuid,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"integration" text DEFAULT 'shr_htng' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"environment" text DEFAULT 'disabled' NOT NULL,
	"hotel_code" text,
	"chain_code" text,
	"remote_property_id" text,
	"username" text,
	"password_enc" text,
	"endpoint" text,
	"inbound_username" text,
	"inbound_password_enc" text,
	"auth_mode" text DEFAULT 'wsse_text' NOT NULL,
	"allowed_ips" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"timeout_ms" integer DEFAULT 30000 NOT NULL,
	"last_success_at" timestamp with time zone,
	"last_inbound_at" timestamp with time zone,
	"last_reservation_at" timestamp with time zone,
	"last_ari_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"auth_failures" integer DEFAULT 0 NOT NULL,
	"uat_completed_at" timestamp with time zone,
	"uat_completed_by" uuid,
	"production_activated_at" timestamp with time zone,
	"production_activated_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_test_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"integration_id" uuid,
	"environment" text NOT NULL,
	"run_group" uuid,
	"test" text NOT NULL,
	"result" text NOT NULL,
	"message_id" text,
	"reservation_id" uuid,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"failure_reason" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "crs_mappings_local_uq";--> statement-breakpoint
DROP INDEX "crs_mappings_remote_uq";--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "external_reservation_id" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "channel_confirmation" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "is_test" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "integration_environment" text;--> statement-breakpoint
ALTER TABLE "crs_dead_letters" ADD COLUMN "property_id" uuid;--> statement-breakpoint
ALTER TABLE "crs_dead_letters" ADD COLUMN "remote_code" text;--> statement-breakpoint
ALTER TABLE "crs_dead_letters" ADD COLUMN "external_reservation_id" text;--> statement-breakpoint
ALTER TABLE "crs_dead_letters" ADD COLUMN "detail" text;--> statement-breakpoint
ALTER TABLE "crs_dead_letters" ADD COLUMN "resolution_note" text;--> statement-breakpoint
ALTER TABLE "crs_mappings" ADD COLUMN "local_id" uuid;--> statement-breakpoint
ALTER TABLE "crs_mappings" ADD COLUMN "scope" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "crs_mappings" ADD COLUMN "currency" text;--> statement-breakpoint
ALTER TABLE "crs_mappings" ADD COLUMN "send_ari" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "crs_mappings" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "integration_id" uuid;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "external_reservation_id" text;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "operation" text;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "payload_hash" text;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "request_xml" text;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "response_xml" text;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "http_status" integer;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "mapping_result" jsonb;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "db_result" jsonb;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "is_test" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_certification_results" ADD CONSTRAINT "integration_certification_results_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_certification_results" ADD CONSTRAINT "integration_certification_results_integration_id_integration_connections_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integration_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_certification_results" ADD CONSTRAINT "integration_certification_results_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_uat_completed_by_users_id_fk" FOREIGN KEY ("uat_completed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_production_activated_by_users_id_fk" FOREIGN KEY ("production_activated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_test_runs" ADD CONSTRAINT "integration_test_runs_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_test_runs" ADD CONSTRAINT "integration_test_runs_integration_id_integration_connections_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integration_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_test_runs" ADD CONSTRAINT "integration_test_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_cert_uq" ON "integration_certification_results" USING btree ("property_id","integration_id","environment","test_key");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_connections_uq" ON "integration_connections" USING btree ("property_id","integration");--> statement-breakpoint
CREATE INDEX "integration_test_runs_idx" ON "integration_test_runs" USING btree ("property_id","created_at");--> statement-breakpoint
ALTER TABLE "crs_dead_letters" ADD CONSTRAINT "crs_dead_letters_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crs_messages" ADD CONSTRAINT "crs_messages_integration_id_integration_connections_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."integration_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reservations_external_id_uq" ON "reservations" USING btree ("property_id","external_reservation_id");--> statement-breakpoint
CREATE INDEX "crs_dead_letters_open_idx" ON "crs_dead_letters" USING btree ("property_id","resolved_at");--> statement-breakpoint
CREATE INDEX "crs_messages_ext_res_idx" ON "crs_messages" USING btree ("property_id","external_reservation_id");--> statement-breakpoint
CREATE INDEX "crs_messages_created_idx" ON "crs_messages" USING btree ("property_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "crs_mappings_local_uq" ON "crs_mappings" USING btree ("property_id","crs","mapping_type","local_code","scope") WHERE mapping_type in ('room_type', 'rate_plan');--> statement-breakpoint
CREATE UNIQUE INDEX "crs_mappings_remote_uq" ON "crs_mappings" USING btree ("property_id","crs","mapping_type","remote_code","scope");--> statement-breakpoint
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_env_chk" CHECK ("environment" in ('disabled', 'mock', 'shadow', 'uat', 'production'));--> statement-breakpoint
ALTER TABLE "integration_connections" ADD CONSTRAINT "integration_connections_prod_chk" CHECK ("environment" <> 'production' OR "production_activated_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "integration_test_runs" ADD CONSTRAINT "integration_test_runs_result_chk" CHECK ("result" in ('passed', 'failed'));
