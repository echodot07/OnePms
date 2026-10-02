# OnePMS on your OVH server + Cloudflare

> **Live now:** OnePMS runs on the OVH VPS next to the dashboard: service `onepms` on port **3101**, PostgreSQL 17, nginx site `deploy/nginx-pms.onedashboard.info.conf` (wildcard Cloudflare origin certificate). Cloudflare DNS: `A pms → (your OVH server)`, proxied. To update, follow "Updating OnePMS later" below. The steps after this note are for setting up a brand-new server.

Goal: **https://pms.onedashboard.info** runs on your OVH VPS. Cloudflare Tunnel brings the website in, so the server opens **no web ports**: only SSH.

What you need:
- The OVH VPS IP address and SSH login (Ubuntu 24.04 recommended, 2 vCPU / 4 GB RAM or more).
- Cloudflare access for onedashboard.info.
- A Resend account with the subdomain **mail.onedashboard.info** verified and an API key (sign-in codes are sent from no-reply@mail.onedashboard.info).

---

## 1. Upload the code (from your Windows PC)

Open **PowerShell** in `G:\PMSs`:

```powershell
node scripts/make-deploy-package.mjs
scp "$env:TEMP\onepms.tgz" ubuntu@YOUR_VPS_IP:/tmp/
```

The package holds only code saved in git: no `.env`, `data/`, keys or backups. It stops if the secret scan finds anything. Commit first, because changes that aren't committed are left out.

⚠️ Never upload `.env`: OnePMS reads it at start-up, so this PC's test settings would end up on the live server. The live settings live in `/etc/onepms.env`.

## 2. Unpack it on the server

```bash
ssh ubuntu@YOUR_VPS_IP
sudo mkdir -p /opt/onepms
sudo tar -xzf /tmp/onepms.tgz -C /opt/onepms
```

## 3. Set up the server (one time)

```bash
sudo bash /opt/onepms/deploy/setup-server.sh
```

This installs Node.js 22, PostgreSQL 17 and cloudflared. It also creates the database, the settings file `/etc/onepms.env`, daily backups and a firewall that allows SSH only.

## 4. Add the Resend key

```bash
sudo nano /etc/onepms.env
```

Fill in `RESEND_API_KEY` (and check `ONEPMS_MAIL_FROM=no-reply@mail.onedashboard.info`). Without it, **nobody can sign in**, because every sign-in needs an emailed code.

⚠️ Copy `ONEPMS_SECRET_KEY` from that file somewhere safe, like a password manager. Without it, encrypted data (Shift4 keys, 2FA secrets) can't be read after a restore.

## 5. Start OnePMS

```bash
sudo bash /opt/onepms/deploy/update.sh
```

It should end with `{"ok":true} <- OnePMS is running`.

## 6. Connect pms.onedashboard.info (Cloudflare Tunnel)

1. In the Cloudflare dashboard, go to **Networking → Tunnels → Create a tunnel**. Pick **Cloudflared** and name it `onepms`.
2. Choose **Debian / 64-bit**, copy the install command (it contains a token `eyJ…`) and run it on the server with `sudo`.
3. In the tunnel, go to **Routes → Add route → Published application**:
   - Subdomain: `pms`
   - Domain: `onedashboard.info`
   - Service URL: `http://localhost:3001`
4. In Cloudflare for onedashboard.info, set **SSL/TLS → Full** and turn on **Always Use HTTPS**.

Open **https://pms.onedashboard.info**. You should see "Create the Super Admin".

## 7. Create your Super Admin

```bash
sudo journalctl -u onepms | grep "SETUP CODE"
```

Enter that code on the screen with your name, email and password. Then sign in: a 6-digit code is emailed to you each time.

## 8. Add your first hotel

1. As Super Admin, go to **Access codes → Create access code** (hotel name and monthly price) and copy the code.
2. Send it to the hotel. They open https://pms.onedashboard.info and choose **Create your hotel account**.
3. They set up rooms, rates and staff in their own Administration.
4. Shift4: card payments use the official Shift4 Payment Platform PMS/lodging interface (Client GUID + Auth Token → Access Token, against api.shift4test.com for certification and api.shift4api.net for production). Each hotel completes the connection and terminal setup under Administration → Integrations → Shift4 once Shift4 provides the credentials; nothing goes live until Shift4 certifies the interface.

---

## Updating OnePMS later

Repeat steps 1–2, which overwrite the code (settings and data are kept), then run:

```bash
sudo bash /opt/onepms/deploy/update.sh
```

## Backups

- The database is saved daily at 03:15 to `/var/backups/onepms` and kept for 14 days.
- ⚠️ Also copy them off the server, for example weekly from your PC:
  `scp ubuntu@YOUR_VPS_IP:/var/backups/onepms/*.dump G:\OnePMS-backups\`
- Turn on **OVH automated backups** for the VPS as a second copy.
- To restore:
  `sudo systemctl stop onepms && sudo -u postgres pg_restore --clean --if-exists -d onepms FILE.dump && sudo systemctl start onepms`

## Useful commands

| What | Command |
|---|---|
| Is it running? | `systemctl status onepms` |
| Live log | `journalctl -u onepms -f` |
| Restart | `sudo systemctl restart onepms` |
| Tunnel status | `systemctl status cloudflared` |
