#!/usr/bin/env bash
# OnePMS: one-time setup of an OVH VPS (Ubuntu 24.04), run as root:
#   sudo bash setup-server.sh
# Installs Node.js 22, PostgreSQL 17 and cloudflared; creates the onepms user,
# database, folders, firewall and daily backups. Safe to run again.
set -euo pipefail

APP_DIR=/opt/onepms
DATA_DIR=/var/lib/onepms
BACKUP_DIR=/var/backups/onepms

echo "== System updates"
apt-get update -y
apt-get upgrade -y
apt-get install -y curl ca-certificates gnupg ufw unattended-upgrades postgresql-common
# OnePMS needs PostgreSQL 15+ (NULLS NOT DISTINCT); Ubuntu 22.04 only ships 14, so use PostgreSQL's own packages.
/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
apt-get install -y postgresql-17 postgresql-contrib
dpkg-reconfigure -f noninteractive unattended-upgrades

echo "== Node.js 22"
if ! command -v node >/dev/null || [[ "$(node -v)" != v22* ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

echo "== cloudflared (Cloudflare Tunnel: no open web ports on this server)"
if ! command -v cloudflared >/dev/null; then
  mkdir -p --mode=0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -y && apt-get install -y cloudflared
fi

echo "== onepms user and folders"
id onepms >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin onepms
mkdir -p "$APP_DIR" "$DATA_DIR" "$BACKUP_DIR"
chown -R onepms:onepms "$APP_DIR" "$DATA_DIR"
chown postgres:postgres "$BACKUP_DIR"
chmod 700 "$DATA_DIR" "$BACKUP_DIR"

echo "== PostgreSQL database (local only)"
if ! sudo -u postgres psql -tAc "select 1 from pg_roles where rolname='onepms'" | grep -q 1; then
  DB_PASSWORD=$(openssl rand -hex 24)
  sudo -u postgres psql -c "create role onepms login password '$DB_PASSWORD'"
  sudo -u postgres psql -c "create database onepms owner onepms"
  sudo -u postgres psql -d onepms -c "create extension if not exists btree_gist"
  echo "DATABASE_URL=postgres://onepms:$DB_PASSWORD@127.0.0.1:5432/onepms" > /root/onepms-database-url.txt
  chmod 600 /root/onepms-database-url.txt
  echo "   Database password saved to /root/onepms-database-url.txt (copy it into /etc/onepms.env)"
fi

echo "== Settings file"
if [ ! -f /etc/onepms.env ]; then
  cp "$(dirname "$0")/onepms.env.example" /etc/onepms.env
  sed -i "s|^ONEPMS_SECRET_KEY=.*|ONEPMS_SECRET_KEY=$(openssl rand -base64 32)|" /etc/onepms.env
  [ -f /root/onepms-database-url.txt ] && sed -i "s|^DATABASE_URL=.*|$(cat /root/onepms-database-url.txt)|" /etc/onepms.env
  chown root:onepms /etc/onepms.env
  chmod 640 /etc/onepms.env
  echo "   Created /etc/onepms.env: fill in RESEND_API_KEY (sign-in code emails)."
fi

echo "== Service and daily backup"
cp "$(dirname "$0")/onepms.service" /etc/systemd/system/onepms.service
install -m 755 "$(dirname "$0")/backup.sh" /usr/local/bin/onepms-backup
echo "15 3 * * * postgres /usr/local/bin/onepms-backup" > /etc/cron.d/onepms-backup
install -m 755 "$(dirname "$0")/test-restore.sh" /usr/local/bin/onepms-test-restore
echo "45 4 * * 0 root /usr/local/bin/onepms-test-restore >/dev/null 2>&1" > /etc/cron.d/onepms-test-restore
systemctl daemon-reload
systemctl enable onepms

echo "== Firewall: SSH only (the website comes in through the Cloudflare Tunnel)"
ufw allow OpenSSH
ufw --force enable

echo
echo "Done. Next: copy the code to $APP_DIR, run deploy/update.sh, then set up the tunnel (DEPLOY.md step 5)."
