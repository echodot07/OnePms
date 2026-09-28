CREATE TABLE "platform_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"method" text NOT NULL,
	"months" integer DEFAULT 1 NOT NULL,
	"reference" text,
	"note" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"period_from" text,
	"period_to" text,
	"reported_by" uuid,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"reject_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_payments_status_ck" CHECK ("platform_payments"."status" in ('pending','confirmed','rejected')),
	CONSTRAINT "platform_payments_method_ck" CHECK ("platform_payments"."method" in ('cash','cash_app','venmo','zelle','other')),
	CONSTRAINT "platform_payments_amount_ck" CHECK ("platform_payments"."amount_cents" > 0),
	CONSTRAINT "platform_payments_months_ck" CHECK ("platform_payments"."months" between 1 and 24)
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"id" text PRIMARY KEY DEFAULT 'main' NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "renewal_notice_for" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "expired_notice_for" text;--> statement-breakpoint
ALTER TABLE "platform_payments" ADD CONSTRAINT "platform_payments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_payments" ADD CONSTRAINT "platform_payments_reported_by_users_id_fk" FOREIGN KEY ("reported_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_payments" ADD CONSTRAINT "platform_payments_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_payments_org_idx" ON "platform_payments" USING btree ("organization_id","created_at");