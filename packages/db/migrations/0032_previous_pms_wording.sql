-- Neutral wording: labels no longer name another PMS vendor.
-- Only rows still holding the original starting text are changed, so anything the owner renamed is kept.
-- Posted folio lines and the change history are never rewritten (they are permanent records).
UPDATE "permissions" SET "description" = 'Import data from a previous PMS' WHERE "code" = 'data.import' AND "description" = 'Import data from Jonas Chorum';--> statement-breakpoint
UPDATE "gl_accounts" SET "name" = 'Conversion clearing (previous PMS opening balances)' WHERE "code" = '3900' AND "name" = 'Conversion clearing (Jonas opening balances)';--> statement-breakpoint
UPDATE "transaction_codes" SET "name" = 'Opening balance from previous PMS' WHERE "code" = 'OPEN-BAL' AND "name" = 'Opening balance from Jonas';--> statement-breakpoint
UPDATE "guests" SET "do_not_rent_reason" = 'Imported from previous PMS' WHERE "do_not_rent_reason" = 'Imported from Jonas';
