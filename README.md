# OnePMS

Hotel property-management system for Welcome Suites Hazelwood.

Start with [`CLAUDE_HANDOFF.md`](CLAUDE_HANDOFF.md) for completed work, integration status, remaining engineering work, safety requirements, and the recommended build order.

## Layout

| Path | What it is |
| --- | --- |
| `apps/api` | Server (Fastify): sign-in, permissions, settings, rooms, change history. Also serves the built web app. |
| `apps/web` | Screens (React + Vite), using the prototype's design (`src/prototype.css`) |
| `packages/db` | Database schema (Drizzle + PostgreSQL), migrations, starting data (`src/seed.ts`) |
| `packages/db/sql/constraints.sql` | Database-enforced safety rules (also migration `0001`) |
| `docs/database-design.md` | Plain-English database design and owner decisions |
| `dist/index.html` | Original prototype (static, browser localStorage). Still the demo site. |

## Run it

```sh
npm install
npm start            # builds the screens, then runs everything on http://localhost:3001
```

- With no `DATABASE_URL`, data is kept in a local test database at `data/dev-db` (git-ignored). Delete that folder to start fresh.
- On first run the server prints a **setup code**. Enter it on the setup screen to create the Owner account.
- For development with live reload: `npm run dev:api` and `npm run dev:web` (http://localhost:5173).
- Phone links (ID capture and guest signing): run `npm run start:lan` instead of `npm start`, and allow port 3001 through Windows Firewall once (see `docs/devices-payments-documents.md`). QR codes then use this PC's Wi-Fi address automatically.

## Check it

```sh
npm run typecheck
npm test             # database safety rules + API tests (in-memory Postgres)
```

## Built so far

- ✅ Sign-in, 12-hour sessions, lockout after 5 failed attempts, first-run owner setup
- ✅ Roles and permissions (Owner always has everything)
- ✅ Settings: hotel, times, overbooking switch, deposit, versioned taxes, room types, rooms, staff, roles
- ✅ Room rack with cleaning and out-of-order status plus per-room history
- ✅ Tamper-evident change history for every change
- ✅ Reservations: quote with tax (30-night exemption), book, walk-in, assign room, check in/out (early), extend/shorten, move (with or without type change), cancel, no-show; locked inventory so rooms can't be oversold
- ✅ Guest search and returning guests; do-not-rent blocks booking
- ✅ Full reservation screen (toolbar, summary bar, stay, guest info, billing, profiles, other names, change log, registration card print)
- ✅ Length-of-stay rates: 1–6 nights BAR, 7–29 WEEKLY, 30+ MONTHLY, picked automatically and re-picked when dates change; owner edits codes, night ranges and prices in Settings → Rates
- ✅ Owner-editable pick-lists (sources, markets, VIP, hold/payment types, ID types…) in Settings → Lists
- ✅ Close day (step one): arrival/departure checks, then business date moves forward
- ✅ Folios: append-only ledger, charges, reversals, room + tax posted nightly (idempotent), long-stay exemption recorded
- ✅ Payments: card (Shift4 **simulation**: sale, authorize/capture, refund, void), cash with drawer shifts, check; two-phase so a crash never double-charges
- ✅ Security deposit: collect, apply to balance at checkout, return the rest by the same method
- ✅ Checkout requires a $0 balance; close day checks drawers and stuck card payments, writes a balanced journal and a card batch
- ✅ Optional deposit: charge, cash, or authorize-only card hold (captures only what's owed at checkout)
- ✅ Two-factor sign-in (authenticator app + backup codes); owner can require it for all staff
- ✅ Housekeeping board, maintenance work orders, dated out-of-order blocks that come off inventory
- ✅ Reports: manager's, revenue by day, tax, payments, guest ledger; CSV export
- ✅ Guests page, Availability grid + room chart, Rates & Restrictions calendar (enforced when booking)
- ✅ Automatic close day at the night-audit time (owner switch), alerts when blocked
- ✅ CSV import from your previous PMS (guests, upcoming and in-house reservations with opening balances)
- ✅ Dashboard: arrivals with check-in, departures with the exact check-out amount, pay-and-check-out in one step, occupancy and tonight's revenue for any date
- ✅ Front-desk stations and devices (Administration → Local devices): terminal, ID scanner, signature pad, key encoder, printer per station; test connection, reassignment, history. The top-bar station picker sets which station a computer is
- ✅ Scan ID on reservations, walk-ins, check-in and guest profiles: keyboard-mode 2D scanner (AAMVA barcode), secure one-time phone link, or typed; staff review; duplicate, expired and under-age checks; encrypted ID number and photo; optional "ID required at check-in"
- ✅ Card payments record station, terminal, employee, business date and folio; receipts from a template
- ✅ Electronic keys workflow (check-in, room move, extension, check-out) with history. **Test lock system only**
- ✅ Guest signatures (screen, tablet, guest's phone) on versioned registration card / guest agreement templates; signed copies frozen, attached to reservation, guest and folio, PDF download
- ✅ Document template editor: registration card, guest agreement, folio, receipt, confirmation email, hotel logo and contact details, version history
- ✅ Settlement center: batches, transaction search with every filter, open authorizations, voids, refunds, captures, releases, reconciliation with Shift4 and bank totals (recorded, never "fixed"), CSV/PDF
- ✅ Night-audit reports archived at every close day (versioned), CSV/PDF
- ✅ Administration menu grouped by area (security, messages, CRS, interfaces, accounting, housekeeping, reservations, property, rooms)
- ✅ Public website + landing page and legal pages (privacy, data collection, terms, refund, cookie policy, cookie-consent banner); Super Admin → Website shows contact messages, privacy requests and business details
- ✅ Account sign-up with emailed email-verification code and Terms agreement (access-code gated)
- ✅ Forgot password (emailed 6-digit code, one-time use, signs out every device) and a signed-in-devices list with "sign out other devices"
- ✅ Idle sign-out (per-hotel setting, real activity only); Super Admin sessions end after 60 minutes idle
- ✅ Login hardening: lockout per email, per account across addresses, and per address across accounts; strong-password rules + known-data-leak check (HIBP k-anonymity)
- ✅ Bot protection (Cloudflare Turnstile) on sign-in, sign-up, forgot-password and website forms
- ✅ Web hardening: security headers (CSP, HSTS, no-sniff, no-framing), forced HTTPS, parameterized queries, input validation, escaped output, encrypted sensitive data, restricted photo uploads, trimmed API responses
- ✅ Built-in error monitoring (Super Admin → Errors), `security.txt` (RFC 9116) with canonical public URLs, Dependabot, weekly backup-restore test
- ✅ Production hosting live behind Cloudflare with nightly database backups ([pms.onedashboard.info](https://pms.onedashboard.info))
- 🧪 **Test mode** (simulated, clearly labelled): Shift4 card processing and batch close, door locks, sample ID scanner, test signature pad. See [`docs/devices-payments-documents.md`](docs/devices-payments-documents.md) for what's real, how to try each flow, and the hardware/vendor details we need
- ⏸️ Waiting for vendor credentials: real SHR and Shift4
- ⏳ Not yet: passkeys

Production needs `ONEPMS_SECRET_KEY` (32 random bytes, base64) for encrypting two-factor secrets. Locally it's created in `data/secret.key`, which must never be committed or lost.

SHR CRS, OTA synchronization, Shift4 payments, and night-audit financial postings remain simulations until production services and certifications are completed. Keep your current PMS running until verified parallel operation and cutover approval.
