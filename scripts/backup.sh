#!/usr/bin/env bash
# Back up a self-hosted install (docs/self-host.md): the database (pg_dump, custom format) and the /data volume
# (signing keys, template backgrounds, logos) into backups/<UTC time>/, with SHA-256 sums. Reads only; safe to
# run at any time and as often as you like. A run that fails leaves no half-written backup folder.
#
# The folder holds the PRIVATE signing keys. It is created readable by this user only; copy it off the server
# encrypted (docs/self-host.md, "Backups").
#
# Usage: scripts/backup.sh            (BACKUP_DIR=/path to write somewhere other than ./backups)
# Works on the compose project in this folder; COMPOSE_FILE, COMPOSE_PROFILES, COMPOSE_PROJECT_NAME apply as usual.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "backup: $*" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || die "docker is not installed"
docker compose version >/dev/null 2>&1 || die "the docker compose plugin (v2) is not installed"
[ -f .env ] || die "no .env in $(pwd); create it first (docs/self-host.md, step 4)"
docker compose config --quiet || die "the settings in .env are incomplete (compose named the missing value above)"
running="$(docker compose ps --status running --services)"
printf '%s\n' "$running" | grep -qx db || die "the db service is not running; start it with: docker compose up -d --wait db"

root="${BACKUP_DIR:-backups}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dest="$root/$stamp"
[ ! -e "$dest" ] || die "$dest already exists; wait a second and run again"
umask 077
mkdir -p "$root"
tmp="$(mktemp -d "$root/.partial-$stamp.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

# A consistent snapshot of the whole database, as the owner role (roles are re-created by restore.sh).
docker compose exec -T db pg_dump -U cm_owner -d certmgmt --format=custom --no-password >"$tmp/db.dump"
docker compose exec -T db psql -U cm_owner -d certmgmt -tA -c 'SELECT name FROM schema_migrations ORDER BY name' >"$tmp/migrations.txt"
# The /data volume through the app image (no extra image needed), numeric owners kept.
docker compose run --rm --no-deps -T --user root --entrypoint tar app -czf - -C /data . >"$tmp/data.tar.gz"
[ -s "$tmp/db.dump" ] && [ -s "$tmp/data.tar.gz" ] || die "an empty dump or archive was written; nothing kept"

(cd "$tmp" && sha256sum db.dump data.tar.gz migrations.txt >SHA256SUMS)
mv "$tmp" "$dest"
trap - EXIT
echo "backup: wrote $dest ($(du -sh "$dest" | cut -f1), last migration $(tail -n 1 "$dest/migrations.txt"))"
