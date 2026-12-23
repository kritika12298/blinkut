#!/usr/bin/env bash
# Restart the local stack in the background and wait until it is ready.
cd "$(dirname "$0")/.."
[ -f .data/app.pid ] && kill "$(cat .data/app.pid)" 2>/dev/null && sleep 2
nohup node --env-file=.env.example src/all.ts > .data/app.log 2>&1 &
echo $! > .data/app.pid
for p in 8080 8101 8102 8103 8104 8105 8106; do
  for _ in $(seq 100); do curl -sf "localhost:$p/ready" >/dev/null && break; sleep 0.1; done
done
echo "ready on http://localhost:8080 (logs in .data/app.log)"
