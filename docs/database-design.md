# OnePMS Database Design — Review Draft

**Status:** Draft for owner review · 2026-09-25
**Code:** `packages/db/src/schema/` · **Safety rules:** `packages/db/sql/constraints.sql`

## 🎯 Summary

- **62 tables** in 9 groups, covering everything listed in `CLAUDE_HANDOFF.md`.
- Money is stored in **whole cents**, so there are no rounding errors.
- Every record belongs to a **property** (WELHAZ), so adding a second hotel later is easy.
- The key safety rules are enforced **by the database itself**. A bug in the app can't break them.

## ✅ Safety rules (tested, 19 of 19 passing)

| Rule | What it stops |
| --- | --- |
| No overlapping stays on one room | Two guests assigned room 307 on the same night |
| Sold rooms can't exceed rooms available | Two clerks selling the last room at once |
| Posted charges can't be edited or deleted | Changing history. Staff post a reversal instead |
| Each night's room charge has a unique key | Night audit charging a guest twice if it's re-run |
| Payments can't be deleted, and are locked once approved | Changing a payment amount after the fact |
| Same payment request key = same payment | A double-click or retry charging a card twice |
| Card numbers can't be saved | Full card numbers stored anywhere (only Shift4 tokens + last 4) |
| No charges on a closed folio | Late charges on a settled bill |
| Accounting entries must balance | Debits not equal to credits |
| Each SHR message is processed only once | Duplicate reservations from SHR retries |

## 📋 Table groups

**1️⃣ Company, staff and logins**
organizations · properties · users · passkeys · sessions · roles · permissions · role_permissions · memberships · approvals

- Each staff member has one role per hotel.
- Refunds, big discounts, tax changes and overrides create an **approval** that a manager must sign off.

**2️⃣ Rooms**
room_types · rooms · room_status_history

- Clean/dirty and in service/out of order are tracked separately, and every change is logged.

**3️⃣ Guests**
guests · guest_identifications · guest_addresses · guest_vehicles

- For IDs, only the **last 4 digits** are kept. A scan, if you take one, is stored as a document.

**4️⃣ Rates and availability**
rate_plans · daily_rates · rate_restrictions · room_type_inventory

- Supports BAR plus plans based on it (e.g. AAA = BAR − 10%).
- Min stay, closed to arrival/departure (CTA/CTD) and stop-sell can be set per night.
- Overbooking is **off by default** (limit 0). A manager can allow it per night.

**5️⃣ Reservations**
reservations · reservation_rooms · reservation_nightly_rates · reservation_occupants · reservation_events · company_accounts · group_blocks

- Room moves and extensions keep the old record, so you can always see the history.
- The nightly price the guest was quoted is locked in, even if BAR changes later.

**6️⃣ Money**
folios · folio_entries · tax_rules · tax_transactions · payment_methods · payment_transactions · payment_transaction_updates · settlement_batches · chargebacks · security_deposits · deposit_transactions · cash_shifts · gl_accounts · transaction_codes · journal_entries · journal_lines

- A tax rate change adds a new version with a start date. Old stays keep the old rate.
- The long-stay exemption (tax stops after X nights) is supported, including refunding it back to night one if you need that.
- Cash drawers record the expected amount, the counted amount and any difference. A difference needs manager approval.

**7️⃣ Housekeeping, maintenance and other operations**
housekeeping_tasks · inspections · maintenance_tickets · room_blocks · incidents · documents · notifications

**8️⃣ SHR Channel Manager**
crs_mappings · crs_messages · crs_delivery_attempts · crs_dead_letters

- Every message to or from SHR is saved, along with each send attempt.
- If a message fails for good, staff see it and fix it. It's never silently lost.

**9️⃣ Night audit, change history and the Jonas import**
business_dates · night_audits · night_audit_steps · audit_log · idempotency_keys · import_batches · import_staging_rows

- Night audit remembers each step it finished, so a re-run picks up where it stopped without posting twice.
- The change history log can't be edited, and each entry is chained to the one before it, so tampering shows.
- Jonas exports are kept **unchanged**, row by row, and matched against Jonas's own record counts and totals.

## ✅ Owner decisions (2026-09-25)

| Topic | Decision | Starting value |
| --- | --- | --- |
| Taxes | Same 4 codes as Jonas, charged per posting on room revenue | 24000 State Lodging 9.988% · 24500 City Accommodations 5% · 24600 Convention & Tourism 3.75% · 24510 Convention & Sports 3.5% (from 2024-02-20) · **Total 22.238%** |
| Security deposit | Returned after checkout | $100.00 |
| Overbooking | Off. The owner can switch it on or off | Off, limit 0 |
| Roles | Owner, Manager, Front Desk, Housekeeping, Maintenance, Night Auditor | 41 permissions, owner can change per role |
| Company billing | Not used now. The tables stay, ready for later | — |
| Long-stay tax | All 4 taxes stop after 30 nights | Nights 1–30 taxed, night 31 onward tax-free, no refund |
| Rooms | Jonas room list | 72 rooms: QBSK 47 · DQBSK 20 · QBSKA 4 (120–123) · PQSK 1 (314). Room 216 set to QBSK (not in the list, please confirm) |
| Location | Hazelwood, Missouri | Central time (America/Chicago) |
| Rates by stay length | Picked automatically; re-picked when dates change unless staff chose the rate by hand | BAR 1–6 nights (QBSK/QBSKA $75, DQBSK $80, PQSK $90) · WEEKLY 7–29 · MONTHLY 30+ (weekly/monthly prices to be entered by the owner) |
| ID numbers | Only the last 4 characters are stored | — |

**Everything is editable by the owner after launch.** Taxes, rooms, room types, rates, deposit, overbooking, roles, permissions and times all live in the database, and each will have a Settings screen. Every change is recorded in the change history. Tax changes add a new version with a start date, so past stays keep the rate they were charged.

## ❓ Still open

1. **Room 216 type:** set to QBSK. Confirm, or change it in Settings.
