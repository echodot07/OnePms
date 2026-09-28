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
systemctl restart onepms
sleep 5
systemctl --no-pager --lines=20 status onepms || true
PORT=$(grep -E "^PORT=" /etc/onepms.env | cut -d= -f2); curl -fsS "http://127.0.0.1:${PORT:-3001}/api/health" && echo " <- OnePMS is running"
