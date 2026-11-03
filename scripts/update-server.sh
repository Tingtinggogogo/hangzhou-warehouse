#!/usr/bin/env bash
set -euo pipefail
# Installed as a root-owned service; never stores private data in the checkout.
repo=Tingtinggogogo/hangzhou-warehouse
base=/opt/hangzhou-warehouse
exec 9>/run/warehouse-update.lock
flock -n 9 || exit 0
mkdir -p "$base/releases"
sha=$(curl --fail --silent --show-error --max-time 30 "https://api.github.com/repos/$repo/commits/main" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sha"])')
[[ "$sha" =~ ^[a-f0-9]{40}$ ]] || exit 1
if [[ -f "$base/current-sha" ]] && [[ $(cat "$base/current-sha") == "$sha" ]]; then exit 0; fi
status=$(curl --fail --silent --show-error --max-time 30 "https://api.github.com/repos/$repo/actions/workflows/verify.yml/runs?head_sha=$sha&event=push&per_page=1" | python3 -c 'import json,sys; r=json.load(sys.stdin).get("workflow_runs",[]); print(r[0].get("conclusion") if r else "pending")')
[[ "$status" == success ]] || exit 0
release="$base/releases/$sha"
mkdir -p "$release"
curl --fail --silent --show-error --location --max-time 120 "https://api.github.com/repos/$repo/tarball/$sha" | tar -xz --strip-components=1 -C "$release"
docker build --target test -t "warehouse-test:$sha" "$release"
docker build --target production -t "warehouse:$sha" "$release"
test -s "$base/data/warehouse.db"
docker network inspect warehouse-web >/dev/null 2>&1 || docker network create warehouse-web >/dev/null
# Stop the previous application only after both builds have passed; retain it for rollback.
previous=$(docker ps -aq --filter 'name=^warehouse-web-production$')
if [[ -n "$previous" ]]; then docker stop warehouse-web-production >/dev/null; docker rename warehouse-web-production warehouse-web-rollback; fi
if docker run -d --name warehouse-web-production --restart unless-stopped --network warehouse-web --network-alias warehouse-app --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m --cap-drop ALL --security-opt no-new-privileges --memory 512m --cpus 1 -v "$base/data:/data" "warehouse:$sha" >/dev/null; then
  healthy=false
  for attempt in $(seq 1 30); do
    if [[ $(docker inspect --format '{{.State.Health.Status}}' warehouse-web-production) == healthy ]]; then healthy=true; break; fi
    sleep 2
  done
  if [[ "$healthy" == true ]]; then
    printf '%s\n' "$sha" > "$base/current-sha"
    if [[ -n "$previous" ]]; then docker rm warehouse-web-rollback >/dev/null; fi
    exit 0
  fi
fi
docker rm -f warehouse-web-production >/dev/null 2>&1 || true
if [[ -n "$previous" ]]; then docker rename warehouse-web-rollback warehouse-web-production; docker start warehouse-web-production >/dev/null; fi
exit 1
