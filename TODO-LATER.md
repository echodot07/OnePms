# OnePMS — To do later

Tick items off (`[x]`) as they get done.

## 🧑 You (owner) — quick jobs
- [ ] Delete the old `scan` DNS record in Cloudflare (the deal scanner is gone from the server)
- [ ] Copy `ONEPMS_SECRET_KEY` from `/etc/onepms.env` on the server into your password manager. Without it, saved card tokens and keys can't be read after a rebuild
- [ ] Turn on OVH automated backups for the VPS
- [ ] Make a new Shift4 sandbox webhook link (the old devtunnels one was shared in chat), then paste it into Shift4

## 📡 Channel Manager (SHR)
- [ ] Get SHR UAT login details and test the full two-way flow
- [ ] Give SHR the receiving address: `https://pms.onedashboard.info/api/integrations/shr/htng`
- [ ] Confirm Google Hotels is in the SHR contract, and the source code SHR uses for Google bookings (`TODO(SHR)` in code)

## 💳 Shift4
- [ ] Ask the Shift4 API Analyst for the certification Client GUID and Auth Token
- [ ] Run the PMS Certification tests and send results to Shift4 (not certified until Shift4 approves)
- [ ] Move the Shift4 webhook to `pms.onedashboard.info` instead of this PC

## 🏨 Selling to hotels (SaaS)
- [x] Billing: cash, Cash App, Venmo, Zelle with renewal emails (built)
- [ ] Fill in your Cash App, Venmo and Zelle details in Super Admin → Billing
- [x] Live test: access code, signup, login and email-code checks all pass
- [ ] Finish the live test in a browser: email code arrives, suspend / reactivate a hotel
- [ ] Remove the test hotel "ZZ Live Test Inn" (ZZLIVE5927) from the live site
- [ ] Local device bridge at each hotel (key encoder, card reader)

## 🔒 Server & code safety
- [x] Code pushed to private GitHub repo echodot07/OnePms
- [x] Switch server SSH to key-only login (no passwords)
- [ ] Look over the new screens on a real browser (Channel Manager, Super Admin, Shift4 tabs)

## 🆕 New features to set up
- [ ] Website: Settings → Website & booking engine → add photos, text, then turn on **Published**
- [ ] Booking engine: add your Shift4 sandbox **public key** (pk_test_) in Shift4 → Sandbox, so guests can save a card
- [ ] Revenue: check the rules (Revenue → Rules), set lowest/highest prices per room type
- [ ] Apply to be an Expedia connectivity partner (EG Connectivity Hub) and a Booking.com connectivity partner
- [ ] Put your hotel link (pms.onedashboard.info/h/...) on Google Business profile and social pages
- [ ] Later: real App Store / Google Play apps (Apple $99/year, Google $25 once)
- [ ] Later: move Shift4 from sandbox to certified live cards

