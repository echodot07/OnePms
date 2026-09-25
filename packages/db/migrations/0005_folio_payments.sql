ALTER TABLE "cash_shifts" ADD COLUMN "variance_note" text;--> statement-breakpoint
ALTER TABLE "cash_shifts" ADD COLUMN "closed_by" uuid;--> statement-breakpoint
ALTER TABLE "deposit_transactions" ADD COLUMN "business_date" date NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD COLUMN "method" text DEFAULT 'card' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD COLUMN "card_brand" text;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD COLUMN "card_last4" text;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD COLUMN "purpose" text DEFAULT 'folio' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "transaction_codes" ADD COLUMN "category" text DEFAULT 'fee' NOT NULL;--> statement-breakpoint
ALTER TABLE "transaction_codes" ADD COLUMN "user_postable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "transaction_codes" ADD COLUMN "default_amount_cents" bigint;--> statement-breakpoint
ALTER TABLE "cash_shifts" ADD CONSTRAINT "cash_shifts_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_last4_only" CHECK ("payment_transactions"."card_last4" IS NULL OR "payment_transactions"."card_last4" ~ '^[0-9]{4}$');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION onepms_payment_txn_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_transactions cannot be deleted';
  END IF;

  IF NEW.id <> OLD.id OR NEW.property_id <> OLD.property_id
     OR NEW.type <> OLD.type OR NEW.amount_cents <> OLD.amount_cents
     OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.folio_id IS DISTINCT FROM OLD.folio_id
     OR NEW.payment_method_id IS DISTINCT FROM OLD.payment_method_id
     OR NEW.parent_transaction_id IS DISTINCT FROM OLD.parent_transaction_id
     OR NEW.business_date <> OLD.business_date
     OR NEW.mode <> OLD.mode
     OR NEW.method <> OLD.method OR NEW.purpose <> OLD.purpose
     OR NEW.card_brand IS DISTINCT FROM OLD.card_brand
     OR NEW.card_last4 IS DISTINCT FROM OLD.card_last4
     OR NEW.cash_shift_id IS DISTINCT FROM OLD.cash_shift_id THEN
    RAISE EXCEPTION 'payment_transactions core fields are immutable';
  END IF;

  IF OLD.status NOT IN ('pending', 'unknown') THEN
    IF NEW.status <> OLD.status
       OR NEW.processor_reference IS DISTINCT FROM OLD.processor_reference
       OR NEW.auth_code IS DISTINCT FROM OLD.auth_code
       OR NEW.response_code IS DISTINCT FROM OLD.response_code
       OR NEW.processor_response IS DISTINCT FROM OLD.processor_response THEN
      RAISE EXCEPTION 'payment transaction % is final (%)', OLD.id, OLD.status;
    END IF;
    IF OLD.settlement_batch_id IS NOT NULL
       AND NEW.settlement_batch_id IS DISTINCT FROM OLD.settlement_batch_id THEN
      RAISE EXCEPTION 'settlement batch already assigned';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;