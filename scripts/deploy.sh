#!/usr/bin/env bash
# Deploy or update the whole stack on one Linux server. Safe to run again: it keeps .env and the data.
set -euo pipefail
cd "$(dirname "$0")/.."

SUDO=""; [ "$(id -u)" = 0 ] || SUDO=sudo
if ! command -v docker >/dev/null; then
  echo "Installing Docker..."
  curl -fsSL https://get.docker.com | $SUDO sh
fi
DOCKER="docker"; docker info >/dev/null 2>&1 || DOCKER="$SUDO docker"

if [ ! -f .env ]; then
  if [ -z "${SITE_ADDRESS:-}" ]; then
    ip=$(curl -4 -fsS --max-time 10 https://api.ipify.org)
    SITE_ADDRESS="${ip//./-}.sslip.io"
  fi
  (
    umask 077
    while IFS= read -r line; do
      case "$line" in
        SITE_ADDRESS=*) echo "SITE_ADDRESS=$SITE_ADDRESS" ;;
        POSTGRES_PASSWORD=|JWT_SECRET=|INTERNAL_TOKEN=|ADMIN_TOKEN=) echo "$line$(openssl rand -hex 32)" ;;
        *) echo "$line" ;;
      esac
    done < .env.production.example > .env
  )
  echo "Wrote .env with new secrets. Keep it on this server and never commit it."
elif [ -n "${SITE_ADDRESS:-}" ]; then
  sed -i "s|^SITE_ADDRESS=.*|SITE_ADDRESS=$SITE_ADDRESS|" .env
fi

$DOCKER compose up -d --build --remove-orphans
# An update replaces the Caddyfile, but a running container keeps the old one until it is recreated.
$DOCKER compose up -d --no-deps --force-recreate caddy

site=$(grep '^SITE_ADDRESS=' .env | cut -d= -f2-)
case "$site" in :*) url="http://localhost" ;; *) url="https://$site" ;; esac
echo "Waiting for $url (the first certificate can take a minute)..."
for _ in $(seq 60); do
  # The catalogue answers only when gateway, catalogue, Postgres and Redis all work.
  if curl -fsS --max-time 5 "$url/api/stores/store-001/products" >/dev/null 2>&1; then
    echo "Live: $url   dashboard: $url/ops"
    exit 0
  fi
  sleep 3
done
echo "Not reachable at $url yet. Check that ports 80 and 443 are open, then: $DOCKER compose logs --tail 50" >&2
exit 1
