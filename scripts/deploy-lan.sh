#!/bin/sh
# Update only a clean main branch, then deploy this project's isolated services.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
if [ "$(git branch --show-current)" != main ]; then
  printf '%s\n' 'Expected the main branch; no update was made.' >&2; exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  printf '%s\n' 'Working tree has changes; preserve and review them before updating.' >&2; exit 1
fi
git pull --ff-only origin main
exec python3 "$root/scripts/deploy-lan.py" "$@"
