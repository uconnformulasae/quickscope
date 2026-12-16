#!/usr/bin/env bash
# Update the team server from this laptop. Run it by hand: ./deploy.sh
# It copies the server code, backs up the server, rebuilds it, and waits until
# the database is at the newest version. Nothing runs it automatically.
#
# Settings (optional):
#   QS_DEPLOY_HOST  ssh address of the server  (default quickscope@137.99.8.39)
#   QS_DEPLOY_DIR   server folder on that host (default /home/quickscope/quickscope-server)
set -euo pipefail
cd "$(dirname "$0")"

host="${QS_DEPLOY_HOST:-quickscope@137.99.8.39}"
dir="${QS_DEPLOY_DIR:-/home/quickscope/quickscope-server}"

branch="$(git rev-parse --abbrev-ref HEAD)"
latest="$(grep -h '^revision' quickscope_server/migrations/versions/*.py \
  | sed -E 's/.*"(.*)".*/\1/' | sort | tail -1)"

echo "Branch:           $branch"
echo "Database version: $latest"
echo "Server:           $host:$dir"
if [ -n "$(git status --porcelain -- quickscope_server pyproject.toml Dockerfile)" ]; then
  echo "WARNING: the server code has changes that are not committed. They will be deployed too."
fi
read -r -p "Deploy? [y/N] " answer
[[ "$answer" == [yY]* ]] || { echo "Stopped. Nothing changed."; exit 1; }

echo "== Copying the code"
rsync -av --exclude __pycache__ quickscope_server pyproject.toml Dockerfile "$host:$dir/"

echo "== Backing up, rebuilding and checking the server"
ssh "$host" bash -s -- "$dir" "$latest" <<'REMOTE'
set -euo pipefail
cd "$1"
./backup.sh ~/quickscope-backups
docker compose up -d --build
v=""
for _ in $(seq 1 30); do
  v="$(docker compose exec -T postgres psql -U quickscope quickscope -tAc \
    'select version_num from alembic_version' 2>/dev/null || true)"
  if [ "$v" = "$2" ]; then
    echo "Done. The database is at $v."
    exit 0
  fi
  sleep 2
done
echo "FAILED: the database is at '$v', expected $2. Server log:"
docker compose logs server --tail 30
exit 1
REMOTE
