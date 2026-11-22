#!/bin/sh
# Dump the database to ./backups/mingly-<time>.sql.gz and keep the last 14 files.
# Run from any directory; for example from cron: 0 4 * * * /opt/mingly/deploy/backup.sh
set -eu
cd "$(dirname "$0")/.."
set -a
. ./.env
set +a
mkdir -p backups
out="backups/mingly-$(date +%Y%m%d-%H%M%S).sql.gz"
pg_dump "$DATABASE_URL" | gzip > "$out"
ls -1t backups/mingly-*.sql.gz | tail -n +15 | xargs -r rm --
echo "Wrote $out"
