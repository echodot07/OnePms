ALTER TABLE "reservations" ADD COLUMN "tax_exempt" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "tax_exempt_reason" text;--> statement-breakpoint
ALTER TABLE "reservations" ADD COLUMN "tax_exempt_id" text;