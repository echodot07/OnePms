# OnePMS — Claude Development Handoff

## Project purpose

OnePMS is a future hotel property-management system for Welcome Suites Hazelwood. It is intended to eventually replace Jonas Chorum after SHR CRS and Shift4 integrations are approved, tested, and running in parallel.

Current published site: https://onepms-hazelwood.devp07.chatgpt.site

Property information:

- Property: Welcome Suites Hazelwood
- Property code: WELHAZ
- SHR chain code: MSICI
- CRS: SHR Windsurfer
- Payments: Shift4
- Current PMS during transition: Jonas Chorum

## Update 2026-09-26: production app status

The production app (`apps/api`, `apps/web`, `packages/db`) has replaced most of the prototype; see README "Built so far". Stations and devices, ID scanning, keys, signatures and documents, settlement, the Administration menu and night-audit archives are documented in `docs/devices-payments-documents.md`, including what is real, what is Test mode, and the vendor details still needed. The section below describes the original static prototype.

## Current implementation (original prototype)

This package is a responsive, single-page HTML/CSS/JavaScript prototype located at `dist/index.html`.

It does not yet have a production database or server API. Demo records and configuration are stored in browser `localStorage`. Payment, CRS, OTA, and night-audit transactions are simulations and must not be treated as live hotel records.

### Completed user interface

- Owner dashboard with hotel KPIs and operational alerts
- Responsive desktop/mobile navigation
- Room rack and room-detail drawer
- Reservation and walk-in form
- Availability grid
- Rates and quote screen
- Room chart/tape chart
- Guest directory
- Folios and payments
- Housekeeping assignments
- Maintenance and out-of-order rooms
- Night audit
- Reports and CSV download
- Integrations center
- Certification tracker
- Configuration center
- Notifications and global search

### Completed test-mode workflows

- Create a reservation
- Save and check in
- Simulate authorization and terminal sale
- Open folio
- Extend stay
- Move guest
- Create housekeeping task
- Create maintenance work order
- Create incident
- Check out and mark room dirty
- Close shift
- Post room and tax
- Run night-audit pre-check
- Close a test business date
- Generate a sample report
- Save demo configuration locally

### Channel Manager completed in test mode

The sidebar includes a dedicated Channel Manager. It provides:

- SHR Windsurfer as the primary distribution hub
- Expedia mapping
- Booking.com mapping
- Direct-booking mapping
- Room-type translation/mapping status
- BAR rate editor
- Inventory editor
- Minimum-stay controls
- Open, stop-sell, closed-to-arrival, and closed-to-departure controls
- Pending-change counter
- Publish-to-OTA simulation
- Per-channel synchronization status
- Synchronization activity log
- Browser persistence for edited rates

Intended production data flow:

`OnePMS -> SHR Windsurfer -> Expedia / Booking.com / direct booking / other SHR channels`

Do not build separate direct Expedia and Booking.com connectors unless SHR specifically requires them. OnePMS should normally publish ARI data to SHR, and SHR should distribute it to mapped channels.

## External integration status

### SHR CRS

Status: UI and configuration simulator completed; production connector not started because vendor documentation and credentials are required.

Required from SHR:

- PMS integration approval
- Current technical interface specification
- Sandbox property and credentials
- Authentication requirements
- Reservation delivery method
- ARI update method
- Room, rate, source, market, guarantee, and cancellation mappings
- Certification test plan
- Production endpoint and cutover approval

Required OnePMS functions:

- Receive new reservations
- Receive modifications
- Receive cancellations
- Prevent duplicate message processing
- Retry failed messages safely
- Publish availability, rates, and inventory
- Publish restrictions and stop-sell
- Maintain a complete message log
- Alert staff about rejected or unmapped messages

### Shift4

Status: Payment screens and terminal simulator completed; no real payment processing.

Required from Shift4:

- Integration/vendor onboarding
- Lodging certification test scripts
- Sandbox credentials
- Client GUID and authentication details
- Test merchant/location identifiers
- Supported terminal and P2PE configuration
- Production approval and credentials

Required OnePMS functions:

- Sale
- Authorization
- Incremental authorization where supported
- Capture
- Void
- Refund and partial refund
- Tokenized saved cards
- Card-present terminal transactions
- Card-not-present reservation/deposit transactions
- Settlement and bank reconciliation

Never store raw card numbers or CVV in OnePMS. Store only processor tokens and safe display metadata such as brand, last four digits, and expiration.

## Remaining engineering work

### 1. Replace the prototype architecture

Convert the static prototype into a production application, preferably TypeScript with a component-based frontend and an authenticated server API. Preserve the existing visual design and navigation.

### 2. Production database

Implement at minimum:

- organizations and properties
- users, memberships, roles, and permissions
- rooms, room types, and room-status history
- guests, IDs, occupants, addresses, and vehicles
- reservations and reservation rooms
- folios and immutable folio entries
- payments, authorizations, captures, voids, and refunds
- security deposits and deposit transactions
- versioned tax rules and tax transactions
- rate plans, daily rates, restrictions, and inventory
- housekeeping tasks and inspections
- maintenance tickets and room blocks
- CRS messages, mappings, delivery attempts, and dead-letter records
- night audits and business dates
- accounting entries
- documents, incidents, chargebacks, notifications, and audit logs

Use database transactions for financial and reservation changes. Do not edit or delete posted financial entries; corrections should create reversal or adjustment entries.

### 3. Authentication and authorization

- Secure login and session expiration
- Multi-factor authentication/passkeys where available
- Property-scoped access
- Granular permissions
- Manager approval for refunds, large discounts, tax changes, and overrides
- Append-only audit log

### 4. Reservation engine

- Availability validation and overbooking protection
- Rate and tax quotation
- Reservation lifecycle/state machine
- Check-in and checkout validation
- Room moves and extensions
- Cancellation and no-show rules
- Groups and corporate billing
- Concurrency protection so two staff members cannot sell the final room simultaneously

### 5. Financial ledger

- Immutable double-entry-compatible folio ledger
- Deposit ledger
- Versioned taxes and long-stay exemptions
- Cash drawers and shift reconciliation
- Payment reconciliation
- Night-audit postings
- Accounting journal entries

### 6. Automated night audit

- Property timezone and scheduled execution
- Pre-audit validation
- Idempotent room/tax posting
- Arrival, departure, and no-show exceptions
- Shift and settlement validation
- Business-date advancement
- Generated audit package
- Retry and recovery without duplicate financial postings
- Manager alerts for blocked audits

### 7. SHR Channel Manager connector

Build only after receiving SHR's current specifications and sandbox access. Add idempotency, message correlation, retries with exponential backoff, dead-letter handling, reconciliation, mapping validation, and staff-visible error resolution.

### 8. Shift4 connector

Build only after Shift4 onboarding. Keep card data outside the application, verify signed callbacks/webhooks, use idempotency keys, and retain processor references for every action. Complete Shift4 lodging certification before production use.

### 9. Migration from Jonas Chorum

- Request/export all available Chorum data
- Preserve original exports unchanged
- Build import staging tables
- Map room types, rate codes, sources, guests, reservations, folios, deposits, tax records, documents, and audit history
- Reconcile record counts and financial control totals
- Run Jonas and OnePMS in parallel
- Choose a cutover date only after SHR and Shift4 production approval

## Suggested build order

1. Production application shell, authentication, organization/property model
2. Rooms, guests, reservations, availability, and room rack
3. Folio ledger, taxes, deposits, and audit log
4. Check-in, checkout, room move, extension, cancellation, and no-show
5. Housekeeping and maintenance
6. Business date and automated night audit
7. Reports and reconciliation
8. SHR sandbox connector and certification
9. Shift4 Payment Platform PMS/lodging interface and certification
10. Previous-PMS data migration, parallel operation, and controlled cutover

## Local testing

Open `dist/index.html` in a browser, or serve the project directory with a simple local static server. All prototype changes are device-local. To reset demo data, clear site storage/localStorage for the site.

Important localStorage keys include:

- `onepms-demo-state`
- `onepms-channel-rates`
- `onepms-auto-audit`
- `onepms-certification`
- keys beginning with `onepms-hk-`

## Instructions for Claude

1. Read this document before changing the project.
2. Preserve the existing interface and working prototype behavior.
3. Do not claim SHR or Shift4 is live without real vendor credentials and successful certification.
4. Do not store PAN or CVV.
5. Use an immutable financial ledger and append-only audit history.
6. Make every external message and payment operation idempotent.
7. Keep Jonas Chorum active until verified parallel operation and production cutover approval.
8. Start by proposing the production stack, repository structure, schema, and migration plan before replacing the static prototype.

