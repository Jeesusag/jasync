#!/bin/sh
# Synthetic loopback proxy test, isolated from the host network and Nginx.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/jasync-nginx-it.XXXXXXXX")
container=''
cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$container" ]; then docker stop "$container" >/dev/null || status=1; fi
  rm -f "$scratch/nginx.conf" || status=1
  rmdir "$scratch" || status=1
  exit "$status"
}
trap cleanup EXIT
python3 - "$root" "$scratch/nginx.conf" <<'PY'
import importlib.util
from pathlib import Path
import sys
spec=importlib.util.spec_from_file_location("nginx_config", Path(sys.argv[1])/"scripts/install-loopback-nginx.py")
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
config="events {}\nhttp {\nserver { listen 127.0.0.1:18788; location = /readyz { return 204; } }\n"+module.render("obsidiansync.hospitalmoscati.com",18787,18788)+"\n}\n"
Path(sys.argv[2]).write_text(config,encoding="utf-8")
PY
container=$(docker run -d --rm --network none --mount "type=bind,src=$scratch/nginx.conf,dst=/tmp/jasync-nginx.conf,readonly" nginx:1.27-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10 nginx -c /tmp/jasync-nginx.conf -g 'daemon off;')
docker exec "$container" nginx -t -c /tmp/jasync-nginx.conf
docker exec "$container" wget -q -O /dev/null http://127.0.0.1:18787/readyz
printf '%s\n' 'Synthetic loopback Nginx proxy responded successfully.'
