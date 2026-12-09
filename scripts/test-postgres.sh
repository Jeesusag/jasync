#!/bin/sh
# Integration tests only: create and remove an isolated, disposable database.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
JASYNC_TEST_PASSWORD=$(openssl rand -hex 24)
export JASYNC_TEST_PASSWORD
project="jasync-it-$(openssl rand -hex 6)"
compose="$root/compose.test.yaml"
cleanup() {
  status=$?
  trap - EXIT
  if ! docker compose -p "$project" -f "$compose" down --remove-orphans; then
    printf '%s\n' "Warning: could not remove temporary project $project" >&2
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
JASYNC_TEST_DATABASE_URL="postgres://jasync_test:${JASYNC_TEST_PASSWORD}@127.0.0.1:${port}/jasync_test?sslmode=disable"
export JASYNC_TEST_DATABASE_URL
cd "$root/server"
JASYNC_DATABASE_URL="$JASYNC_TEST_DATABASE_URL" go run ./cmd/jasync-admin migrate
for package in ./migrations ./internal/store ./internal/api ./cmd/jasync-admin; do
  go test -count=1 "$package"
done
