#!/bin/sh
# Disposable synthetic test only; never pass an existing project or directory.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/jasync-private-it.XXXXXXXX")
private="$scratch/private"
project="jasync-private-it-$(openssl rand -hex 6)"
export JASYNC_IMAGE="$project:test" JASYNC_ALLOWED_ORIGIN='app://obsidian.md'
python3 "$root/scripts/prepare-private-secrets.py" "$private"
cat > "$scratch/port.yaml" <<'EOF'
services:
  api:
    ports: !override
      - "127.0.0.1::8787"
EOF
compose() { docker compose --env-file "$private/compose.env" -p "$project" -f "$root/compose.yaml" -f "$private/compose.override.yaml" -f "$scratch/port.yaml" "$@"; }
cleanup() {
  status=$?
  trap - EXIT
  if ! compose down --volumes --remove-orphans; then
    printf 'Could not remove temporary project %s.\n' "$project" >&2; status=1
  fi
  if ! rm -f "$private/postgres-password" "$private/api-password" "$private/database-url" "$private/api-database-url" "$private/compose.env" "$private/compose.override.yaml" "$private/synthetic.dump" "$scratch/port.yaml" || ! rmdir "$private/admin-output" "$private" "$scratch"; then
    printf 'Could not remove temporary directory %s.\n' "$scratch" >&2; status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
compose build migrate
compose up -d --no-recreate --wait db
# Verify the operational backup can run with generated private credentials.
export JASYNC_PG_PASSWORD_FILE="$private/postgres-password" JASYNC_DB_URL_FILE="$private/database-url" JASYNC_API_DB_URL_FILE="$private/api-database-url"
python3 "$root/scripts/backup.py" --project "$project" --output "$private/synthetic.dump"
# These are generated synthetic credentials, sent over stdin only.
python3 "$root/scripts/setup-api-role.py" --env-file "$private/compose.env" --override "$private/compose.override.yaml" --project "$project" --password-file "$private/api-password"
compose run --rm --no-deps migrate
compose run --rm --no-deps grant-api
compose up -d --no-deps --no-build --wait api
api=$(compose ps -q api)
test "$(docker inspect --format '{{.Config.User}}' "$api")" = "$(id -u):$(id -g)"
docker exec "$api" /jasync-health
printf '%s\n' 'Private synthetic secret mounts and restricted API are ready.'
