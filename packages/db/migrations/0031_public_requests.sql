CREATE TABLE "public_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"topic" text NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"phone" text,
	"hotel_name" text,
	"message" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"admin_note" text,
	"due_at" timestamp with time zone,
	"handled_by" uuid,
	"handled_at" timestamp with time zone,
	"ip_address" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "public_requests_kind_ck" CHECK ("public_requests"."kind" in ('contact','privacy')),
	CONSTRAINT "public_requests_status_ck" CHECK ("public_requests"."status" in ('open','in_progress','done','rejected'))
);
--> statement-breakpoint
ALTER TABLE "public_requests" ADD CONSTRAINT "public_requests_handled_by_users_id_fk" FOREIGN KEY ("handled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "public_requests_status_idx" ON "public_requests" USING btree ("status","created_at");