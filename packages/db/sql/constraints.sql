-- OnePMS safety rules enforced by Postgres itself (not just app code).
-- Applied as a custom migration after the generated table migrations:
--   npx drizzle-kit generate --custom --name=constraints   then paste this file in.
-- Each statement must be followed by a "statement-breakpoint" marker line.

CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint

------------------------------------------------------------------------------
-- 1. No double-booked rooms: two active stays can't overlap on one room.
------------------------------------------------------------------------------
ALTER TABLE reservation_rooms
  ADD CONSTRAINT reservation_rooms_no_overlap
  EXCLUDE USING gist (
    room_id WITH =,
    daterange(start_date, end_date, '[)') WITH &&
  ) WHERE (room_id IS NOT NULL AND state = 'active');
--> statement-breakpoint

------------------------------------------------------------------------------
-- 2. Append-only tables: UPDATE and DELETE are rejected.
------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION onepms_reject_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: post a reversal/adjustment instead of %',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'folio_entries',
    'tax_transactions',
    'deposit_transactions',
    'journal_entries',
    'journal_lines',
    'audit_log',
    'reservation_events',
    'room_status_history',
    'payment_transaction_updates',
    'crs_delivery_attempts'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I
         FOR EACH ROW EXECUTE FUNCTION onepms_reject_change()',
      t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %I
         FOR EACH STATEMENT EXECUTE FUNCTION onepms_reject_change()',
      t || '_no_truncate', t);
  END LOOP;
END $$;
--> statement-breakpoint

------------------------------------------------------------------------------
-- 3. Payment transactions: never deleted. While pending/unknown, only the
--    processor result may be filled in. Once final, only settlement_batch_id
--    may be set (once).
------------------------------------------------------------------------------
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
     -- method/purpose/card_brand/card_last4/cash_shift_id added in migration 0005
     THEN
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
--> statement-breakpoint

CREATE TRIGGER payment_transactions_guard
  BEFORE UPDATE OR DELETE ON payment_transactions
  FOR EACH ROW EXECUTE FUNCTION onepms_payment_txn_guard();
--> statement-breakpoint

------------------------------------------------------------------------------
-- 4. Folio entries must point at an open folio.
------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION onepms_folio_open_check() RETURNS trigger AS $$
BEGIN
  IF (SELECT status FROM folios WHERE id = NEW.folio_id) <> 'open' THEN
    RAISE EXCEPTION 'folio % is not open', NEW.folio_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER folio_entries_open_folio
  BEFORE INSERT ON folio_entries
  FOR EACH ROW EXECUTE FUNCTION onepms_folio_open_check();
--> statement-breakpoint

------------------------------------------------------------------------------
-- 5. Every journal entry balances (debits = credits), checked at COMMIT.
------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION onepms_journal_balanced() RETURNS trigger AS $$
DECLARE diff bigint;
BEGIN
  SELECT COALESCE(SUM(debit_cents), 0) - COALESCE(SUM(credit_cents), 0)
    INTO diff FROM journal_lines WHERE journal_entry_id = NEW.journal_entry_id;
  IF diff <> 0 THEN
    RAISE EXCEPTION 'journal entry % out of balance by % cents', NEW.journal_entry_id, diff;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE CONSTRAINT TRIGGER journal_lines_balanced
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION onepms_journal_balanced();
