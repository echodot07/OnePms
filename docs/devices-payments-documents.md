# Front-desk devices, payments, documents and settlement

Status as of 2026-09-26. Covers ID scanning, stations and devices, the Shift4 payment station, electronic keys, signatures and guest documents, the Administration menu, the settlement center, and night-audit report archives.

**Test mode** means a simulator made the result. No card is charged, no key card is written and no real hardware is involved. Test-mode results always carry a dashed amber **TEST MODE** label, on screen, on receipts and on PDFs.

## What is real and what is simulated

| Area | Real (database-backed, tested) | Test mode / simulated | Not connected yet |
| --- | --- | --- | --- |
| Reservations, folios, taxes, night audit, reports, housekeeping, maintenance | ✅ | | |
| Stations and device list, assignment, history, "Test connection" | ✅ | Test devices | Vendor device connectors |
| ID scan: 2D barcode scanner in **keyboard mode** (reads the PDF417 barcode on US/Canadian IDs) | ✅ Works with any AAMVA scanner that types into the browser | Sample IDs | Scanners that need their own SDK (image capture, authentication) |
| ID scan: staff phone (secure one-time link, automatic barcode read, automatic photo, sent to the desk live) | ✅ | | |
| ID scan: this computer's camera (webcam) | ✅ Same reader as the phone; webcams without autofocus read slowly | | |
| ID review, duplicate/expired/under-age checks, approval, encrypted ID number and photo | ✅ | | |
| Card payments (sale, authorization, capture, void, refund, deposit, receipt) | Ledger, station, terminal, employee, business date and folio are all recorded for real | ✅ Every card transaction (Shift4 simulator) | Shift4 |
| Settlement batches, search, reconciliation, CSV/PDF | ✅ Search, reconciliation notes, exports | ✅ Closing and "settling" a batch | Shift4 batch API (unknown until Shift4 confirms) |
| Electronic keys (new, extra, update expiry, cancel; prompts at check-in, move, extension, check-out) | ✅ Workflow and history | ✅ Test lock system | Your door-lock system |
| Signatures: touch screen / tablet, guest's phone | ✅ | Test pad | USB signature pads (need SDK) |
| Document templates, versions, preview, print, PDF, signed copies frozen | ✅ | | |
| Night-audit reports (20) with archive at close day, CSV/PDF | ✅ | | |
| Administration options | ✅ See the list below | | Call accounting, SHR CRS, loyalty points |
| SHR Windsurfer / Channel Manager | | Old prototype only (`dist/index.html`) | SHR |

The old static prototype (`dist/index.html`) still uses browser storage and is a demo only.

## How to try each flow (Test mode)

1. **Set up a station.** Administration → Local devices → Stations. On **Front Desk 1**, press **Add test devices**. In the top bar, press **No station** and choose **Front Desk 1**. The button now shows **FD1 TEST**.
2. **Walk-in with Scan ID.** Reservations → Walk-in → **Scan ID** → **Sample ID** → *Valid ID*. Review the fields, then press **Use these details**. Save & Check In, then answer **Open keys** → **New keys**.
3. **Expired or under-age ID.** Sample ID → *Expired ID* or *Guest under 21*. Approval is blocked until you tick the manager checkbox.
4. **Phone ID capture.** Scan ID → **Scan with phone**. Scan the QR code with a phone on the same Wi-Fi (start with `npm run start:lan`; see "Running it"). Hold the back of the ID in the box: no button to press. See "How the ID scanner works" below.
5. **Signature.** On the reservation, press **Sign**. Tick the rules, sign in the box, then press **Save signed document**. The signed card appears under **ID & documents**, and in the guest's profile, with **View** and **PDF** buttons.
6. **Edit a template.** Administration → Documents & signatures. Change a rule, then **Save version**. Documents signed earlier still show the old wording.
7. **Card payment on the station terminal.** Reservation → Folio → Post Payment → card ending 4242. The folio header names the terminal. **Receipt** prints the station, terminal, approval code and reference, marked TEST MODE. Card ending 0002 declines; 0119 simulates no answer.
8. **Settlement.** Open Settlement → Dashboard → **Close batch now**. Then go to Batches, open the batch and enter a processor total that is $1 different. The batch shows the difference, and no payment changes.
9. **Night-audit archive.** Night Audit → Close day. Then Reports → Night audit → Show: **Archived at close day**, where you can export CSV or PDF.

## How the ID scanner works

**Ways to scan** (each can be turned off in Administration → Local devices → Guest Identification): the staff phone, this computer's camera, a USB PDF417 scanner in keyboard mode, and typing the details by hand. Entering details by hand is always available, so a damaged barcode, a broken camera or a network problem never stops a check-in.

**On the phone, no shutter button:**

1. The rear camera opens with a guide box. It asks for the highest resolution the phone offers and keeps refocusing.
2. It sends about 6 frames a second, first to the phone's own barcode reader if it has one, then to the OnePMS server.
3. The server reads the PDF417 barcode with ZXing (WebAssembly), cheapest steps first, and stops at the first good read:
   1. The picture as taken (ZXing also tries it turned).
   2. A crop to where ZXing found the barcode, turned so its rows run across. If it found nothing, the usual barcode areas of a horizontal or vertical card are tried.
   3. Sharpen.
   4. Stretch 1.5× across the rows, then sharpen. This is the step that made real phone frames read.
   5. Stretch 1.25×, then sharpen.

   Each frame gets at most 1.8 seconds.
4. **Horizontal and vertical IDs** (for example under-21 licenses), turned any quarter turn, upside down, with the phone held portrait or landscape. The guide switches to a tall box when it sees a vertical barcode. Staff never choose which kind.
5. The text must look like a license (AAMVA): at least 4 of the header, first name, last name, ID number, date of birth and state. Other barcodes, such as boarding passes, are refused.
6. **The same barcode must read twice** before it counts. If the second read doesn't come within 2.5 seconds, the first is accepted, because it has already passed ZXing's error correction and the license check.
7. The phone vibrates and shows **✓ ID SCANNED** with the name, date of birth, address, ••••last 4 and expiry.
8. It then photographs the front once the card is held still (or keeps the full back frame, or no photo, per settings) and sends everything by itself.
9. The desk screen changes straight away: "Phone connected" → "scanning" → **✓ ID received**, with the guest fields filled in. The server pushes these updates (server-sent events); polling every 3 seconds is used only if that connection drops. Staff review and approve; nothing finishes the check-in automatically.

Messages on the camera screen include "Position the back of the ID inside the frame", "Move closer", "Move a little farther away", "Too dark", "Reading barcode… hold steady" and "Almost there…". After 20 seconds without a read, tips appear with **Try again** and **Enter manually**. Camera errors ("Camera access required", "No camera found", "Camera is busy") have their own screens. The camera is switched off when the page is left.

**Wording:** OnePMS says "Barcode read successfully", never "ID authentic". A readable barcode doesn't prove an ID is genuine; that would need an identity-verification service.

**Testing a scanner:** Administration → Local devices → Guest Identification → ID Scanners.

- **Test scanner** (USB) shows ✓ text received, ✓ AAMVA detected and ✓ data parsed.
- **Test camera** shows the camera name, the orientation, the rotation correction, the clean-up step used, and the time.

Neither shows guest details.

**Not built yet:** reading the printed front of the card (OCR) and comparing it with the barcode. The camera step is set up so a front scan can be added before the barcode later.

## Permissions added

| Permission | Front Desk | Manager | Owner |
| --- | --- | --- | --- |
| Scan guest IDs and approve the details | ✅ | ✅ | ✅ |
| See ID images and full ID numbers | | | ✅ |
| Make, update and cancel room keys | ✅ | ✅ | ✅ |
| Collect guest signatures | ✅ | ✅ | ✅ |
| Edit document templates | | | ✅ |
| Set up stations, devices and interfaces | | | ✅ |
| View settlement | | ✅ | ✅ |
| Close card batches ⚠ | | ✅ | ✅ |
| Record processor and bank totals ⚠ | | | ✅ |

The owner can change any of these in Administration → Security roles. Voids and refunds keep their existing permissions. Every scan, approval, rejection, ID-photo view, key action, signature, template change, batch close and reconciliation is written to Change History.

## Security

- The full ID number, date of birth and address from a scan are stored encrypted (AES-256-GCM, the same key as two-factor secrets). Staff without "See ID images…" see only the last 4 digits.
- ID photos and signatures are stored encrypted. Every view of an ID photo is logged. Whether photos are kept, and for how long (Never delete / 30 / 60 / 90 / 180 days / 1 year; default 90), is set in Guest Identification. Expired photos are deleted automatically (checked hourly and recorded in Change History). The scan's text details stay.
- Guest profiles show ID numbers as ••••1234. Staff allowed to see ID details press **Reveal**; each reveal is recorded (`guest.id_viewed`). With "Store full ID number" off, only the last 4 digits are kept anywhere.
- The raw barcode text is never written to logs or the change history. Change History keeps only how a scan was read (rotation, clean-up step, time, frames), never the name, date of birth, address or number.
- Failed camera frames are never saved, except when a developer sets `ID_SCANNER_DEBUG=true`. Even then, nothing is saved when `NODE_ENV=production`.
- Phone links: 32 random bytes, stored only as a hash. They work once and expire in 15 minutes (configurable). A link can only add an ID or a signature to the one check-in it was made for.
- Signed documents keep a frozen copy of the text, data and answers, plus a SHA-256 fingerprint that confirms they weren't altered. The database refuses edits and deletes.
- No card number or CVV is ever sent to or stored by OnePMS. Only brand, last 4, expiry and the processor token are kept.

## Administration menu

| Jonas item | OnePMS screen | Works today? |
| --- | --- | --- |
| Security roles, users | Security → Users, Security roles | ✅ |
| Message manager, templates | Messages → Email configuration, Message templates | ✅ Confirmation email template and SMTP |
| CRS message log, central reservations | Central reservations → CRS & message log | Log screen ✅; SHR not connected |
| Loyalty program, ARC partners | Central reservations → Loyalty & ARC partners | Lists only (no points or commissions) |
| Stations, devices, electronic keys, signatures, call accounting | Interfaces → Local devices | ✅ Test mode; call accounting not connected |
| Accounting groups, department codes | Accounting → Department codes | ✅ New fee codes; built-in codes protected |
| Tax codes | Accounting → Tax codes | ✅ Versioned |
| Tax-exempt reasons, auto-adjust taxes, shift close, fiscal calendar | Accounting → Taxes, shift close & fiscal | ✅ All change behaviour |
| Exchange rates | same screen | Saved for reference only (OnePMS bills in USD) |
| Housekeeping statuses, zones, settings, plans | Housekeeping | ✅ Statuses are built in (read-only) |
| Sources, VIP, hold types, denial/cancellation reasons, group booking methods, OOO reasons, guarantee and cancellation policies, opt-out reasons, wait-list priorities, estimated arrivals | Reservations → Reservation lists | ✅ Owner-editable lists |
| Common areas | Housekeeping | ✅ List |
| Hotel information, email, default settings, credit-card settings, night-audit settings | Property | ✅ |
| Room classes, features, types, rooms | Rooms | ✅ |

## What we need from you and your vendors

### ID scanner

Scanners that work today with no extra software: any 2D imager that reads **PDF417** and runs in **USB keyboard (HID) mode**. Two examples are the Honeywell Xenon XP 1950g and the Zebra DS2208. It must be set to send the full AAMVA data, including control characters (the scanner's "ID parsing off / raw" mode).

For a scanner with its own software (front-of-ID photos, authenticity checks), send:

- Manufacturer and exact model, for example Acuant/GBG, Thales, or Intellicheck. This option is also the path to ID photos taken at the desk; with a keyboard-mode scanner, photos come only from the phone.
- SDK or driver name and version, plus its documentation (web/JavaScript, local service, or cloud API)
- License or account terms, test credentials, and whether data leaves the building
- Operating system of the front-desk PCs, and how the scanner connects (USB or network)

### Shift4 terminal and payments

- Shift4 PMS/lodging integration approval, and which interface to use (for example Shift4 API / UTG / "Shift4 Payments" lodging)
- **Exact terminal model** (for example Ingenico Lane/3000 or Lane/5000, PAX A35/A920) and how it connects (IP/UTG vs. cloud)
- Sandbox API credentials, client GUID / auth token, test merchant (MID) and location IDs
- A test terminal injected for the sandbox, and P2PE configuration
- Lodging certification test scripts
- A written list of which of these the approved interface supports: sale, auth, incremental auth, capture, void, refund, partial refund, token reuse, **batch close**, **batch status/totals**, and **transaction lookup**
- Production credentials, after certification

### Signature pad

- Manufacturer and model, for example Topaz SigLite LCD 1x5 (T-LBK462) or Wacom STU-540
- Web SDK or local service (for example Topaz SigWeb), and its version
- Whether it will be used by several stations

Until then, guests sign on a touch screen, a tablet or their own phone.

### Door locks

- Lock brand and model on the doors, for example dormakaba Saflok Quantum, ASSA ABLOY VingCard Essence, SALTO XS4, Onity HT
- Key encoder model, and the lock software name and version (for example Ambiance, Community, Visionline, Vostio, SALTO ProAccess Space)
- The lock vendor's **PMS interface documentation and license**, plus contact details
- Card type (RFID/MIFARE or magstripe) and whether mobile keys are wanted

OnePMS does not assume your locks can be connected. Some older systems have no PMS interface.

### Call accounting

- Phone system make and model, how it sends call records (SMDR/CDR over serial or IP), a sample record file, and your call rates

## Running it

See README → "Run it". For phone links from a real phone:

```powershell
# 1. Once, in PowerShell opened with "Run as administrator":
New-NetFirewallRule -DisplayName "OnePMS 3001" -Direction Inbound -Protocol TCP -LocalPort 3001 -Action Allow -Profile Private,Public

# 2. Every time, in the project folder (instead of npm start):
npm run start:lan
```

`start:lan` keeps `http://localhost:3001` for this PC and serves **`https://<wifi-address>:3001`** to phones (the same port, so one firewall rule). Phone links use that address automatically; set `PUBLIC_URL` to override it. The phone must be on the same Wi-Fi.

HTTPS is what lets the phone open its **live camera with a guide box**: the barcode on the back of the ID is read automatically once it's lined up in the box, then the front is photographed inside a card-shaped box. The certificate is made by this PC (`data/tls`), so the first time each phone shows "Your connection is not private": tap **Advanced → Proceed**. Over plain http the phone falls back to taking photos, and OnePMS reads the barcode from the photo.
