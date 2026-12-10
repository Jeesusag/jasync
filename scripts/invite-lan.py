#!/usr/bin/env python3
"""Create a private, short-lived invitation for the isolated LAN deployment."""
import argparse
import base64
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("jasync_deploy_invite", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def check_invitation(path: Path) -> None:
    info = path.lstat()
    if path.is_symlink() or not path.is_file() or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 1024:
        raise RuntimeError("invitation file permissions or size require review")
    value = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=deploy.origin_config.strict_object)
    if not isinstance(value, dict) or set(value) != {"code"} or not isinstance(value["code"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value["code"]):
        raise RuntimeError("invitation file is incomplete; preserve it for inspection")
    try:
        decoded = base64.urlsafe_b64decode(value["code"] + "=")
    except ValueError:
        raise RuntimeError("invitation code is invalid; preserve it for inspection") from None
    if len(decoded) != 32 or base64.urlsafe_b64encode(decoded).decode("ascii").rstrip("=") != value["code"]:
        raise RuntimeError("invitation code is invalid; preserve it for inspection")


def invitation_directory(admin_output: Path):
    """Separate writable invitation output from administrative credentials."""
    directory = admin_output / "invitations"
    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        pass
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("invitation directory ownership or permissions require review")
    return directory, info


def sync_directory(path: Path, expected) -> None:
    """Confirm a directory entry without accepting a changed or linked path."""
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        if not os.path.samestat(expected, opened) or not stat.S_ISDIR(opened.st_mode) or opened.st_uid != os.getuid() or opened.st_mode & 0o077:
            raise RuntimeError("invitation directory changed; preserve and inspect the result")
        os.fsync(fd)
        current = path.lstat()
        if not os.path.samestat(opened, current) or not stat.S_ISDIR(current.st_mode) or current.st_uid != os.getuid() or current.st_mode & 0o077:
            raise RuntimeError("invitation directory changed; preserve and inspect the result")
    finally:
        os.close(fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-dir", type=Path, default=Path.home() / ".jasync-lan")
    parser.add_argument("--host", default=deploy.HOST)
    parser.add_argument("--new", action="store_true", help="create another invitation after reviewing previous attempts")
    parser.add_argument("--vault-name", help="operator label of an additional vault")
    parser.add_argument("--recovery-id", help="select a recovered administrative credential")
    parser.add_argument("--deployment-recovery-id", help="select a recovered initial administrative credential")
    args = parser.parse_args()
    if args.recovery_id is not None and args.vault_name is None:
        raise ValueError("recovery ID requires an additional vault label")
    if sys.platform != "linux" or os.getuid() == 0:
        raise ValueError("run as the non-root deployment owner on Linux")
    requested = args.private_dir.absolute()
    private = requested.parent.resolve(strict=True) / requested.name
    if not (private / "deployment.json").is_file():
        raise RuntimeError("deployment is not initialized; no invitation was created")
    os.environ.pop("JASYNC_DEPLOY_LOCK_FD", None)
    with deploy.deployment_lock():
        env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
        deploy.verify_local_docker(env)
        state = deploy.prepare(private, env, args.host, allow_create=False)
        deploy.verify_project_owner(private, env)
        deploy.verify_existing_volume(env)
        deployment_owner = deploy.read_owner(private)
        if deployment_owner is None:
            raise RuntimeError("owner credential is missing; no invitation was created")
        active_owner = deploy.read_initial_recovery_owner(private, args.deployment_recovery_id) if args.deployment_recovery_id is not None else deployment_owner
        deploy.verify_owner(active_owner, state)
        owner = deploy.read_additional_owner(private, args.vault_name) if args.vault_name is not None else active_owner
        if args.vault_name is not None:
            if owner["vault_id"] == deployment_owner["vault_id"]:
                raise RuntimeError("additional vault credential points to the deployment owner's vault")
            if args.recovery_id is not None:
                owner = deploy.read_additional_recovery_owner(private, args.vault_name, args.recovery_id)
            deploy.verify_owner(owner, state)
        deploy.verify_owner_identity(owner, state)
        admin_output = private / "admin-output"
        admin_info = admin_output.lstat()
        output, output_info = invitation_directory(admin_output)
        sync_directory(admin_output, admin_info)
        pattern = f"invite-vault-{args.vault_name}-*.jasync-secret.json" if args.vault_name is not None else "invite-*.jasync-secret.json"
        prefix = f"invite-vault-{args.vault_name}-" if args.vault_name is not None else "invite-"
        if not args.new and (any(admin_output.glob(pattern)) or any(output.glob(prefix + "*"))):
            raise RuntimeError("previous invitation files or attempts exist; inspect pending attempts before explicitly requesting another")
        if args.vault_name is None:
            credential_path = admin_output / ("deployment-recovery-" + args.deployment_recovery_id + ".jasync-secret.json" if args.deployment_recovery_id is not None else "owner.jasync-secret.json")
        else:
            credential_path = admin_output / ("recovery-" + args.vault_name + "-" + args.recovery_id + ".jasync-secret.json" if args.recovery_id is not None else "vault-" + args.vault_name + ".jasync-secret.json")
        if ":" in str(credential_path) or "\n" in str(credential_path) or "\r" in str(credential_path):
            raise RuntimeError("credential path cannot be mounted safely")
        attempt = output / (prefix + secrets.token_hex(12))
        attempt.mkdir(mode=0o700)
        attempt_info = attempt.lstat()
        if not stat.S_ISDIR(attempt_info.st_mode) or attempt_info.st_uid != os.getuid() or attempt_info.st_mode & 0o077:
            raise RuntimeError("invitation attempt directory requires review")
        sync_directory(output, output_info)
        compose = ["docker", "compose", "--env-file", str(private / "compose.env"), "-p", deploy.PROJECT, "-f", str(ROOT / "compose.yaml"), "-f", str(private / "compose.override.yaml")]
        deploy.command(compose + ["run", "--rm", "--no-deps", "--entrypoint", "/jasync-admin", "--volume", str(attempt) + ":/output", "--volume", str(credential_path) + ":/credential.json:ro", "migrate", "invite", "-out", "/output/invitation.jasync-secret.json", "-vault", owner["vault_id"], "-issuer", owner["device_id"], "-credential", "/credential.json"], env=env)
        current = output.lstat()
        if not os.path.samestat(output_info, current) or not stat.S_ISDIR(current.st_mode) or current.st_uid != os.getuid() or current.st_mode & 0o077:
            raise RuntimeError("invitation directory changed; preserve and inspect the result")
        current_attempt = attempt.lstat()
        if not os.path.samestat(attempt_info, current_attempt) or not stat.S_ISDIR(current_attempt.st_mode) or current_attempt.st_uid != os.getuid() or current_attempt.st_mode & 0o077:
            raise RuntimeError("invitation attempt directory changed; preserve and inspect the result")
        path = attempt / "invitation.jasync-secret.json"
        check_invitation(path)
        sync_directory(attempt, attempt_info)
        print(f"Invitation saved privately: {path}")
        print(f"Expected vault identifier: {owner['vault_id']}")
        print("The code expires in 10 minutes. Do not share it in chat or delete pending pairing records.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, json.JSONDecodeError, subprocess.CalledProcessError) as error:
        print(f"jasync invitation: {error}; preserve any existing records", file=sys.stderr)
        sys.exit(1)
