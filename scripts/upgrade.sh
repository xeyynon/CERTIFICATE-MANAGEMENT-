#!/usr/bin/env bash
# Upgrade a self-hosted install to the code in this folder (after `git pull`): back up, build, migrate,
# restart, check health. Safe to run again: with nothing new, the build is cached and no migration runs. The
# app may still restart on the same code (a few seconds) when the builder stamps a new image id, as Docker
# Desktop's builder did in testing.
#
# Usage: scripts/upgrade.sh
#   HEALTH_URL=https://... to check another address than the app's PUBLIC_BASE_URL;
#   HEALTH_INSECURE=1 only for a local test behind `tls internal` (curl -k).
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "upgrade: $*" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || die "docker is not installed"
command -v curl >/dev/null 2>&1 || die "curl is not installed (apt install curl)"
docker compose version >/dev/null 2>&1 || die "the docker compose plugin (v2) is not installed"
[ -f .env ] || die "no .env in $(pwd); create it first (docs/self-host.md, step 4)"
docker compose config --quiet || die "the settings in .env are incomplete (compose named the missing value above)"

# 1. A backup first, so a bad migration can be undone (scripts/restore.sh into fresh volumes).
running="$(docker compose ps --status running --services)"
if printf '%s\n' "$running" | grep -qx db; then
  bash scripts/backup.sh
else
  echo "upgrade: the database is not running, so there is nothing to back up yet (first start)"
fi

# 2. Build the new image while the old one keeps serving.
docker compose build

# 3. Migrations and the signing-key check, before the new code starts. The old app keeps running meanwhile;
#    migrations only add (playbook DEP-41), so old code works on the new schema for these seconds.
docker compose up -d --wait db
docker compose run --rm migrate || die "migrations failed; the old app is still running unchanged. Restore point: the backup above"

# 4. Replace what changed and wait for the health checks (the app's runs a real database query).
docker compose up -d --wait

# 4b. Refresh the static verify copy (Phase 3): the new page build and anything missed. Idempotent.
docker compose run --rm app node server/dist/modules/publish/republish.js || echo "upgrade: warning: republish failed; static verify copy may be stale (re-run it by hand)" >&2

# 5. The same check from outside, through the proxy when there is one.
url="${HEALTH_URL:-$(docker compose exec -T app printenv PUBLIC_BASE_URL)}"
url="${url%/}/api/health"
k=""
[ "${HEALTH_INSECURE:-}" = "1" ] && k="-k"
ok=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS $k --max-time 10 "$url" >/dev/null; then ok=1; break; fi
  sleep 3
done
[ -n "$ok" ] || die "$url did not answer OK after the restart; see: docker compose logs --tail=100 app proxy"
echo "upgrade: done; $url answers OK"
