CREATE TABLE "platform_access_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code_hash" text NOT NULL,
	"code_hint" text NOT NULL,
	"label" text NOT NULL,
	"email" text,
	"plan_price_cents" bigint,
	"expires_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"used_at" timestamp with time zone,
	"organization_id" uuid,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"revoke_reason" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_access_codes_status_ck" CHECK ("platform_access_codes"."status" in ('active','used','revoked'))
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "suspend_reason" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "plan_price_cents" bigint;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "billing_status" text DEFAULT 'trial' NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "paid_through" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "billing_notes" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "access_code_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "is_super_admin" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "must_change_password" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_access_codes" ADD CONSTRAINT "platform_access_codes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_access_codes" ADD CONSTRAINT "platform_access_codes_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_access_codes" ADD CONSTRAINT "platform_access_codes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "platform_access_codes_hash_uq" ON "platform_access_codes" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "platform_access_codes_created_idx" ON "platform_access_codes" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "properties_one_per_org_uq" ON "properties" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_status_ck" CHECK ("organizations"."status" in ('active','suspended'));--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_billing_ck" CHECK ("organizations"."billing_status" in ('trial','active','past_due','cancelled'));