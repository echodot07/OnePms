CREATE TABLE "ota_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"mode" text DEFAULT 'off' NOT NULL,
	"ota_hotel_id" text,
	"room_map" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rate_map" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"notes" text,
	"last_test_at" timestamp with time zone,
	"last_test_result" text,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone,
	CONSTRAINT "ota_connections_channel_ck" CHECK ("ota_connections"."channel" in ('expedia','booking_com')),
	CONSTRAINT "ota_connections_mode_ck" CHECK ("ota_connections"."mode" in ('off','test'))
);
--> statement-breakpoint
ALTER TABLE "ota_connections" ADD CONSTRAINT "ota_connections_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ota_connections" ADD CONSTRAINT "ota_connections_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ota_connections_property_channel_uq" ON "ota_connections" USING btree ("property_id","channel");