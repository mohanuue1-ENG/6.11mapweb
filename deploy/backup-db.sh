#!/usr/bin/env bash
# Daily backup of every PostgreSQL database on this server. Runs as root from cron (see apply-hardening.sh).
#
# - One compressed file per day in /srv/backups (folder is root-only), the last 14 are kept.
# - A backup on the same disk does not protect against losing the server. Copy /srv/backups somewhere else too
#   (see "Off-server copy" in VPS-IYO-AMMAANKA.md). Until then this protects against mistakes and bad deploys only.
# - To restore:  gunzip -c /srv/backups/db-YYYY-MM-DD.sql.gz | sudo -u postgres psql
set -euo pipefail

DIR=/srv/backups
KEEP=14
mkdir -p "$DIR"
chmod 700 "$DIR"

OUT="$DIR/db-$(date +%F).sql.gz"
TMP="$OUT.tmp"
sudo -u postgres pg_dumpall | gzip -9 > "$TMP"

# An empty or tiny file means the dump failed: never keep it as "today's backup".
SIZE=$(stat -c %s "$TMP")
if [ "$SIZE" -lt 1000 ]; then
  rm -f "$TMP"
  echo "backup too small ($SIZE bytes), not saved" >&2
  exit 1
fi
mv "$TMP" "$OUT"
chmod 600 "$OUT"

# Keep the newest $KEEP files.
ls -1t "$DIR"/db-*.sql.gz | tail -n +$((KEEP + 1)) | xargs -r rm -f
echo "backup ok: $OUT ($(du -h "$OUT" | cut -f1))"
