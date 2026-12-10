#!/bin/sh
# Synthetic TLS test; trust only this temporary certificate, never bypass TLS.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/jasync-nginx-tls.XXXXXXXX")
container=''
cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$container" ]; then docker stop "$container" >/dev/null || status=1; fi
  rm -f "$scratch/nginx.conf" "$scratch/cert.pem" "$scratch/key.pem" "$scratch/unrelated.pem" "$scratch/unrelated.key" || status=1
  rmdir "$scratch" || status=1
  exit "$status"
}
trap cleanup EXIT
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$scratch/key.pem" -out "$scratch/cert.pem" -days 2 -subj '/CN=sync.example.test' -addext 'subjectAltName=DNS:sync.example.test' >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$scratch/unrelated.key" -out "$scratch/unrelated.pem" -days 2 -subj '/CN=Unrelated synthetic CA' >/dev/null 2>&1
chmod 755 "$scratch"
chmod 644 "$scratch/cert.pem" "$scratch/key.pem" # Synthetic test key only.
python3 - "$root" "$scratch/nginx.conf" <<'PY'
import importlib.util
from pathlib import Path
import sys
def load(name,path):
    spec=importlib.util.spec_from_file_location(name,Path(sys.argv[1])/"scripts"/path)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
loop=load("nginx_loop","install-loopback-nginx.py")
tls=load("nginx_tls","install-lan-tls.py")
config="""events {}
http {
server {
    listen 127.0.0.1:18788;
    location = /readyz { return 204; }
    location = /v1/pair/redeem-retryable {
        add_header Retry-After 60 always;
        add_header Access-Control-Allow-Origin app://obsidian.md always;
        add_header Access-Control-Expose-Headers Retry-After always;
        return 429;
    }
}
"""+loop.render("sync.example.test",18787,18788)+tls.render("sync.example.test","127.0.0.1",18443,18788,"/certs/cert.pem","/certs/key.pem")+"\n}\n"
Path(sys.argv[2]).write_text(config,encoding="utf-8")
PY
container=$(docker run -d --rm --network none --mount "type=bind,src=$scratch,dst=/certs,readonly" nginx:1.27-alpine@sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10 nginx -c /certs/nginx.conf -g 'daemon off;')
docker exec "$container" nginx -t -c /certs/nginx.conf
response=$(printf 'GET /readyz HTTP/1.1\r\nHost: sync.example.test\r\nConnection: close\r\n\r\n' | docker run --rm -i --network "container:$container" --mount "type=bind,src=$scratch/cert.pem,dst=/tmp/ca.pem,readonly" --entrypoint openssl postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9 s_client -connect 127.0.0.1:18443 -servername sync.example.test -verify_hostname sync.example.test -verify_return_error -CAfile /tmp/ca.pem -quiet 2>/dev/null)
printf '%s' "$response" | grep -q 'HTTP/1.1 204'
response=$(printf 'POST /v1/pair/redeem-retryable HTTP/1.1\r\nHost: sync.example.test\r\nOrigin: app://obsidian.md\r\nContent-Length: 0\r\nConnection: close\r\n\r\n' | docker run --rm -i --network "container:$container" --mount "type=bind,src=$scratch/cert.pem,dst=/tmp/ca.pem,readonly" --entrypoint openssl postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9 s_client -connect 127.0.0.1:18443 -servername sync.example.test -verify_hostname sync.example.test -verify_return_error -CAfile /tmp/ca.pem -quiet 2>/dev/null)
printf '%s\n' "$response" | tr -d '\r' | python3 -c 'import sys; from email.parser import Parser; data=sys.stdin.read(); head=data.split("\n\n",1)[0].split("\n",1); assert head[0].startswith("HTTP/1.1 429 "); headers=Parser().parsestr(head[1]); assert headers.get_all("Retry-After")==["60"]; assert headers.get_all("Access-Control-Allow-Origin")==["app://obsidian.md"]; assert headers.get_all("Access-Control-Expose-Headers")==["Retry-After"]'
if printf '' | docker run --rm -i --network "container:$container" --mount "type=bind,src=$scratch/cert.pem,dst=/tmp/ca.pem,readonly" --entrypoint openssl postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9 s_client -connect 127.0.0.1:18443 -servername wrong.example.test -verify_hostname wrong.example.test -verify_return_error -CAfile /tmp/ca.pem -quiet >/dev/null 2>&1; then
  printf '%s\n' 'TLS unexpectedly accepted a wrong hostname.' >&2; exit 1
fi
if printf '' | docker run --rm -i --network "container:$container" --mount "type=bind,src=$scratch/unrelated.pem,dst=/tmp/ca.pem,readonly" --entrypoint openssl postgres:17.12@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9 s_client -connect 127.0.0.1:18443 -servername sync.example.test -verify_hostname sync.example.test -verify_return_error -CAfile /tmp/ca.pem -quiet >/dev/null 2>&1; then
  printf '%s\n' 'TLS unexpectedly accepted an untrusted certificate.' >&2; exit 1
fi
printf '%s\n' 'Synthetic HTTPS proxy and hostname validation passed.'
