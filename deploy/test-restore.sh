#!/usr/bin/env bash
# Proves the newest backup can actually be restored, without touching the live database.
# Run as root on the server:  sudo bash /opt/onepms/deploy/test-restore.sh
# It restores the newest /var/backups/onepms/*.dump into a throwaway database
# (onepms_restore_test), compares row counts with the live database, then drops it.
# Also runs every Sunday from cron (see setup-server.sh) and writes the result to
# /var/backups/onepms/last-restore-test.txt.
set -euo pipefail
DIR=/var/backups/onepms
LATEST=$(ls -1t "$DIR"/onepms-*.dump 2>/dev/null | head -1 || true)
[ -n "$LATEST" ] || { echo "FAIL: no backup found in $DIR"; exit 1; }
TEST=onepms_restore_test
cd /tmp
sudo -u postgres dropdb --if-exists "$TEST"
sudo -u postgres createdb "$TEST"
trap 'sudo -u postgres dropdb --if-exists "$TEST" >/dev/null 2>&1 || true' EXIT
sudo -u postgres pg_restore --no-owner --exit-on-error -d "$TEST" "$LATEST"
count() { sudo -u postgres psql -At -d "$1" -c "select (select count(*) from reservations) || ' reservations, ' || (select count(*) from folio_entries) || ' folio entries, ' || (select count(*) from guests) || ' guests'"; }
RESULT="$(date -Is) OK: restored $(basename "$LATEST") -> $(count "$TEST") (live now: $(count onepms))"
echo "$RESULT" | tee "$DIR/last-restore-test.txt"
