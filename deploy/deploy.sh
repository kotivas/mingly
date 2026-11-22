#!/bin/sh
# Update the running server to the latest commit of the current branch.
# If the new version fails to build or does not come up, the previous commit is restored and restarted.
# Usage on the server: /opt/mingly/deploy/deploy.sh
set -eu
cd "$(dirname "$0")/.."

port="${PORT:-3000}"
if [ -f .env ]; then
  env_port="$(sed -n 's/^PORT=//p' .env | tail -n 1)"
  port="${env_port:-$port}"
fi

# True once /health answers; gives the service 20 seconds.
healthy() {
  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:${port}/health" > /dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

prev="$(git rev-parse HEAD)"
pulled=0

# Runs on every exit. A failure after the pull puts the previous commit back. Database migrations are
# not reverted (they only move forward and old code must stay compatible with them); the backup made
# above is in backups/ if a migration itself was the problem.
finish() {
  code=$?
  trap - EXIT
  if [ "$code" -ne 0 ] && [ "$pulled" -eq 1 ]; then
    echo "Deployment failed (exit $code). Restoring $(git rev-parse --short "$prev")..." >&2
    if git reset --hard "$prev" && npm ci && npm run build && sudo systemctl restart mingly && healthy; then
      echo "Rolled back to $(git rev-parse --short "$prev"); the new version is NOT running." >&2
    else
      echo "ROLLBACK FAILED: the service may be down. See: journalctl -u mingly -n 50" >&2
    fi
  fi
  exit "$code"
}
trap finish EXIT
trap 'exit 1' INT TERM HUP

./deploy/backup.sh
git pull --ff-only
pulled=1
npm ci
npm run build
sudo systemctl restart mingly

# Fail (and roll back) if the new version does not come up.
if healthy; then
  echo "Deployed $(git rev-parse --short HEAD)"
  exit 0
fi
echo "Health check failed after restart. See: journalctl -u mingly -n 50" >&2
exit 1
