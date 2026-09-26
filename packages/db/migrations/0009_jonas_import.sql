ALTER TABLE "reservations" ADD COLUMN "legacy_confirmation" text;--> statement-breakpoint
ALTER TABLE "import_batches" ADD COLUMN "headers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "import_batches" ADD COLUMN "mapping" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "import_batches" ADD COLUMN "options" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "import_batches" ADD COLUMN "original_file" text;--> statement-breakpoint
ALTER TABLE "import_batches" ADD COLUMN "imported_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "reservations_legacy_conf_uq" ON "reservations" USING btree ("property_id","legacy_confirmation");