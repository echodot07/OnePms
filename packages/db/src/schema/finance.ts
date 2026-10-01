/**
 * Money tables. RULE: rows in folio_entries, tax_transactions,
 * payment_transactions, deposit_transactions and journal_lines are never
 * updated or deleted (enforced by triggers in sql/constraints.sql).
 * Mistakes are fixed by posting a reversal/adjustment that points at the
 * original entry.
 */
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { cents, createdAt, id, tstz } from "./common.js";
import { properties, users } from "./org.js";
import { reservations, companyAccounts } from "./reservations.js";
import { guests } from "./guests.js";

// ---------------------------------------------------------------- Taxes

/** Versioned: a rate change adds a new row with a new effective_from. */
export const taxRules = pgTable(
  "tax_rules",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    code: text("code").notNull(), // previous-PMS tax code, e.g. 24000
    name: text("name").notNull(),
    postingMode: text("posting_mode").notNull().default("per_posting"),
    sortOrder: integer("sort_order").notNull().default(0),
    /** Percent, e.g. 7.4250. Use flatAmountCents instead for per-night fees. */
    ratePercent: numeric("rate_percent", { precision: 7, scale: 4 }),
    flatAmountCents: cents("flat_amount_cents"),
    appliesTo: text("applies_to").notNull().default("room"), // room | all | fee
    /** Long-stay exemption: tax stops after this many consecutive nights. */
    exemptAfterNights: integer("exempt_after_nights"),
    /** Whether the exemption is refunded back to night one once reached. */
    exemptionRetroactive: boolean("exemption_retroactive").notNull().default(false),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    effectiveTo: date("effective_to", { mode: "string" }),
    approvalId: uuid("approval_id"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("tax_rules_lookup_idx").on(t.propertyId, t.code, t.effectiveFrom)],
);

// ---------------------------------------------------------------- Folios

export const folioStatus = pgEnum("folio_status", ["open", "closed", "transferred"]);

export const folios = pgTable(
  "folios",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    folioNumber: text("folio_number").notNull(),
    reservationId: uuid("reservation_id").references(() => reservations.id),
    /** Null reservation = house/city-ledger folio for a company. */
    companyAccountId: uuid("company_account_id").references(() => companyAccounts.id),
    guestId: uuid("guest_id").references(() => guests.id),
    label: text("label").notNull().default("Guest"), // Guest, Company, Incidentals
    status: folioStatus("status").notNull().default("open"),
    closedAt: tstz("closed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("folios_property_number_uq").on(t.propertyId, t.folioNumber),
    index("folios_reservation_idx").on(t.reservationId),
  ],
);

export const folioEntryKind = pgEnum("folio_entry_kind", [
  "room",
  "tax",
  "fee",
  "incidental",
  "payment",
  "refund",
  "adjustment",
  "reversal",
  "transfer_in",
  "transfer_out",
]);

/**
 * The ledger. Positive = charge (guest owes more), negative = credit.
 * Balance = SUM(amount_cents). Never edited, never deleted.
 */
export const folioEntries = pgTable(
  "folio_entries",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    folioId: uuid("folio_id").notNull().references(() => folios.id),
    kind: folioEntryKind("kind").notNull(),
    transactionCode: text("transaction_code").notNull(), // RM, TAX-ST, PARK, PMT-CC ...
    description: text("description").notNull(),
    amountCents: cents("amount_cents").notNull(),
    businessDate: date("business_date", { mode: "string" }).notNull(),
    /** For room/tax: the night the charge is for. */
    stayDate: date("stay_date", { mode: "string" }),
    /** Points at the entry being reversed/adjusted. */
    reversesEntryId: uuid("reverses_entry_id"),
    paymentTransactionId: uuid("payment_transaction_id"),
    taxRuleId: uuid("tax_rule_id").references(() => taxRules.id),
    /**
     * Idempotency: e.g. "audit:2026-09-24:res_rm:<reservationRoomId>".
     * Night audit re-runs can't double-post the same night.
     */
    postingKey: text("posting_key").notNull(),
    approvalId: uuid("approval_id"),
    postedBy: uuid("posted_by").references(() => users.id),
    postedBySystem: text("posted_by_system"), // night_audit | shr | shift4
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("folio_entries_posting_key_uq").on(t.propertyId, t.postingKey),
    index("folio_entries_folio_idx").on(t.folioId, t.createdAt),
    index("folio_entries_business_date_idx").on(t.propertyId, t.businessDate),
  ],
);

/** Tax detail for reporting/remittance, one row per tax line posted. */
export const taxTransactions = pgTable(
  "tax_transactions",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    folioEntryId: uuid("folio_entry_id").notNull().references(() => folioEntries.id),
    taxRuleId: uuid("tax_rule_id").notNull().references(() => taxRules.id),
    taxableAmountCents: cents("taxable_amount_cents").notNull(),
    taxAmountCents: cents("tax_amount_cents").notNull(),
    isExempt: boolean("is_exempt").notNull().default(false),
    exemptReason: text("exempt_reason"), // long_stay, company_exempt, government
    businessDate: date("business_date", { mode: "string" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("tax_transactions_date_idx").on(t.propertyId, t.businessDate, t.taxRuleId)],
);

// ---------------------------------------------------------------- Payments (Shift4)

/**
 * Saved card = Shift4 token + safe display info ONLY.
 * No card number, no CVV, ever (a CHECK blocks 13-19 digit strings).
 */
export const paymentMethods = pgTable(
  "payment_methods",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    guestId: uuid("guest_id").references(() => guests.id),
    companyAccountId: uuid("company_account_id").references(() => companyAccounts.id),
    processor: text("processor").notNull().default("shift4"),
    processorToken: text("processor_token").notNull(),
    brand: text("brand"), // VISA, MC, AMEX, DISC
    last4: text("last4"),
    expMonth: integer("exp_month"),
    expYear: integer("exp_year"),
    cardholderName: text("cardholder_name"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("payment_methods_token_uq").on(t.processor, t.processorToken),
    check("payment_methods_last4_only", sql`${t.last4} IS NULL OR ${t.last4} ~ '^[0-9]{4}$'`),
    check("payment_methods_token_not_pan", sql`${t.processorToken} !~ '^[0-9]{13,19}$'`),
  ],
);

export const paymentTxnType = pgEnum("payment_txn_type", [
  "authorization",
  "incremental_authorization",
  "capture",
  "sale",
  "void",
  "refund",
  "cash",
  "check",
  "direct_bill",
]);

export const paymentTxnStatus = pgEnum("payment_txn_status", [
  "pending", // sent to Shift4, no answer yet
  "approved",
  "declined",
  "error",
  "unknown", // timeout: must be resolved by lookup before retrying
]);

export const paymentTransactions = pgTable(
  "payment_transactions",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    folioId: uuid("folio_id").references(() => folios.id),
    paymentMethodId: uuid("payment_method_id").references(() => paymentMethods.id),
    type: paymentTxnType("type").notNull(),
    status: paymentTxnStatus("status").notNull(),
    amountCents: cents("amount_cents").notNull(),
    /** For capture/void/refund/incremental: the original transaction. */
    parentTransactionId: uuid("parent_transaction_id"),
    /** Same key = same request. Sent to Shift4 so retries never double-charge. */
    idempotencyKey: text("idempotency_key").notNull(),
    cardPresent: boolean("card_present").notNull().default(false),
    terminalId: text("terminal_id"),
    /** Front-desk station and payment terminal (devices row) used, if any. */
    stationId: uuid("station_id"),
    deviceId: uuid("device_id"),
    processorReference: text("processor_reference"), // Shift4 invoice / transaction id
    authCode: text("auth_code"),
    responseCode: text("response_code"),
    responseMessage: text("response_message"),
    /** Raw processor response with any card data stripped before saving. */
    processorResponse: jsonb("processor_response"),
    mode: text("mode").notNull().default("simulate"), // simulate | sandbox | production
    businessDate: date("business_date", { mode: "string" }).notNull(),
    settlementBatchId: uuid("settlement_batch_id"),
    cashShiftId: uuid("cash_shift_id"),
    /** How money moved: card | cash | check. */
    method: text("method").notNull().default("card"),
    /** Safe display only: brand + last 4 digits. */
    cardBrand: text("card_brand"),
    cardLast4: text("card_last4"),
    /** What it was for: folio | deposit. */
    purpose: text("purpose").notNull().default("folio"),
    reason: text("reason"),
    approvalId: uuid("approval_id"),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("payment_transactions_idem_uq").on(t.propertyId, t.idempotencyKey),
    index("payment_transactions_folio_idx").on(t.folioId),
    index("payment_transactions_date_idx").on(t.propertyId, t.businessDate),
    check("payment_transactions_amount_nonneg", sql`${t.amountCents} >= 0`),
    check("payment_transactions_last4_only", sql`${t.cardLast4} IS NULL OR ${t.cardLast4} ~ '^[0-9]{4}$'`),
  ],
);

/**
 * Status changes for payment_transactions (e.g. pending -> approved) are
 * recorded here instead of editing the original row.
 */
export const paymentTransactionUpdates = pgTable("payment_transaction_updates", {
  id: id(),
  paymentTransactionId: uuid("payment_transaction_id")
    .notNull()
    .references(() => paymentTransactions.id),
  status: paymentTxnStatus("status").notNull(),
  processorReference: text("processor_reference"),
  responseCode: text("response_code"),
  responseMessage: text("response_message"),
  source: text("source").notNull(), // api_response | webhook | lookup
  createdAt: createdAt(),
});

export const settlementBatches = pgTable("settlement_batches", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  /** OnePMS batch number, 1, 2, 3 … per property. */
  pmsBatchNumber: integer("pms_batch_number"),
  businessDate: date("business_date", { mode: "string" }).notNull(),
  processorBatchId: text("processor_batch_id"),
  /** PMS totals when the batch was closed (sales + captures, refunds, voids). */
  expectedTotalCents: cents("expected_total_cents").notNull(),
  grossSalesCents: cents("gross_sales_cents"),
  refundsCents: cents("refunds_cents"),
  voidsCents: cents("voids_cents"),
  transactionCount: integer("transaction_count"),
  processorTotalCents: cents("processor_total_cents"),
  bankDepositCents: cents("bank_deposit_cents"),
  bankDepositDate: date("bank_deposit_date", { mode: "string" }),
  /** open | submitted | settled | mismatch (processor/bank differs) | held (night audit check: card transactions don't match the folios) */
  status: text("status").notNull().default("open"),
  mode: text("mode").notNull().default("simulate"),
  closedBy: uuid("closed_by").references(() => users.id),
  closedAt: tstz("closed_at"),
  settledAt: tstz("settled_at"),
  reconciledBy: uuid("reconciled_by").references(() => users.id),
  reconciledAt: tstz("reconciled_at"),
  /** Night audit check before settling: every card transaction matched against the folios and deposits. */
  matchCheck: jsonb("match_check"),
  createdAt: createdAt(),
});

/**
 * Append-only reconciliation notes: what the processor and the bank said
 * for a batch, and the difference against OnePMS. Recording a difference
 * never changes a payment or folio.
 */
export const settlementReconciliations = pgTable("settlement_reconciliations", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  batchId: uuid("batch_id").notNull().references(() => settlementBatches.id),
  pmsTotalCents: cents("pms_total_cents").notNull(),
  processorTotalCents: cents("processor_total_cents"),
  bankDepositCents: cents("bank_deposit_cents"),
  bankDepositDate: date("bank_deposit_date", { mode: "string" }),
  processorDifferenceCents: cents("processor_difference_cents"),
  bankDifferenceCents: cents("bank_difference_cents"),
  source: text("source").notNull().default("manual"), // manual | processor_api
  note: text("note"),
  createdBy: uuid("created_by").references(() => users.id),
  createdAt: createdAt(),
});

export const chargebacks = pgTable("chargebacks", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  paymentTransactionId: uuid("payment_transaction_id").references(() => paymentTransactions.id),
  caseNumber: text("case_number").notNull(),
  amountCents: cents("amount_cents").notNull(),
  reason: text("reason"),
  respondBy: date("respond_by", { mode: "string" }),
  status: text("status").notNull().default("open"), // open | responded | won | lost
  notes: text("notes"),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------- Deposits

export const securityDeposits = pgTable("security_deposits", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  reservationId: uuid("reservation_id").notNull().references(() => reservations.id),
  requiredCents: cents("required_cents").notNull(),
  status: text("status").notNull().default("pending"), // pending | held | partially_returned | returned | forfeited
  createdAt: createdAt(),
});

/** Deposit ledger: held (+), applied/returned/forfeited (-). Append-only. */
export const depositTransactions = pgTable(
  "deposit_transactions",
  {
    id: id(),
    securityDepositId: uuid("security_deposit_id")
      .notNull()
      .references(() => securityDeposits.id),
    kind: text("kind").notNull(), // hold | apply_to_folio | return | forfeit
    amountCents: cents("amount_cents").notNull(),
    businessDate: date("business_date", { mode: "string" }).notNull(),
    paymentTransactionId: uuid("payment_transaction_id").references(() => paymentTransactions.id),
    folioEntryId: uuid("folio_entry_id").references(() => folioEntries.id),
    reason: text("reason"),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    createdBy: uuid("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
);

// ---------------------------------------------------------------- Cash drawers

export const cashShifts = pgTable("cash_shifts", {
  id: id(),
  propertyId: uuid("property_id").notNull().references(() => properties.id),
  drawerName: text("drawer_name").notNull(), // "Front Desk 1"
  userId: uuid("user_id").notNull().references(() => users.id),
  businessDate: date("business_date", { mode: "string" }).notNull(),
  openingFloatCents: cents("opening_float_cents").notNull(),
  openedAt: tstz("opened_at").notNull().defaultNow(),
  closedAt: tstz("closed_at"),
  expectedCashCents: cents("expected_cash_cents"),
  countedCashCents: cents("counted_cash_cents"),
  varianceCents: cents("variance_cents"),
  varianceApprovalId: uuid("variance_approval_id"),
  varianceNote: text("variance_note"),
  closedBy: uuid("closed_by").references(() => users.id),
});

// ---------------------------------------------------------------- Accounting

export const glAccounts = pgTable(
  "gl_accounts",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    code: text("code").notNull(), // 4000 Room Revenue, 2100 Sales Tax Payable ...
    name: text("name").notNull(),
    type: text("type").notNull(), // asset | liability | revenue | expense | equity
  },
  (t) => [uniqueIndex("gl_accounts_uq").on(t.propertyId, t.code)],
);

/** Maps each transaction code (RM, TAX-ST, PMT-CC) to debit/credit accounts. */
export const transactionCodes = pgTable(
  "transaction_codes",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    debitAccountId: uuid("debit_account_id").notNull().references(() => glAccounts.id),
    creditAccountId: uuid("credit_account_id").notNull().references(() => glAccounts.id),
    /** room | tax | fee | payment | deposit */
    category: text("category").notNull().default("fee"),
    /** Shown in "Post charge" for staff (fees like pet or late checkout). */
    userPostable: boolean("user_postable").notNull().default(false),
    defaultAmountCents: cents("default_amount_cents"),
    isActive: boolean("is_active").notNull().default(true),
  },
  (t) => [uniqueIndex("transaction_codes_uq").on(t.propertyId, t.code)],
);

export const journalEntries = pgTable(
  "journal_entries",
  {
    id: id(),
    propertyId: uuid("property_id").notNull().references(() => properties.id),
    businessDate: date("business_date", { mode: "string" }).notNull(),
    source: text("source").notNull(), // night_audit | manual | settlement
    sourceRef: text("source_ref").notNull(), // idempotency, e.g. "audit:2026-09-24"
    memo: text("memo"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("journal_entries_source_uq").on(t.propertyId, t.source, t.sourceRef)],
);

/** Debits and credits. Each journal entry must total zero (checked by trigger). */
export const journalLines = pgTable(
  "journal_lines",
  {
    id: id(),
    journalEntryId: uuid("journal_entry_id").notNull().references(() => journalEntries.id),
    glAccountId: uuid("gl_account_id").notNull().references(() => glAccounts.id),
    debitCents: cents("debit_cents").notNull().default(0),
    creditCents: cents("credit_cents").notNull().default(0),
  },
  (t) => [
    check(
      "journal_lines_one_side",
      sql`(${t.debitCents} >= 0 AND ${t.creditCents} >= 0) AND (${t.debitCents} = 0 OR ${t.creditCents} = 0)`,
    ),
  ],
);
