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
- ✅ Jonas-style reservation screen (toolbar, summary bar, stay, guest info, billing, profiles, other names, change log, registration card print)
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
- ✅ Jonas CSV import (guests, upcoming and in-house reservations with opening balances)
- ✅ Dashboard (Jonas layout): arrivals with check-in, departures with the exact check-out amount, pay-and-check-out in one step, occupancy and tonight's revenue for any date
- ⏸️ Waiting for vendor credentials: real SHR and Shift4
- ⏳ Not yet: passkeys, production hosting

Production needs `ONEPMS_SECRET_KEY` (32 random bytes, base64) for encrypting two-factor secrets. Locally it's created in `data/secret.key`, which must never be committed or lost.

SHR CRS, OTA synchronization, Shift4 payments, and night-audit financial postings remain simulations until production services and certifications are completed. Keep Jonas Chorum running until verified parallel operation and cutover approval.
