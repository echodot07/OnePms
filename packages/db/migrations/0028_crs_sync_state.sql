CREATE TABLE "crs_sync_state" (
	"property_id" uuid PRIMARY KEY NOT NULL,
	"start_date" text NOT NULL,
	"snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"last_queued_at" timestamp with time zone,
	"last_queued" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "crs_sync_state" ADD CONSTRAINT "crs_sync_state_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;