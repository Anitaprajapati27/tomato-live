#!/bin/sh
set -e

# Redis lives inside this container: disposable data only (locations, queue, locks)
redis-server --bind 127.0.0.1 --save "" --appendonly no \
  --maxmemory 150mb --maxmemory-policy noeviction --daemonize no &

for i in $(seq 1 40); do
  if redis-cli -h 127.0.0.1 ping 2>/dev/null | grep -q PONG; then break; fi
  sleep 0.5
done

node dist/db/migrate.js
exec node dist/server.js