#!/usr/bin/env bash
# Private Postgres and Redis for development, on non-default ports, with data in .data/.
set -euo pipefail
export LC_ALL="${LC_ALL:-C}" # macOS Postgres refuses to start without a locale
cd "$(dirname "$0")/.." && set -- "$PWD/scripts/local-infra.sh" "$@" && SELF="$1" && shift
D="$PWD/.data"
PGPORT="${PGPORT:-55432}" RPORT="${RPORT:-56379}"
PATH="$PATH:/opt/homebrew/opt/postgresql@16/bin:/usr/lib/postgresql/16/bin"
case "${1:-start}" in
  start)
    mkdir -p "$D"
    [ -d "$D/pg" ] || initdb -D "$D/pg" -U postgres --auth=trust -E UTF8 --locale=C >/dev/null
    pg_ctl -D "$D/pg" status >/dev/null 2>&1 || pg_ctl -w -D "$D/pg" -l "$D/pg.log" -o "-p $PGPORT -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c max_connections=200 -c shared_buffers=512MB" start >/dev/null
    psql -h 127.0.0.1 -p "$PGPORT" -U postgres -tc "SELECT 1 FROM pg_database WHERE datname='blinkut'" | grep -q 1 || createdb -h 127.0.0.1 -p "$PGPORT" -U postgres blinkut
    redis-cli -p "$RPORT" ping >/dev/null 2>&1 || (cd "$D" && redis-server --port "$RPORT" --bind 127.0.0.1 --daemonize yes --appendonly yes --appendfsync everysec --pidfile redis.pid --logfile redis.log >/dev/null)
    echo "postgres :$PGPORT, redis :$RPORT ready" ;;
  stop)
    redis-cli -p "$RPORT" shutdown >/dev/null 2>&1 || true
    pg_ctl -D "$D/pg" -m fast stop >/dev/null 2>&1 || true ;;
  reset)
    bash "$SELF" stop; rm -rf "$D"; bash "$SELF" start ;;
esac
