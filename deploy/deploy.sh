#!/bin/sh
# Update the running server to the latest commit of the current branch.
# Usage on the server: /opt/mingly/deploy/deploy.sh
set -eu
cd "$(dirname "$0")/.."

./deploy/backup.sh
git pull --ff-only
npm ci

export VITE_APP_VERSION="$(node -p "require('./package.json').version")"
export VITE_APP_COMMIT="$(git rev-parse --short HEAD)"

npm run build
sudo systemctl restart mingly

# Fail the deployment if the new version does not come up.
port="${PORT:-3000}"
if [ -f .env ]; then
  env_port="$(sed -n 's/^PORT=//p' .env | tail -n 1)"
  port="${env_port:-$port}"
fi
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${port}/health" > /dev/null 2>&1; then
    echo "Deployed ${VITE_APP_VERSION} (${VITE_APP_COMMIT})"
    exit 0
  fi
  sleep 1
done
echo "Health check failed after restart. See: journalctl -u mingly -n 50" >&2
exit 1
