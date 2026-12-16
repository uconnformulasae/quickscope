#!/usr/bin/env bash
# Back up the database and the session files. Usage: ./backup.sh <folder>
set -euo pipefail
cd "$(dirname "$0")"
dest="${1:?usage: ./backup.sh <folder>}"
set -a; . ./.env; set +a
stamp="$(date +%Y-%m-%d_%H%M)"
mkdir -p "$dest"
# Database first: a file uploaded in between is merely extra in the archive.
docker compose exec -T postgres pg_dump -U quickscope quickscope | gzip > "$dest/db-$stamp.sql.gz"
tar -C "$FILES_HOST_DIR" -czf "$dest/files-$stamp.tar.gz" .
find "$dest" -name '*.gz' -mtime +30 -delete
echo "Backed up to $dest ($stamp)"
