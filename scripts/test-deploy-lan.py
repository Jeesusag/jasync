#!/usr/bin/env python3
"""Exercise deploy twice with synthetic Docker data; never modifies host Nginx."""
import importlib.util
import base64
import contextlib
import io
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from unittest import mock
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("deploy_lan_smoke", ROOT / "scripts/deploy-lan.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
invite_spec = importlib.util.spec_from_file_location("invite_lan_smoke", ROOT / "scripts/invite-lan.py")
invite = importlib.util.module_from_spec(invite_spec)
invite_spec.loader.exec_module(invite)
restore_spec = importlib.util.spec_from_file_location("restore_lan_smoke", ROOT / "scripts/restore-lan.py")
restore = importlib.util.module_from_spec(restore_spec)
restore_spec.loader.exec_module(restore)
backup_spec = importlib.util.spec_from_file_location("backup_lan_smoke", ROOT / "scripts/backup-lan.py")
backup = importlib.util.module_from_spec(backup_spec)
backup_spec.loader.exec_module(backup)
status_spec = importlib.util.spec_from_file_location("status_lan_smoke", ROOT / "scripts/status-lan.py")
status = importlib.util.module_from_spec(status_spec)
status_spec.loader.exec_module(status)
devices_spec = importlib.util.spec_from_file_location("devices_lan_smoke", ROOT / "scripts/devices-lan.py")
devices = importlib.util.module_from_spec(devices_spec)
devices_spec.loader.exec_module(devices)
vault_access_spec = importlib.util.spec_from_file_location("vault_access_lan_smoke", ROOT / "scripts/vault-access-lan.py")
vault_access = importlib.util.module_from_spec(vault_access_spec)
vault_access_spec.loader.exec_module(vault_access)
create_vault_spec = importlib.util.spec_from_file_location("create_vault_lan_smoke", ROOT / "scripts/create-vault-lan.py")
create_vault = importlib.util.module_from_spec(create_vault_spec)
create_vault_spec.loader.exec_module(create_vault)
real_command = deploy.command


def command(args, **kwargs):
    if args[0] == "sudo":
        # Installation and reload are verified separately; never touch host Nginx.
        return subprocess.CompletedProcess(args, 0)
    return real_command(args, **kwargs)


def preflight(port, origin):
    request = Request(f"http://127.0.0.1:{port}/readyz", method="OPTIONS", headers={"Origin": origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type"})
    try:
        with build_opener(ProxyHandler({})).open(request, timeout=5) as response:
            return response.status
    except HTTPError as error:
        return error.code


def websocket_upgrade(port, vault, origin):
    nonce = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
    request = f"GET /v1/vaults/{vault}/events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {nonce}\r\nOrigin: {origin}\r\n\r\n"
    with socket.create_connection(("127.0.0.1", port), timeout=5) as connection:
        connection.sendall(request.encode("ascii"))
        return int(connection.recv(4096).split(b" ", 2)[1])


def redeem_scoped_invitation(port, invitation, vault, wrong_vault):
    """Bind a synthetic device, proving a wrong destination does not consume it."""
    code = json.loads(invitation.read_text())["code"]
    device = str(uuid.uuid4())
    token = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")
    body = json.dumps({"code": code, "device_id": device, "token": token}).encode("utf-8")
    def request(target):
        return Request(f"http://127.0.0.1:{port}/v1/vaults/{target}/pair/redeem-retryable", data=body, headers={"Content-Type": "application/json"}, method="POST")
    def open_with_rate_limit(target):
        for attempt in range(2):
            try:
                return build_opener(ProxyHandler({})).open(request(target), timeout=5)
            except HTTPError as error:
                if error.code != 429 or attempt:
                    raise
                delay = error.headers.get("Retry-After", "")
                if not delay.isdigit() or not 1 <= int(delay) <= 60:
                    raise RuntimeError("invalid pairing retry interval") from None
                error.close()
                time.sleep(int(delay))
        raise RuntimeError("pairing retry exhausted")
    try:
        open_with_rate_limit(wrong_vault).close()
    except HTTPError as error:
        if error.code != 401:
            raise
        error.close()
    else:
        raise RuntimeError("invitation accepted the wrong vault")
    for _ in range(2):
        with open_with_rate_limit(vault) as response:
            if response.status != 200 or json.load(response) != {"vault_id": vault, "device_id": device}:
                raise RuntimeError("scoped pairing or its retry failed")
    return {"vault_id": vault, "device_id": device, "token": token}


def main():
    project = "jasync-lan-test-" + secrets.token_hex(5)
    env = {k: v for k, v in os.environ.items() if not k.startswith("JASYNC_")}
    with tempfile.TemporaryDirectory(prefix="jasync-deploy-test-") as tmp:
        private = Path(tmp).resolve() / "private"
        compose = ["docker", "compose", "--env-file", str(private / "compose.env"), "-p", project, "-f", str(ROOT / "compose.yaml"), "-f", str(private / "compose.override.yaml")]
        try:
            argv = ["deploy-lan.py", "--private-dir", str(private)]
            with mock.patch.object(deploy, "PROJECT", project), mock.patch.object(deploy, "command", side_effect=command), mock.patch.object(deploy, "verify_proxy"), mock.patch.object(deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(deploy.sys, "platform", "linux"), mock.patch.object(deploy.sys, "argv", argv):
                deploy.main()
                credential = private / "admin-output/owner.jasync-secret.json"
                original = credential.read_bytes()
                owner_bytes = original
                owner = json.loads(original)
                port = json.loads((private / "deployment.json").read_text())["api_port"]
                fixture = {"mode": "seed", "vault": owner["vault_id"], "device": owner["device_id"], "token": owner["token"], "url": f"http://127.0.0.1:{port}"}
                crypto_test = ROOT / "plugin/tests/lan-restore-crypto.mjs"
                synthetic_code = json.loads(command(["node", str(crypto_test)], input=json.dumps(fixture), capture_output=True, text=True).stdout)["code"]
                if preflight(port, "app://obsidian.md") != 403:
                    raise RuntimeError("unconfigured origin was accepted")
                command(compose + ["exec", "-T", "db", "psql", "-U", "jasync", "-d", "jasync", "-v", "ON_ERROR_STOP=1", "-c", "INSERT INTO vaults(id) VALUES ('10000000-0000-4000-8000-000000000099')"], env=env, stdout=subprocess.DEVNULL)
                before = command(compose + ["ps", "-q", "db"], env=env, capture_output=True, text=True).stdout.strip()
                api_before_bad_backup = command(compose + ["ps", "-q", "api"], env=env, capture_output=True, text=True).stdout.strip()
                (private / "backups").chmod(0o755)
                try:
                    try:
                        deploy.main()
                    except RuntimeError as error:
                        if "permissions" not in str(error):
                            raise
                    else:
                        raise RuntimeError("deployment accepted an unsafe backup directory")
                    if command(compose + ["ps", "-q", "api"], env=env, capture_output=True, text=True).stdout.strip() != api_before_bad_backup:
                        raise RuntimeError("unsafe backup directory stopped the API")
                finally:
                    (private / "backups").chmod(0o700)
                argv.extend(["--origin", "app://obsidian.md", "--origin", "http://localhost"])
                deploy.main()
                if preflight(port, "app://obsidian.md") != 204 or preflight(port, "https://unexpected.example") != 403:
                    raise RuntimeError("HTTP origin policy differs")
                if websocket_upgrade(port, owner["vault_id"], "app://obsidian.md") != 101 or websocket_upgrade(port, owner["vault_id"], "https://unexpected.example") != 403:
                    raise RuntimeError("WebSocket origin policy differs")
                if credential.read_bytes() != original:
                    raise RuntimeError("existing owner credential was replaced")
                after = command(compose + ["ps", "-q", "db"], env=env, capture_output=True, text=True).stdout.strip()
                if not before or before != after:
                    raise RuntimeError("database container was recreated")
                count = command(compose + ["exec", "-T", "db", "psql", "-U", "jasync", "-d", "jasync", "-Atc", "SELECT count(*) FROM vaults WHERE id='10000000-0000-4000-8000-000000000099'"], env=env, capture_output=True, text=True).stdout.strip()
                if count != "1" or len(list((private / "backups").glob("*.dump"))) != 2:
                    raise RuntimeError("data or backups were not retained")
            status_argv = ["status-lan.py", "--private-dir", str(private)]
            with mock.patch.object(status.deploy, "PROJECT", project), mock.patch.object(status.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(status.deploy, "verify_proxy"), mock.patch.object(status.sys, "platform", "linux"), mock.patch.object(status.sys, "argv", status_argv):
                status.main()
            # Restart only this random synthetic project; the persistent volume
            # must retain the owner credential, encrypted revision and marker.
            command(compose + ["stop", "api", "db"], env=env)
            command(compose + ["up", "-d", "--no-deps", "--no-recreate", "--wait", "db"], env=env)
            command(compose + ["up", "-d", "--no-deps", "--no-recreate", "--wait", "api"], env=env)
            restarted = command(compose + ["ps", "-q", "db"], env=env, capture_output=True, text=True).stdout.strip()
            if restarted != before or credential.read_bytes() != original:
                raise RuntimeError("restart changed the database container or owner credential")
            deploy.verify_owner(owner, json.loads((private / "deployment.json").read_text()))
            count = command(compose + ["exec", "-T", "db", "psql", "-U", "jasync", "-d", "jasync", "-Atc", "SELECT count(*) FROM vaults WHERE id='10000000-0000-4000-8000-000000000099'"], env=env, capture_output=True, text=True).stdout.strip()
            if count != "1":
                raise RuntimeError("restart lost synthetic database content")
            existing_backups = set((private / "backups").glob("*.dump"))
            backup_argv = ["backup-lan.py", "--private-dir", str(private)]
            api_before = command(compose + ["ps", "-q", "api"], env=env, capture_output=True, text=True).stdout.strip()
            with mock.patch.object(backup.deploy, "PROJECT", project), mock.patch.object(backup.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(backup.sys, "platform", "linux"), mock.patch.object(backup.sys, "argv", backup_argv):
                backup.main()
                (private / "backups").chmod(0o755)
                try:
                    try:
                        backup.main()
                    except RuntimeError as error:
                        if "permissions" not in str(error):
                            raise
                    else:
                        raise RuntimeError("unsafe backup directory was accepted")
                finally:
                    (private / "backups").chmod(0o700)
            api_after = command(compose + ["ps", "-q", "api"], env=env, capture_output=True, text=True).stdout.strip()
            if not api_before or api_before != api_after:
                raise RuntimeError("manual backup changed the API container")
            new_backups = set((private / "backups").glob("*.dump")) - existing_backups
            if len(new_backups) != 1:
                raise RuntimeError("manual backup was not created")
            archive = new_backups.pop()
            if archive.stat().st_mode & 0o077:
                raise RuntimeError("manual backup is not private")
            restore_argv = ["restore-lan.py", "--private-dir", str(private), "--backup", str(archive), "--target-database", "jasync_restore_test"]
            with mock.patch.object(restore.deploy, "PROJECT", project), mock.patch.object(restore.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(restore.sys, "platform", "linux"), mock.patch.object(restore.sys, "argv", restore_argv):
                restore.main()
                try:
                    restore.main()
                except subprocess.CalledProcessError:
                    pass
                else:
                    raise RuntimeError("restore replaced an existing database")
            for database in ("jasync", "jasync_restore_test"):
                count = command(compose + ["exec", "-T", "db", "psql", "-U", "jasync", "-d", database, "-Atc", "SELECT count(*) FROM vaults WHERE id='10000000-0000-4000-8000-000000000099'"], env=env, capture_output=True, text=True).stdout.strip()
                if count != "1":
                    raise RuntimeError("active or restored database differs")
            sql = "SELECT json_build_object('salt',encode(e.salt,'base64'),'nonce',encode(e.nonce,'base64'),'ciphertext',encode(e.ciphertext,'base64'),'revision_nonce',encode(r.nonce,'base64'),'revision_ciphertext',encode(r.ciphertext,'base64')) FROM vault_recovery_envelopes e JOIN revisions r ON r.vault_id=e.vault_id WHERE r.operation_id='32000000-0000-4000-8000-000000000001'"
            saved = json.loads(command(compose + ["exec", "-T", "db", "psql", "-U", "jasync", "-d", "jasync_restore_test", "-Atc", sql], env=env, capture_output=True, text=True).stdout)
            b64url = lambda value: value.replace("+", "-").replace("/", "_").rstrip("=")
            verification = {"mode": "verify", "vault": owner["vault_id"], "device": owner["device_id"], "code": synthetic_code, "nonce": saved["revision_nonce"], "ciphertext": saved["revision_ciphertext"], "envelope": {"version": 1, "vaultId": owner["vault_id"], "kdf": "argon2id-v19-m65536-t3-p1", "salt": b64url(saved["salt"]), "nonce": b64url(saved["nonce"]), "ciphertext": b64url(saved["ciphertext"])}}
            command(["node", str(crypto_test)], input=json.dumps(verification), capture_output=True, text=True)
            invite_argv = ["invite-lan.py", "--private-dir", str(private)]
            with mock.patch.object(invite.deploy, "PROJECT", project), mock.patch.object(invite.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(invite.sys, "platform", "linux"), mock.patch.object(invite.sys, "argv", invite_argv):
                invite.main()
                files = list((private / "admin-output" / "invitations").glob("invite-*/invitation.jasync-secret.json"))
                if len(files) != 1:
                    raise RuntimeError("invitation was not preserved")
                original = files[0].read_bytes()
                try:
                    invite.main()
                except RuntimeError as error:
                    if "previous invitation files" not in str(error):
                        raise
                else:
                    raise RuntimeError("a previous invitation was silently replaced")
                if len(list((private / "admin-output" / "invitations").glob("invite-*/invitation.jasync-secret.json"))) != 1:
                    raise RuntimeError("previous invitation was altered")
                with mock.patch.object(invite.sys, "argv", invite_argv + ["--new"]):
                    invite.main()
                files = list((private / "admin-output" / "invitations").glob("invite-*/invitation.jasync-secret.json"))
                if len(files) != 2 or files[0] == files[1] or not any(path.read_bytes() == original for path in files):
                    raise RuntimeError("explicit new invitation did not preserve the previous file")
                for path in files:
                    code = json.loads(path.read_text())["code"]
                    target = str(uuid.uuid4())
                    target_token = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")
                    body = json.dumps({"code": code, "device_id": target, "token": target_token}).encode("utf-8")
                    for _ in range(2):
                        request = Request(f"http://127.0.0.1:{port}/v1/pair/redeem-retryable", data=body, headers={"Content-Type": "application/json"}, method="POST")
                        with build_opener(ProxyHandler({})).open(request, timeout=5) as response:
                            if response.status != 200:
                                raise RuntimeError("synthetic invitation could not be retried")
            device_args = ["devices-lan.py", "--private-dir", str(private)]
            with mock.patch.object(devices.deploy, "PROJECT", project), mock.patch.object(devices.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(devices.sys, "platform", "linux"):
                output = io.StringIO()
                with mock.patch.object(devices.sys, "argv", device_args), contextlib.redirect_stdout(output):
                    devices.main()
                if not any(item["device_id"] == target and item["revoked_at"] is None for item in json.loads(output.getvalue())):
                    raise RuntimeError("synthetic device was not listed")
                access = Request(f"http://127.0.0.1:{port}/v1/vaults/{owner['vault_id']}/capabilities", headers={"Authorization": f"Bearer {target_token}"})
                with build_opener(ProxyHandler({})).open(access, timeout=5) as response:
                    if response.status != 200:
                        raise RuntimeError("synthetic device was not authorized")
                with mock.patch.object(devices.sys, "argv", device_args + ["--revoke", target, "--confirm-device", target]), contextlib.redirect_stdout(io.StringIO()):
                    devices.main()
                output = io.StringIO()
                with mock.patch.object(devices.sys, "argv", device_args), contextlib.redirect_stdout(output):
                    devices.main()
                if not any(item["device_id"] == target and item["revoked_at"] is not None for item in json.loads(output.getvalue())):
                    raise RuntimeError("synthetic device revocation was not persisted")
                try:
                    build_opener(ProxyHandler({})).open(access, timeout=5).close()
                except HTTPError as error:
                    if error.code != 401:
                        raise
                else:
                    raise RuntimeError("revoked synthetic device retained access")
            # Exercise the initial vault's administrative recovery using only
            # this isolated project. Preserve the original credential and retry
            # the same disable and recovery identifiers to prove idempotence.
            disable_id, recovery_id = str(uuid.uuid4()), str(uuid.uuid4())
            access_base = ["vault-access-lan.py", "--private-dir", str(private), "--initial", "--vault", owner["vault_id"], "--confirm-vault", owner["vault_id"]]
            with mock.patch.object(vault_access.deploy, "PROJECT", project), mock.patch.object(vault_access.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(vault_access.sys, "platform", "linux"):
                with mock.patch.object(vault_access.sys, "argv", access_base + ["disable", "--operation", disable_id]), contextlib.redirect_stdout(io.StringIO()):
                    vault_access.main(); vault_access.main()
                try:
                    deploy.verify_owner(owner, json.loads((private / "deployment.json").read_text()))
                except HTTPError as error:
                    if error.code != 401:
                        raise
                else:
                    raise RuntimeError("disabled initial credential remained authorized")
                with mock.patch.object(vault_access.sys, "argv", access_base + ["recover", "--recovery-id", recovery_id]), contextlib.redirect_stdout(io.StringIO()):
                    vault_access.main()
                recovered_path = vault_access.deploy.initial_recovery_path(private, recovery_id)
                recovered_bytes = recovered_path.read_bytes()
                with mock.patch.object(vault_access.sys, "argv", access_base + ["recover", "--recovery-id", recovery_id, "--resume"]), contextlib.redirect_stdout(io.StringIO()):
                    vault_access.main()
                if recovered_path.read_bytes() != recovered_bytes or credential.read_bytes() != owner_bytes:
                    raise RuntimeError("recovery replaced an administrative credential")
            recovered = json.loads(recovered_bytes)
            if recovered["vault_id"] != owner["vault_id"] or recovered["device_id"] == owner["device_id"]:
                raise RuntimeError("initial recovery selected an incorrect identity")
            recovery_flag = ["--deployment-recovery-id", recovery_id]
            with mock.patch.object(devices.deploy, "PROJECT", project), mock.patch.object(devices.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(devices.sys, "platform", "linux"), mock.patch.object(devices.sys, "argv", device_args + recovery_flag), contextlib.redirect_stdout(io.StringIO()) as output:
                devices.main()
                if not any(item["device_id"] == recovered["device_id"] and item["revoked_at"] is None for item in json.loads(output.getvalue())):
                    raise RuntimeError("recovered initial device was not listed")
            invitation_dir = private / "admin-output" / "invitations"
            initial_before = set(invitation_dir.glob("invite-*/invitation.jasync-secret.json"))
            with mock.patch.object(invite.deploy, "PROJECT", project), mock.patch.object(invite.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(invite.sys, "platform", "linux"), mock.patch.object(invite.sys, "argv", invite_argv + recovery_flag + ["--new"]), contextlib.redirect_stdout(io.StringIO()):
                invite.main()
            initial_new = set(invitation_dir.glob("invite-*/invitation.jasync-secret.json")) - initial_before
            if len(initial_new) != 1:
                raise RuntimeError("recovered initial invitation was not uniquely preserved")
            initial_invitation = initial_new.pop()
            with mock.patch.object(status.deploy, "PROJECT", project), mock.patch.object(status.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(status.deploy, "verify_proxy"), mock.patch.object(status.sys, "platform", "linux"), mock.patch.object(status.sys, "argv", status_argv + recovery_flag), contextlib.redirect_stdout(io.StringIO()):
                status.main()
            with mock.patch.object(deploy, "PROJECT", project), mock.patch.object(deploy, "command", side_effect=command), mock.patch.object(deploy, "verify_proxy"), mock.patch.object(deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(deploy.sys, "platform", "linux"), mock.patch.object(deploy.sys, "argv", ["deploy-lan.py", "--private-dir", str(private), *recovery_flag]), contextlib.redirect_stdout(io.StringIO()):
                deploy.main()
            if credential.read_bytes() != owner_bytes or recovered_path.read_bytes() != recovered_bytes:
                raise RuntimeError("deployment changed a preserved credential")
            deploy.verify_owner(recovered, json.loads((private / "deployment.json").read_text()))
            live_verification = {"mode": "live-verify", "vault": owner["vault_id"], "device": recovered["device_id"], "writer": owner["device_id"], "token": recovered["token"], "code": synthetic_code, "url": f"http://127.0.0.1:{port}"}
            command(["node", str(crypto_test)], input=json.dumps(live_verification), capture_output=True, text=True)
            count = command(compose + ["exec", "-T", "db", "psql", "-U", "jasync", "-d", "jasync", "-Atc", "SELECT count(*) FROM vaults WHERE id='10000000-0000-4000-8000-000000000099'"], env=env, capture_output=True, text=True).stdout.strip()
            if count != "1":
                raise RuntimeError("initial vault recovery changed another synthetic vault")
            # Create and recover a second encrypted vault while the initial
            # owner's selected credential is itself a recovered credential.
            vault_label = "synthetic-second"
            create_argv = ["create-vault-lan.py", "--private-dir", str(private), "--name", vault_label, *recovery_flag]
            with mock.patch.object(create_vault.deploy, "PROJECT", project), mock.patch.object(create_vault.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(create_vault.sys, "platform", "linux"), mock.patch.object(create_vault.sys, "argv", create_argv), contextlib.redirect_stdout(io.StringIO()):
                create_vault.main()
            second_path = create_vault.deploy.additional_owner_path(private, vault_label)
            second_bytes = second_path.read_bytes(); second = json.loads(second_bytes)
            if second["vault_id"] == owner["vault_id"]:
                raise RuntimeError("additional vault reused the initial vault identity")
            second_file, second_operation = str(uuid.uuid4()), str(uuid.uuid4())
            second_fixture = {"mode": "seed", "vault": second["vault_id"], "device": second["device_id"], "token": second["token"], "url": f"http://127.0.0.1:{port}", "fileId": second_file, "operationId": second_operation}
            second_code = json.loads(command(["node", str(crypto_test)], input=json.dumps(second_fixture), capture_output=True, text=True).stdout)["code"]
            second_disable, second_recovery = str(uuid.uuid4()), str(uuid.uuid4())
            second_base = ["vault-access-lan.py", "--private-dir", str(private), "--vault-name", vault_label, "--vault", second["vault_id"], "--confirm-vault", second["vault_id"], *recovery_flag]
            with mock.patch.object(vault_access.deploy, "PROJECT", project), mock.patch.object(vault_access.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(vault_access.sys, "platform", "linux"):
                with mock.patch.object(vault_access.sys, "argv", second_base + ["disable", "--operation", second_disable]), contextlib.redirect_stdout(io.StringIO()):
                    vault_access.main(); vault_access.main()
                deployment_state = json.loads((private / "deployment.json").read_text())
                deploy.verify_owner(recovered, deployment_state)
                for invalid in (second, {**recovered, "vault_id": second["vault_id"]}):
                    try:
                        deploy.verify_owner(invalid, deployment_state)
                    except HTTPError as error:
                        if error.code != 401:
                            raise
                    else:
                        raise RuntimeError("revoked or cross-vault credential was accepted")
                with mock.patch.object(vault_access.sys, "argv", second_base + ["recover", "--recovery-id", second_recovery]), contextlib.redirect_stdout(io.StringIO()):
                    vault_access.main()
                second_recovered_path = vault_access.deploy.additional_recovery_path(private, vault_label, second_recovery)
                second_recovered_bytes = second_recovered_path.read_bytes()
                with mock.patch.object(vault_access.sys, "argv", second_base + ["recover", "--recovery-id", second_recovery, "--resume"]), contextlib.redirect_stdout(io.StringIO()):
                    vault_access.main()
            if second_path.read_bytes() != second_bytes or second_recovered_path.read_bytes() != second_recovered_bytes:
                raise RuntimeError("additional vault recovery changed a preserved credential")
            second_recovered = json.loads(second_recovered_bytes)
            second_flag = ["--vault-name", vault_label, "--recovery-id", second_recovery, *recovery_flag]
            with mock.patch.object(devices.deploy, "PROJECT", project), mock.patch.object(devices.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(devices.sys, "platform", "linux"), mock.patch.object(devices.sys, "argv", device_args + second_flag), contextlib.redirect_stdout(io.StringIO()) as output:
                devices.main()
                if not any(item["device_id"] == second_recovered["device_id"] and item["revoked_at"] is None for item in json.loads(output.getvalue())):
                    raise RuntimeError("recovered additional device was not listed")
            second_before = set(invitation_dir.glob(f"invite-vault-{vault_label}-*/invitation.jasync-secret.json"))
            with mock.patch.object(invite.deploy, "PROJECT", project), mock.patch.object(invite.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(invite.sys, "platform", "linux"), mock.patch.object(invite.sys, "argv", invite_argv + second_flag), contextlib.redirect_stdout(io.StringIO()):
                invite.main()
            second_new = set(invitation_dir.glob(f"invite-vault-{vault_label}-*/invitation.jasync-secret.json")) - second_before
            if len(second_new) != 1:
                raise RuntimeError("recovered additional invitation was not uniquely preserved")
            paired_initial = redeem_scoped_invitation(port, initial_invitation, owner["vault_id"], second["vault_id"])
            paired_second = redeem_scoped_invitation(port, second_new.pop(), second["vault_id"], owner["vault_id"])
            for device, incorrect in ((paired_initial, second["vault_id"]), (paired_second, owner["vault_id"])):
                try:
                    deploy.verify_owner({**device, "vault_id": incorrect}, deployment_state)
                except HTTPError as error:
                    if error.code != 401:
                        raise
                else:
                    raise RuntimeError("new device credential crossed vaults")
            second_live = {"mode": "live-verify", "vault": second["vault_id"], "device": second_recovered["device_id"], "writer": second["device_id"], "token": second_recovered["token"], "code": second_code, "wrongCode": synthetic_code, "url": f"http://127.0.0.1:{port}", "fileId": second_file, "operationId": second_operation}
            command(["node", str(crypto_test)], input=json.dumps(second_live), capture_output=True, text=True)
            live_verification["wrongCode"] = second_code
            command(["node", str(crypto_test)], input=json.dumps(live_verification), capture_output=True, text=True)
            for previous, device in ((live_verification, paired_initial), (second_live, paired_second)):
                client = {**previous, "device": device["device_id"], "token": device["token"]}
                command(["node", str(crypto_test)], input=json.dumps(client), capture_output=True, text=True)
            print("Synthetic deployment and update preserved the database and backups; host Nginx was not modified.")
        finally:
            if (private / "compose.env").is_file():
                subprocess.run(compose + ["down", "--volumes", "--remove-orphans"], env=env, check=True)


if __name__ == "__main__":
    main()
