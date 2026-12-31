#!/bin/sh
# Copies the catalog database out of the running server container, and keeps the last copies.
# Usage: ./backup.sh [destination folder] [days to keep]     (defaults: ./backups, 14)
# The copy is made with SQLite's own backup, so it is consistent even while the server runs, then compressed.
# Daily, from cron:  15 3 * * *  cd /opt/agenteca/agenteca-server/deploy && ./backup.sh /var/backups/agenteca
set -eu
DEST="${1:-./backups}"
KEEP_DAYS="${2:-14}"
mkdir -p "$DEST"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
docker compose exec -T server node -e "
  const Database = require('better-sqlite3');
  const db = new Database('/data/agenteca.sqlite', { readonly: true });
  db.backup('/data/backup.sqlite').then(() => db.close());
"
docker compose cp server:/data/backup.sqlite "$DEST/agenteca-$STAMP.sqlite"
docker compose exec -T server rm -f /data/backup.sqlite
# gzip erases the plain copy only once the compressed one is written.
nice -n 19 gzip "$DEST/agenteca-$STAMP.sqlite"
gzip -t "$DEST/agenteca-$STAMP.sqlite.gz"
# In minutes: find counts whole days, and would keep a copy up to two days more than announced.
find "$DEST" \( -name 'agenteca-*.sqlite' -o -name 'agenteca-*.sqlite.gz' \) -mmin +$((KEEP_DAYS * 1440 - 60)) ! -name "agenteca-$STAMP.*" -delete
echo "Saved $DEST/agenteca-$STAMP.sqlite.gz"
