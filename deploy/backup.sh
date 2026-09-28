#!/usr/bin/env bash
# Daily OnePMS database backup (runs as postgres at 03:15 via /etc/cron.d/onepms-backup).
# Keeps 14 days. Copy /var/backups/onepms off the server regularly (see DEPLOY.md).
set -euo pipefail
cd /tmp
DIR=/var/backups/onepms
STAMP=$(date +%Y-%m-%d_%H%M)
pg_dump --format=custom --dbname=onepms --file="$DIR/onepms-$STAMP.dump"
find "$DIR" -name 'onepms-*.dump' -mtime +14 -delete
