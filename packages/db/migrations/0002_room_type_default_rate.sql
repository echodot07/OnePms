ALTER TABLE "room_types" ADD COLUMN "default_rate_cents" bigint;
--> statement-breakpoint
UPDATE "room_types" SET "default_rate_cents" = CASE "code" WHEN 'QBSK' THEN 7500 WHEN 'QBSKA' THEN 7500 WHEN 'DQBSK' THEN 8000 WHEN 'PQSK' THEN 9000 END WHERE "default_rate_cents" IS NULL AND "code" IN ('QBSK','QBSKA','DQBSK','PQSK');
