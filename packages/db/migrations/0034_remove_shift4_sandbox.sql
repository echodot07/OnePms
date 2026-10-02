DROP TABLE "shift4_sandbox_settings" CASCADE;--> statement-breakpoint
DROP TABLE "shift4_sandbox_transactions" CASCADE;--> statement-breakpoint
DROP TABLE "shift4_sandbox_webhook_events" CASCADE;--> statement-breakpoint
ALTER TABLE "shift4_activity_logs" DROP COLUMN "webhook_event_id";--> statement-breakpoint
ALTER TABLE "shift4_errors" DROP COLUMN "sandbox_transaction_id";