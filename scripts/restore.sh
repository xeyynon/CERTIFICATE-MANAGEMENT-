#!/usr/bin/env bash
# Restore a backup made by scripts/backup.sh into this install's EMPTY database, then start everything.
# For a new server, or after replacing the volumes (docs/self-host.md, "Restore"). It never overwrites data:
# when the database already holds anything it stops and changes nothing, so running it twice is harmless.
#
# Usage: scripts/restore.sh backups/20261210T021500Z
# Order: checks → database container only → /data files → login roles → pg_restore (one transaction) →
# `docker compose up` (the migrate step applies any newer migrations and finds the restored signing key).
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "restore: $*" >&2; exit 1; }
src="${1:-}"
[ -n "$src" ] || die "usage: scripts/restore.sh <backup folder>"
for f in db.dump data.tar.gz migrations.txt SHA256SUMS; do [ -f "$src/$f" ] || die "$src/$f is missing: not a folder made by scripts/backup.sh"; done
(cd "$src" && sha256sum --check --quiet SHA256SUMS) || die "the files in $src do not match their SHA-256 sums: the backup is damaged"
command -v docker >/dev/null 2>&1 || die "docker is not installed"
docker compose version >/dev/null 2>&1 || die "the docker compose plugin (v2) is not installed"
[ -f .env ] || die "no .env in $(pwd); create it first (docs/self-host.md, step 4)"
docker compose config --quiet || die "the settings in .env are incomplete (compose named the missing value above)"

docker compose up -d --wait db
has_data="$(docker compose exec -T db psql -U cm_owner -d certmgmt -tA -c "SELECT to_regclass('public.schema_migrations') IS NOT NULL")"
if [ "$has_data" != "f" ]; then
  die "the database already holds data, so nothing was restored. Restore into fresh volumes: see docs/self-host.md, \"Restore\"."
fi

# /data first: if anything after this fails, the database is still empty and the script can simply be run again.
docker compose run --rm --no-deps -T --user root --entrypoint tar app -xzf - -C /data <"$src/data.tar.gz"

# A database dump carries grants but not login roles: create cm_app and cm_verify with the passwords in this
# .env (the migrate service holds both URLs), as migrate.ts does. Nothing secret is on a command line.
docker compose run --rm --no-deps -T migrate node --input-type=module -e "
import pg from 'pg';
const c = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
await c.connect();
for (const name of ['DATABASE_URL', 'VERIFY_DATABASE_URL']) {
  const u = new URL(process.env[name]);
  const role = decodeURIComponent(u.username);
  const found = await c.query('SELECT 1 FROM pg_roles WHERE rolname = \$1', [role]);
  await c.query((found.rowCount ? 'ALTER' : 'CREATE') + ' ROLE ' + c.escapeIdentifier(role) +
    ' LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ' + c.escapeLiteral(decodeURIComponent(u.password)));
}
await c.end();
"

# All or nothing: a failure rolls the whole restore back and leaves the database empty.
docker compose exec -T db pg_restore -U cm_owner -d certmgmt --no-password --exit-on-error --single-transaction <"$src/db.dump"

docker compose up -d --wait
echo "restore: restored $src (last migration in the backup: $(tail -n 1 "$src/migrations.txt")); all services are up"
