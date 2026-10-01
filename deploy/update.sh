#!/usr/bin/env bash
# Install or update OnePMS from the uploaded code, run as root:
#   sudo bash /opt/onepms/deploy/update.sh
# Installs packages, builds the web app and restarts the service.
# Database changes (migrations) run by themselves when OnePMS starts.
set -euo pipefail
cd /opt/onepms
chown -R onepms:onepms /opt/onepms
sudo -u onepms npm ci --no-audit --no-fund
sudo -u onepms npm run build -w @onepms/web
# Weekly proof that the newest backup restores (Sundays 04:45); result in /var/backups/onepms/last-restore-test.txt.
install -m 755 deploy/test-restore.sh /usr/local/bin/onepms-test-restore
echo "45 4 * * 0 root /usr/local/bin/onepms-test-restore >/dev/null 2>&1" > /etc/cron.d/onepms-test-restore
systemctl restart onepms
systemctl --no-pager --lines=20 status onepms || true
PORT=$(grep -E "^PORT=" /etc/onepms.env | cut -d= -f2)
# Wait up to 60 seconds for OnePMS to start.
for i in $(seq 1 30); do curl -fsS "http://127.0.0.1:${PORT:-3001}/api/health" 2>/dev/null && { echo " <- OnePMS is running"; exit 0; }; sleep 2; done
echo "OnePMS did not start. Check: journalctl -u onepms -n 50"; exit 1
