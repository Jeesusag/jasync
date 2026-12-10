#!/usr/bin/env python3
"""Deploy an isolated experimental Jasync instance for local diagnostics."""
import argparse
from contextlib import contextmanager
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import subprocess
import sys
from datetime import datetime, timezone
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parent.parent
PROJECT = "jasync-lan"
HOST = "obsidiansync.hospitalmoscati.com"
origin_spec = importlib.util.spec_from_file_location("jasync_lan_origins", ROOT / "scripts/lan-origins.py")
origin_config = importlib.util.module_from_spec(origin_spec)
origin_spec.loader.exec_module(origin_config)


@contextmanager
def deployment_lock():
    path = Path.home() / ".jasync-lan.lock"
    inherited = os.environ.get("JASYNC_DEPLOY_LOCK_FD")
    fd = int(inherited) if inherited is not None else os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RuntimeError("deployment lock ownership or permissions require review")
        path_info = path.lstat()
        if stat.S_ISLNK(path_info.st_mode) or (path_info.st_dev, path_info.st_ino) != (info.st_dev, info.st_ino):
            raise RuntimeError("deployment lock changed; inspect before continuing")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("another Jasync deployment is already running") from None
        try:
            yield fd
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def command(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def available_ports():
    held = []
    try:
        for _ in range(2):
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sock.bind(("127.0.0.1", 0))
            held.append(sock)
        return [sock.getsockname()[1] for sock in held]
    finally:
        for sock in held:
            sock.close()


def verify_local_docker(env):
    host = env.get("DOCKER_HOST")
    if not host:
        result = command(["docker", "context", "inspect"], env=env, capture_output=True, text=True)
        contexts = json.loads(result.stdout)
        if len(contexts) != 1:
            raise RuntimeError("cannot identify the active Docker context")
        host = contexts[0]["Endpoints"]["docker"]["Host"]
    if not host.startswith("unix://"):
        raise RuntimeError("Docker must use a local Unix socket")
    command(["docker", "info", "--format", "{{.ServerVersion}}"], env=env, stdout=subprocess.DEVNULL)


def assert_project_unoccupied(env):
    result = command(["docker", "compose", "ls", "--all", "--format", "json"], env=env, capture_output=True, text=True)
    if any(item.get("Name") == PROJECT for item in json.loads(result.stdout)):
        raise RuntimeError("the project name is already in use; no resources were changed")
    for kind, name in [("volume", PROJECT + "_postgres_data"), ("network", PROJECT + "_private")]:
        result = subprocess.run(["docker", kind, "inspect", name], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        if result.returncode == 0:
            raise RuntimeError(f"an existing {kind} uses the project name; inspect it before continuing")


def verify_project_owner(private: Path, env):
    result = command(["docker", "compose", "ls", "--all", "--format", "json"], env=env, capture_output=True, text=True)
    for item in json.loads(result.stdout):
        if item.get("Name") == PROJECT:
            files = item.get("ConfigFiles", "").split(",")
            if set(files) != {str(ROOT / "compose.yaml"), str(private / "compose.override.yaml")}:
                raise RuntimeError("another Compose configuration uses this project name")


def verify_existing_volume(env):
    result = subprocess.run(["docker", "volume", "inspect", PROJECT + "_postgres_data", "--format", '{{index .Labels "com.docker.compose.project"}}'], env=env, capture_output=True, text=True, check=False)
    if result.returncode != 0 or result.stdout.strip() != PROJECT:
        raise RuntimeError("existing deployment volume is missing or belongs to another project; no new database was created")


def backup_directory(private: Path, create=False) -> Path:
    directory = private / "backups"
    if create:
        directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("backup directory ownership or permissions require review")
    return directory


def verify_proxy(state):
    # This endpoint is deliberately reachable only from the server itself.
    request = Request(f"http://127.0.0.1:{state['proxy_port']}/readyz", headers={"Host": state["host"]})
    with build_opener(ProxyHandler({})).open(request, timeout=5) as response:
        if response.status != 204:
            raise RuntimeError("local Nginx readiness check failed")


def read_owner(private: Path):
    directory = private / "admin-output"
    info = directory.lstat()
    if directory.is_symlink() or not directory.is_dir() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("private credential directory requires review")
    path = directory / "owner.jasync-secret.json"
    if not path.exists() and not path.is_symlink():
        return None
    info = path.lstat()
    if path.is_symlink() or not path.is_file() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("owner credential permissions require review")
    value = json.loads(path.read_text(encoding="utf-8"))
    uuid = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    if not isinstance(value, dict) or set(value) != {"vault_id", "device_id", "token"} or not isinstance(value["vault_id"], str) or not re.fullmatch(uuid, value["vault_id"]) or not isinstance(value["device_id"], str) or not re.fullmatch(uuid, value["device_id"]) or not isinstance(value["token"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value["token"]):
        raise RuntimeError("owner credential is incomplete; preserve it for recovery")
    return value


def additional_owner_path(private: Path, name: str) -> Path:
    # Names are operator labels, not person identities or authentication.
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?", name):
        raise ValueError("use a lowercase vault label of 1–32 letters, digits or internal hyphens")
    directory = private / "admin-output"
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("private credential directory requires review")
    return directory / ("vault-" + name + ".jasync-secret.json")


def read_additional_owner(private: Path, name: str):
    return read_vault_credential(additional_owner_path(private, name))


def additional_recovery_path(private: Path, name: str, recovery_id: str) -> Path:
    original = additional_owner_path(private, name)
    if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", recovery_id):
        raise ValueError("invalid recovery identifier")
    return original.parent / ("recovery-" + name + "-" + recovery_id + ".jasync-secret.json")


def read_vault_credential(path: Path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 1024:
        raise RuntimeError("vault credential permissions or size require review")
    value = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=origin_config.strict_object)
    uuid = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    if not isinstance(value, dict) or set(value) != {"vault_id", "device_id", "token"} or not all(isinstance(value[k], str) and re.fullmatch(uuid, value[k]) for k in ("vault_id", "device_id")) or not isinstance(value["token"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]", value["token"]):
        raise RuntimeError("vault credential is incomplete; preserve it for recovery")
    return value


def read_additional_recovery_owner(private: Path, name: str, recovery_id: str):
    original = read_additional_owner(private, name)
    recovered = read_vault_credential(additional_recovery_path(private, name, recovery_id))
    if recovered["vault_id"] != original["vault_id"]:
        raise RuntimeError("recovery credential belongs to another vault")
    return recovered


def initial_recovery_path(private: Path, recovery_id: str) -> Path:
    # Reuse the private-directory and identifier checks without sharing names
    # with an operator-supplied additional-vault label.
    directory = additional_owner_path(private, "initial").parent
    if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", recovery_id):
        raise ValueError("invalid recovery identifier")
    return directory / ("deployment-recovery-" + recovery_id + ".jasync-secret.json")


def read_initial_recovery_owner(private: Path, recovery_id: str):
    original = read_owner(private)
    if original is None:
        raise RuntimeError("deployment owner credential is missing")
    recovered = read_vault_credential(initial_recovery_path(private, recovery_id))
    if recovered["vault_id"] != original["vault_id"]:
        raise RuntimeError("recovery credential belongs to another vault")
    return recovered


class RejectCredentialRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def verify_owner(owner, state):
    request = Request(f"http://127.0.0.1:{state['api_port']}/v1/vaults/{owner['vault_id']}/capabilities", headers={"Authorization": "Bearer " + owner["token"]})
    with build_opener(ProxyHandler({}), RejectCredentialRedirect()).open(request, timeout=5) as response:
        if response.status != 200:
            raise RuntimeError("owner credential verification failed")


def verify_owner_identity(owner, state):
    request = Request(f"http://127.0.0.1:{state['api_port']}/v1/vaults/{owner['vault_id']}/device-identity", headers={"Authorization": "Bearer " + owner["token"]})
    with build_opener(ProxyHandler({}), RejectCredentialRedirect()).open(request, timeout=5) as response:
        if response.status != 200:
            raise RuntimeError("credential identity verification failed")
        body = response.read(1025)
    if len(body) > 1024:
        raise RuntimeError("credential identity response too large")
    value = json.loads(body, object_pairs_hook=origin_config.strict_object)
    if not isinstance(value, dict) or set(value) != {"vault_id", "device_id"} or value["vault_id"] != owner["vault_id"] or value["device_id"] != owner["device_id"]:
        raise RuntimeError("credential identity does not match the server")


def prepare(private: Path, env, host=HOST, *, allow_create=True):
    private = private.parent.resolve(strict=True) / private.name
    state_path = private / "deployment.json"
    if not private.exists() and not private.is_symlink():
        if not allow_create:
            raise RuntimeError("deployment state is missing; no configuration was created")
        assert_project_unoccupied(env)
        command([sys.executable, str(ROOT / "scripts/prepare-private-secrets.py"), str(private)], env=env)
        api_port, proxy_port = available_ports()
        with (private / "compose.env").open("a", encoding="utf-8") as output:
            output.write(f"JASYNC_API_PORT={api_port}\n")
            output.flush()
            os.fsync(output.fileno())
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        fd = os.open(state_path, flags, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as state:
            json.dump({"version": 1, "project": PROJECT, "repository": str(ROOT), "host": host, "api_port": api_port, "proxy_port": proxy_port}, state)
            state.flush()
            os.fsync(state.fileno())
    if private.is_symlink() or not state_path.is_file() or state_path.is_symlink():
        raise RuntimeError("deployment state is missing or unsafe; preserve the directory for inspection")
    if private.stat().st_uid != os.getuid() or private.stat().st_mode & 0o077:
        raise RuntimeError("private directory ownership or permissions require review")
    for name in ("postgres-password", "api-password", "database-url", "api-database-url", "compose.env", "compose.override.yaml", "deployment.json"):
        item = private / name
        info = item.lstat()
        if item.is_symlink() or not item.is_file() or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RuntimeError("private file ownership or permissions require review")
    state = json.loads(state_path.read_text(encoding="utf-8"))
    if set(state) != {"version", "project", "repository", "host", "api_port", "proxy_port"} or state["version"] != 1 or state["project"] != PROJECT or state["repository"] != str(ROOT) or state["host"] != host:
        raise RuntimeError("deployment state differs; no existing resources were adopted")
    if not all(isinstance(state[k], int) and 2000 <= state[k] <= 65535 for k in ("api_port", "proxy_port")) or state["api_port"] == state["proxy_port"]:
        raise RuntimeError("invalid deployment ports")
    expected = {
        "JASYNC_PG_PASSWORD_FILE": str(private / "postgres-password"),
        "JASYNC_DB_URL_FILE": str(private / "database-url"),
        "JASYNC_API_DB_URL_FILE": str(private / "api-database-url"),
        "JASYNC_API_DB_ROLE": "jasync_api",
        "JASYNC_API_PORT": str(state["api_port"]),
    }
    values = {}
    for line in (private / "compose.env").read_text(encoding="utf-8").splitlines():
        key, value = line.split("=", 1)
        if key in values:
            raise RuntimeError("duplicate Compose setting")
        values[key] = value
    if set(values) != set(expected) | {"JASYNC_IMAGE"} or any(values[k] != v for k, v in expected.items()) or not re.fullmatch(r"jasync-private-[0-9a-f]{12}:local", values["JASYNC_IMAGE"]):
        raise RuntimeError("private Compose settings differ; inspect before continuing")
    expected_override = f'services:\n  migrate:\n    user: "{os.getuid()}:{os.getgid()}"\n  grant-api:\n    user: "{os.getuid()}:{os.getgid()}"\n  api:\n    user: "{os.getuid()}:{os.getgid()}"\n'
    if (private / "compose.override.yaml").read_text(encoding="utf-8") != expected_override:
        raise RuntimeError("private Compose override differs; inspect before continuing")
    return state


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=HOST)
    parser.add_argument("--deployment-recovery-id", help="explicitly select a recovered initial administrative credential")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--origin", action="append", help="exact observed client origin; repeat to replace the complete list")
    group.add_argument("--clear-origins", action="store_true", help="explicitly deny all browser origins")
    args = parser.parse_args()
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("run as a non-root user on the Linux server")
    if len(args.host) > 253 or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+", args.host):
        raise ValueError("invalid hostname")
    if args.origin is not None:
        origin_config.validate(args.origin)
    with deployment_lock():
        deploy(args)


def deploy(args):
    requested = args.private_dir.absolute()
    private = requested.parent.resolve(strict=True) / requested.name
    # Existing shell variables must not redirect the generated Compose files.
    env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
    verify_local_docker(env)
    command(["sudo", "-v"], env=env)
    fresh = not private.exists() and not private.is_symlink()
    recovery_id = getattr(args, "deployment_recovery_id", None)
    if fresh and recovery_id is not None:
        raise RuntimeError("a new deployment cannot select a recovery credential")
    state = prepare(private, env, args.host)
    verify_project_owner(private, env)
    if not fresh:
        verify_existing_volume(env)
        if recovery_id is not None:
            read_initial_recovery_owner(private, recovery_id)
    backup_dir = backup_directory(private, create=True)
    if args.origin is not None or args.clear_origins:
        origin_config.write(private, args.origin if args.origin is not None else [])
    env["JASYNC_ALLOWED_ORIGIN"] = ",".join(origin_config.read(private))
    compose = ["docker", "compose", "--env-file", str(private / "compose.env"), "-p", PROJECT, "-f", str(ROOT / "compose.yaml"), "-f", str(private / "compose.override.yaml")]
    command(compose + ["build", "migrate"], env=env)
    command(compose + ["up", "-d", "--no-recreate", "--wait", "db"], env=env)
    # Stop only this project's API before backup and migration; never stop DB.
    command(compose + ["stop", "api"], env=env)
    backup_directory(private)
    backup = backup_dir / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ-") + secrets.token_hex(4) + ".dump")
    file_env = dict(env)
    for line in (private / "compose.env").read_text(encoding="utf-8").splitlines():
        key, value = line.split("=", 1)
        if not re.fullmatch(r"JASYNC_[A-Z0-9_]+", key):
            raise RuntimeError("invalid private Compose environment")
        file_env[key] = value
    command([sys.executable, str(ROOT / "scripts/backup.py"), "--project", PROJECT, "--output", str(backup)], env=file_env)
    command([sys.executable, str(ROOT / "scripts/setup-api-role.py"), "--env-file", str(private / "compose.env"), "--override", str(private / "compose.override.yaml"), "--project", PROJECT, "--password-file", str(private / "api-password")], env=env)
    command(compose + ["run", "--rm", "--no-deps", "migrate"], env=env)
    command(compose + ["run", "--rm", "--no-deps", "grant-api"], env=env)
    if read_owner(private) is None:
        command(compose + ["run", "--rm", "--no-deps", "--entrypoint", "/jasync-admin", "--volume", str(private / "admin-output") + ":/output", "migrate", "init", "-out", "/output/owner.jasync-secret.json"], env=env)
    owner = read_owner(private)
    if owner is None:
        raise RuntimeError("owner credential was not created")
    if recovery_id is not None:
        owner = read_initial_recovery_owner(private, recovery_id)
    command(compose + ["up", "-d", "--no-deps", "--no-build", "--wait", "api"], env=env)
    verify_owner(owner, state)
    command(["sudo", "/usr/bin/python3", str(ROOT / "scripts/install-loopback-nginx.py"), "--host", state["host"], "--port", str(state["proxy_port"]), "--api-port", str(state["api_port"])], env=env)
    verify_proxy(state)
    print(f"Jasync API and Nginx are running on loopback ports {state['api_port']} and {state['proxy_port']}.")
    print("This deployment does not verify HTTPS or access from LAN devices; check those separately.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, json.JSONDecodeError, subprocess.CalledProcessError) as error:
        print(f"jasync deploy: {error}; preserve existing data and inspect the error", file=sys.stderr)
        sys.exit(1)
