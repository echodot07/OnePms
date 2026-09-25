ALTER TABLE "reservations" ADD COLUMN "rate_plan_locked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "rate_override_cents" bigint;