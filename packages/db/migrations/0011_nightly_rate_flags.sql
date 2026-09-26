ALTER TABLE "reservation_nightly_rates" ADD COLUMN "rate_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "reservation_nightly_rates" ADD COLUMN "is_complimentary" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reservation_nightly_rates" ADD COLUMN "is_override" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reservation_nightly_rates" ADD COLUMN "is_confidential" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reservation_nightly_rates" ADD CONSTRAINT "reservation_nightly_rates_rate_plan_id_rate_plans_id_fk" FOREIGN KEY ("rate_plan_id") REFERENCES "public"."rate_plans"("id") ON DELETE no action ON UPDATE no action;