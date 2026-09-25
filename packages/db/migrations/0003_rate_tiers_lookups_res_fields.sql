CREATE TABLE "lookup_values" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"list" text NOT NULL,
	"code" text NOT NULL,
	"label" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_plan_prices" (
	"rate_plan_id" uuid NOT NULL,
	"room_type_id" uuid NOT NULL,
	"nightly_cents" bigint NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rate_plan_prices_nonneg" CHECK ("rate_plan_prices"."nightly_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "phone_type" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "city" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "postal_code" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "country" text DEFAULT 'US';--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "id_type" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "id_last4" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "vip_code" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "email_opt_out" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "opt_out_reason" text;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "communication_opt_in" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "do_not_share" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "is_private" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "default_payment_type" text;--> statement-breakpoint
ALTER TABLE "rate_plans" ADD COLUMN "auto_select" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "rate_plans" ADD COLUMN "min_nights" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "rate_plans" ADD COLUMN "max_nights" integer;--> statement-breakpoint
ALTER TABLE "rate_plans" ADD COLUMN "price_unit" text DEFAULT 'night' NOT NULL;--> statement-breakpoint
ALTER TABLE "rate_plans" ADD COLUMN "sort_order" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "children_under" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "payment_type" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "billing_reference" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "next_payment_due" date;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "eta" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "travel_agent" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "booker" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "corporate_name" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "comments" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "has_no_vehicle" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "license_plate" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "plate_region" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "vehicle_description" text;--> statement-breakpoint
ALTER TABLE "lookup_values" ADD CONSTRAINT "lookup_values_property_id_properties_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."properties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rate_plan_prices" ADD CONSTRAINT "rate_plan_prices_rate_plan_id_rate_plans_id_fk" FOREIGN KEY ("rate_plan_id") REFERENCES "public"."rate_plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rate_plan_prices" ADD CONSTRAINT "rate_plan_prices_room_type_id_room_types_id_fk" FOREIGN KEY ("room_type_id") REFERENCES "public"."room_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rate_plan_prices" ADD CONSTRAINT "rate_plan_prices_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "lookup_values_uq" ON "lookup_values" USING btree ("property_id","list","code");--> statement-breakpoint
CREATE UNIQUE INDEX "rate_plan_prices_pk" ON "rate_plan_prices" USING btree ("rate_plan_id","room_type_id");--> statement-breakpoint
INSERT INTO "rate_plan_prices" ("rate_plan_id","room_type_id","nightly_cents") SELECT rp."id", rt."id", rt."default_rate_cents" FROM "room_types" rt JOIN "rate_plans" rp ON rp."property_id" = rt."property_id" AND rp."code" = 'BAR' WHERE rt."default_rate_cents" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "room_types" DROP COLUMN "default_rate_cents";--> statement-breakpoint
ALTER TABLE "rate_plans" ADD CONSTRAINT "rate_plans_nights_valid" CHECK ("rate_plans"."min_nights" >= 1 AND ("rate_plans"."max_nights" IS NULL OR "rate_plans"."max_nights" >= "rate_plans"."min_nights"));