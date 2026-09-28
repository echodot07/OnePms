ALTER TABLE "company_accounts" ADD COLUMN "contact_name" text;--> statement-breakpoint
ALTER TABLE "company_accounts" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "company_accounts" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "company_accounts" ADD COLUMN "rate_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "company_accounts" ADD COLUMN "notes" text;--> statement-breakpoint
ALTER TABLE "company_accounts" ADD COLUMN "is_active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "company_accounts" ADD COLUMN "updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD COLUMN "status" text DEFAULT 'definite' NOT NULL;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD COLUMN "contact_name" text;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD COLUMN "contact_email" text;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD COLUMN "contact_phone" text;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD COLUMN "notes" text;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD COLUMN "updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "company_accounts" ADD CONSTRAINT "company_accounts_rate_plan_id_rate_plans_id_fk" FOREIGN KEY ("rate_plan_id") REFERENCES "public"."rate_plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_blocks" ADD CONSTRAINT "group_blocks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "group_blocks_property_code_uq" ON "group_blocks" USING btree ("property_id","code");--> statement-breakpoint
ALTER TABLE "group_blocks" ADD CONSTRAINT "group_blocks_status_ck" CHECK ("group_blocks"."status" in ('tentative','definite','cancelled'));--> statement-breakpoint
ALTER TABLE "group_blocks" ADD CONSTRAINT "group_blocks_dates_ck" CHECK ("group_blocks"."end_date" > "group_blocks"."start_date");