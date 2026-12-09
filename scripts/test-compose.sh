#!/bin/sh
# Disposable local verification only. This script creates a unique project
# and removes that project's containers, network and test volume on exit.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
project="jasync-local-$(openssl rand -hex 6)"
folder=$(mktemp -d "${TMPDIR:-/tmp}/jasync-compose-XXXXXXXX")
chmod 755 "$folder"
password=$(openssl rand -hex 24)
api_password=$(openssl rand -hex 24)
printf '%s' "$password" > "$folder/pg-password"
printf 'postgres://jasync:%s@db:5432/jasync?sslmode=disable' "$password" > "$folder/db-url"
printf 'postgres://jasync_api:%s@db:5432/jasync?sslmode=disable' "$api_password" > "$folder/api-db-url"
# Synthetic credentials only: the non-root API must read these bind mounts.
chmod 644 "$folder/pg-password" "$folder/db-url" "$folder/api-db-url"
# This writable directory contains synthetic credentials only. A real operator
# must restrict access rather than use these test permissions.
mkdir "$folder/admin-output"
chmod 777 "$folder/admin-output"
cat > "$folder/override.yaml" <<'EOF'
services:
  api:
    ports: !override
      - "127.0.0.1::8787"
EOF
export JASYNC_PG_PASSWORD_FILE="$folder/pg-password" JASYNC_DB_URL_FILE="$folder/db-url" JASYNC_API_DB_URL_FILE="$folder/api-db-url" JASYNC_API_DB_ROLE=jasync_api JASYNC_IMAGE="${project}:test" JASYNC_ALLOWED_ORIGIN='app://obsidian.md,http://localhost'
compose() { docker compose -p "$project" -f "$root/compose.yaml" -f "$folder/override.yaml" "$@"; }
cleanup() {
  status=$?
  trap - EXIT
  if ! compose down --volumes --remove-orphans; then
    printf 'Could not remove temporary project %s; inspect it manually.\n' "$project" >&2
    status=1
  fi
  if ! rm -f "$folder/pg-password" "$folder/db-url" "$folder/api-db-url" "$folder/override.yaml" "$folder/admin-output/device.jasync-secret.json" "$folder/admin-output/invite.jasync-secret.json" || ! rmdir "$folder/admin-output" "$folder"; then
    printf 'Could not remove temporary directory %s.\n' "$folder" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
compose up -d --wait db
printf "CREATE ROLE jasync_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '%s';\n" "$api_password" | compose exec -T db psql -U jasync -d jasync -v ON_ERROR_STOP=1 >/dev/null
compose up -d --build --wait
api=$(compose ps -q api)
db=$(compose ps -q db)
test -n "$api" && test -n "$db"
# Exercise administration through the packaged image and private DB network.
# Read only IDs from the synthetic credential; never print its token or code.
compose run --rm --no-deps --entrypoint /jasync-admin --volume "$folder/admin-output:/output" migrate init -out /output/device.jasync-secret.json
vault=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["vault_id"])' "$folder/admin-output/device.jasync-secret.json")
device=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["device_id"])' "$folder/admin-output/device.jasync-secret.json")
compose run --rm --no-deps --entrypoint /jasync-admin --volume "$folder/admin-output:/output" migrate invite -out /output/invite.jasync-secret.json -vault "$vault" -issuer "$device"
if compose run --rm --no-deps --entrypoint /jasync-admin --volume "$folder/admin-output:/output" migrate init -out /output/device.jasync-secret.json >/dev/null 2>&1; then
  printf 'Initialization unexpectedly replaced an existing credential.\n' >&2; exit 1
fi
test -z "$(docker port "$db")"
test "$(docker inspect --format '{{.Config.User}}' "$api")" = '65532:65532'
mounts=$(docker inspect --format '{{range .Mounts}}{{println .Destination}}{{end}}' "$api")
printf '%s\n' "$mounts" | grep -Fx /run/secrets/api_database_url >/dev/null
if printf '%s\n' "$mounts" | grep -Fx /run/secrets/database_url >/dev/null; then
  printf 'Administrative credential mounted in API.\n' >&2
  exit 1
fi
docker exec "$db" psql -U jasync -d jasync -v ON_ERROR_STOP=1 -c "INSERT INTO vaults(id) VALUES ('10000000-0000-4000-8000-000000000099')" >/dev/null
api_started=$(docker inspect --format '{{.State.StartedAt}}' "$api")
compose stop db
if docker exec "$api" /jasync-health >/dev/null 2>&1; then
  printf 'API readiness unexpectedly succeeded while the database was stopped.\n' >&2
  exit 1
fi
compose start db
ready=false
for attempt in $(seq 1 30); do
  if docker exec "$db" pg_isready -U jasync -d jasync >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
test "$ready" = true
count=$(docker exec "$db" psql -U jasync -d jasync -At -c "SELECT count(*) FROM vaults WHERE id='10000000-0000-4000-8000-000000000099'")
test "$count" = 1
# The existing API must recover its connection without a restart or redeploy.
ready=false
for attempt in $(seq 1 30); do
  if docker exec "$api" /jasync-health >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
test "$ready" = true
test "$(compose ps -q api)" = "$api"
test "$(docker inspect --format '{{.State.StartedAt}}' "$api")" = "$api_started"
compose restart api
ready=false
for attempt in $(seq 1 30); do
  if docker exec "$api" /jasync-health >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
test "$ready" = true
docker exec "$db" psql -U jasync -d jasync -v ON_ERROR_STOP=1 -c "ALTER TABLE revisions DISABLE TRIGGER jasync_reserve_revision_operation" >/dev/null
if docker exec "$api" /jasync-health >/dev/null 2>&1; then
  printf 'Readiness unexpectedly accepted a disabled integrity trigger.\n' >&2
  exit 1
fi
docker exec "$db" psql -U jasync -d jasync -v ON_ERROR_STOP=1 -c "ALTER TABLE revisions ENABLE TRIGGER jasync_reserve_revision_operation" >/dev/null
docker exec "$api" /jasync-health >/dev/null 2>&1
address=$(compose port api 8787)
case "$address" in 127.0.0.1:*) ;; *) printf 'Unexpected API bind address.\n' >&2; exit 1;; esac
for origin in 'app://obsidian.md' 'http://localhost'; do
  status=$(curl --silent --output /dev/null --write-out '%{http_code}' -X OPTIONS -H "Origin: $origin" -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: authorization,content-type' "http://$address/readyz")
  test "$status" = 204 || { printf 'Configured origin rejected.\n' >&2; exit 1; }
done
status=$(curl --silent --output /dev/null --write-out '%{http_code}' -X OPTIONS -H 'Origin: https://unexpected.example' -H 'Access-Control-Request-Method: POST' "http://$address/readyz")
test "$status" = 403 || { printf 'Unexpected origin accepted.\n' >&2; exit 1; }
printf 'Compose: test data persisted; database private, API on loopback and non-root.\n'
