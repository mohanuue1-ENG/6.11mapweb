#!/usr/bin/env bash
# Run ONCE on the live server, as root, to add what is missing:
#   1. website security headers (nginx), fixed so they really reach the pages
#   2. a daily database backup (cron, kept 14 days)
# It changes nothing else (SSH, firewall, fail2ban and updates are already set on this server).
#
#   bash apply-hardening.sh <nginx-site-name>        e.g.  bash apply-hardening.sh trackova
#
# Safe: the nginx file is copied first, the new config is tested (nginx -t) and, if the test fails, the old file is put back.
set -euo pipefail

SITE="${1:-}"
[ "$(id -u)" = 0 ] || { echo "Run as root"; exit 1; }
[ -n "$SITE" ] || { echo "Usage: bash apply-hardening.sh <nginx-site-name>   (see: ls /etc/nginx/sites-enabled)"; exit 1; }
FILE="/etc/nginx/sites-enabled/$SITE"
[ -e "$FILE" ] || { echo "No such site: $FILE"; ls /etc/nginx/sites-enabled; exit 1; }
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "== 1. Security headers"
install -d /etc/nginx/snippets
install -m 644 "$HERE/nginx-security-headers.conf" /etc/nginx/snippets/security-headers.conf
if grep -q "snippets/security-headers.conf" "$FILE"; then
  echo "already included in $FILE; the headers file was refreshed"
  nginx -t && systemctl reload nginx
else
  # The copy must NOT stay in /etc/nginx/sites-enabled: nginx reads every file there, so the copy would be a second
  # (duplicate) server and the test would fail. It goes to /root/nginx-backups.
  mkdir -p /root/nginx-backups
  BAK="/root/nginx-backups/$SITE.$(date +%Y%m%d%H%M%S)"
  cp -a "$FILE" "$BAK"
  # Clean up copies an earlier version of this script left inside sites-enabled.
  for old in /etc/nginx/sites-enabled/*.bak.*; do
    if [ -e "$old" ]; then mv "$old" /root/nginx-backups/; echo "moved $old out of sites-enabled"; fi
  done
  # Remove the old one-by-one headers (now in the snippet), and include the snippet right after each Cache-Control line
  # (those are the website locations: /assets/ and /). The /api/ location has no Cache-Control line and stays as it is.
  sed -i -E '/^[[:space:]]*add_header[[:space:]]+(Strict-Transport-Security|X-Content-Type-Options|X-Frame-Options|Referrer-Policy)[[:space:]]/d' "$FILE"
  sed -i -E 's|^([[:space:]]*)add_header Cache-Control (.*);|&\n\1include snippets/security-headers.conf;|' "$FILE"
  if nginx -t; then
    systemctl reload nginx
    echo "headers on. Old file saved as $BAK"
  else
    echo "nginx test FAILED, putting the old file back"
    cp -a "$BAK" "$FILE"
    nginx -t && systemctl reload nginx
    exit 1
  fi
fi

echo "== 2. Daily database backup"
install -m 750 "$HERE/backup-db.sh" /usr/local/bin/db-backup
echo '30 2 * * * root /usr/local/bin/db-backup >> /var/log/db-backup.log 2>&1' > /etc/cron.d/db-backup
chmod 644 /etc/cron.d/db-backup
/usr/local/bin/db-backup

echo
echo "Done. Check:  curl -sI https://YOUR-DOMAIN | grep -i -E 'strict|x-frame|content-security|permissions'"
