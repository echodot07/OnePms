CREATE TABLE "property_websites" (
	"property_id" uuid PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"published" boolean DEFAULT false NOT NULL,
	"headline" text,
	"about" text,
	"phone" text,
	"email" text,
	"address" text,
	"amenities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"policies" text,
	"accent_color" text DEFAULT '#2563eb' NOT NULL,
	"hero_image_id" uuid,
	"room_types" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"booking_enabled" boolean DEFAULT true NOT NULL,
	"card_required" boolean DEFAULT true NOT NULL,
	"rate_plan_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"min_lead_days" integer DEFAULT 0 NOT NULL,
	"max_nights" integer DEFAULT 30 NOT NULL,
	"max_adults" integer DEFAULT 4 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone,
	CONSTRAINT "property_websites_slug_ck" CHECK ("property_websites"."slug" ~ '^[a-z0-9][a-z0-9-]{1,40}$')
);
--> statement-breakpoint
CREATE TABLE "website_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"content_type" text NOT NULL,
	"data" "bytea" NOT NULL,
	"bytes" integer NOT NULL,
	"caption" text,
	"in_gallery" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "website_images_type_ck" CHECK ("website_images"."content_type" in ('image/jpeg','image/png','image/webp'))
);
--> statement-breakpoint
ALTER TABLE "property_websites" ADD CONSTRAINT "property_websites_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "property_websites" ADD CONSTRAINT "property_websites_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "website_images" ADD CONSTRAINT "website_images_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "website_images" ADD CONSTRAINT "website_images_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "property_websites_slug_uq" ON "property_websites" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "website_images_property_idx" ON "website_images" USING btree ("property_id","sort_order");