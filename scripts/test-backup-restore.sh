#!/bin/sh
# Isolated synthetic integration test. Never point this at an existing project.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
JASYNC_TEST_PASSWORD=$(openssl rand -hex 24)
export JASYNC_TEST_PASSWORD
suffix=$(openssl rand -hex 6)
project="jasync-restore-it-$suffix"
compose="$root/compose.test.yaml"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/jasync-restore-it.XXXXXXXX")
archive="$scratch/backup.dump"
target="jasync_restore_$suffix"
cleanup() {
  status=$?
  trap - EXIT
  if ! docker compose -p "$project" -f "$compose" down --remove-orphans; then
    printf '%s\n' "Warning: could not remove temporary project $project" >&2
    [ "$status" -ne 0 ] || status=1
  fi
  if ! rm -f -- "$archive"; then
    printf '%s\n' "Warning: could not remove $archive" >&2
    [ "$status" -ne 0 ] || status=1
  fi
  if ! rmdir -- "$scratch"; then
    printf '%s\n' "Warning: could not remove $scratch" >&2
    [ "$status" -ne 0 ] || status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
docker compose -p "$project" -f "$compose" up -d --wait
address=$(docker compose -p "$project" -f "$compose" port db 5432)
case "$address" in
  127.0.0.1:*) port=${address#127.0.0.1:} ;;
  *) printf '%s\n' 'Could not determine loopback database port' >&2; exit 1 ;;
esac
case "$port" in ''|*[!0-9]*) printf '%s\n' 'Invalid database port' >&2; exit 1 ;; esac
base="postgres://jasync_test:${JASYNC_TEST_PASSWORD}@127.0.0.1:${port}"
JASYNC_TEST_DATABASE_URL="$base/jasync_test?sslmode=disable"
export JASYNC_TEST_DATABASE_URL
cd "$root/server"
go test -count=1 -run '^TestHTTPWithPostgresSyntheticClients$' ./internal/api
python3 "$root/scripts/backup.py" --project "$project" --compose-file "$compose" --database jasync_test --database-user jasync_test --output "$archive"
if python3 "$root/scripts/backup.py" --project "$project" --compose-file "$compose" --database jasync_test --database-user jasync_test --output "$archive" >/dev/null 2>&1; then
  printf '%s\n' 'Backup unexpectedly replaced an existing archive' >&2; exit 1
fi
python3 "$root/scripts/restore-new-database.py" --project "$project" --compose-file "$compose" --database-user jasync_test --backup "$archive" --target-database "$target"
if python3 "$root/scripts/restore-new-database.py" --project "$project" --compose-file "$compose" --database-user jasync_test --backup "$archive" --target-database "$target" >/dev/null 2>&1; then
  printf '%s\n' 'Restore unexpectedly replaced an existing database' >&2; exit 1
fi
JASYNC_TEST_DATABASE_URL="$base/$target?sslmode=disable" JASYNC_RESTORE_TEST=1 go test -count=1 -run '^TestRestoredSyntheticRevision$' ./internal/api
# The password is generated exclusively for this disposable project; pass SQL
# through stdin and do not display the credential.
printf "CREATE ROLE jasync_restore_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '%s';\n" "$JASYNC_TEST_PASSWORD" |
  docker compose -p "$project" -f "$compose" exec -T db psql -U jasync_test -d postgres -v ON_ERROR_STOP=1 >/dev/null
JASYNC_DATABASE_URL="$base/$target?sslmode=disable" go run ./cmd/jasync-admin grant-api -role jasync_restore_api
JASYNC_TEST_DATABASE_URL="postgres://jasync_restore_api:${JASYNC_TEST_PASSWORD}@127.0.0.1:${port}/${target}?sslmode=disable" JASYNC_RESTORE_TEST=1 JASYNC_RESTORE_RESTRICTED=1 go test -count=1 -run '^TestRestoredSyntheticRevision$' ./internal/api
