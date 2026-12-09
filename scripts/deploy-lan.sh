#!/bin/sh
# Lock, update only a clean main branch, then deploy isolated services.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec python3 "$root/scripts/deploy-bootstrap.py" "$@"
