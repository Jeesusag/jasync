import base64
from contextlib import nullcontext
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


create = load("create_vault_lan_test", "create-vault-lan.py")
invite = load("multi_invite_lan_test", "invite-lan.py")
devices = load("multi_devices_lan_test", "devices-lan.py")
VAULT = "10000000-0000-4000-8000-000000000001"
DEVICE = "20000000-0000-4000-8000-000000000001"
TOKEN = base64.urlsafe_b64encode(bytes([9]) * 32).decode().rstrip("=")
OWNER = {"vault_id": VAULT, "device_id": DEVICE, "token": TOKEN}


class MultiVaultTests(unittest.TestCase):
    def test_additional_credential_validation_rejects_unsafe_labels_and_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            directory = private / "admin-output"
            directory.mkdir(mode=0o700)
            for label in ("../bad", "UPPER", "a/b", "", "-a", "a-", "a" * 33):
                with self.subTest(label=label), self.assertRaises(ValueError):
                    create.deploy.additional_owner_path(private, label)
            path = create.deploy.additional_owner_path(private, "test-2")
            path.write_text(json.dumps(OWNER))
            path.chmod(0o600)
            self.assertEqual(create.deploy.read_additional_owner(private, "test-2"), OWNER)
            path.chmod(0o644)
            with self.assertRaises(RuntimeError):
                create.deploy.read_additional_owner(private, "test-2")
            path.unlink()
            path.symlink_to(private / "missing")
            with self.assertRaises(RuntimeError):
                create.deploy.read_additional_owner(private, "test-2")

    def test_creation_never_overwrites_and_keeps_credential_on_uncertain_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp) / "private"
            private.mkdir()
            (private / "admin-output").mkdir(mode=0o700)
            args = ["create-vault-lan.py", "--private-dir", str(private), "--name", "synthetic"]
            destination = private / "admin-output/vault-synthetic.jasync-secret.json"
            deployment_owner = {**OWNER, "vault_id": "10000000-0000-4000-8000-000000000002"}
            def create_output(*_args, **_kwargs):
                fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as output:
                    json.dump(OWNER, output)
            with mock.patch.object(create.sys, "platform", "linux"), mock.patch.object(create.sys, "argv", args), mock.patch.object(create.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(create.deploy, "verify_local_docker"), mock.patch.object(create.deploy, "prepare", return_value={}), mock.patch.object(create.deploy, "verify_project_owner"), mock.patch.object(create.deploy, "verify_existing_volume"), mock.patch.object(create.deploy, "read_owner", return_value=deployment_owner), mock.patch.object(create.deploy, "verify_owner"), mock.patch.object(create.deploy, "command", side_effect=create_output) as command, mock.patch("sys.stdout", new_callable=io.StringIO) as out:
                create.main()
                self.assertEqual(command.call_count, 1)
                self.assertNotIn(TOKEN, out.getvalue())
                original = destination.read_bytes()
                with self.assertRaisesRegex(RuntimeError, "already exists"):
                    create.main()
                self.assertEqual(destination.read_bytes(), original)
                self.assertEqual(command.call_count, 1)

    def test_additional_vault_is_selected_for_invites_and_device_management(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            (private / "deployment.json").write_text("{}")
            (private / "admin-output").mkdir()
            other = {"vault_id": "10000000-0000-4000-8000-000000000002", "device_id": "20000000-0000-4000-8000-000000000002", "token": TOKEN}
            for module, command_name in ((invite, "invite"), (devices, "devices")):
                argv = ["tool", "--private-dir", str(private), "--vault-name", "synthetic"]
                result = mock.Mock(stdout="[]")
                with self.subTest(command=command_name), mock.patch.object(module.sys, "platform", "linux"), mock.patch.object(module.sys, "argv", argv), mock.patch.object(module.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(module.deploy, "verify_local_docker"), mock.patch.object(module.deploy, "prepare", return_value={}), mock.patch.object(module.deploy, "verify_project_owner"), mock.patch.object(module.deploy, "verify_existing_volume"), mock.patch.object(module.deploy, "read_owner", return_value=OWNER), mock.patch.object(module.deploy, "read_additional_owner", return_value=other), mock.patch.object(module.deploy, "verify_owner"), mock.patch.object(module.deploy, "command", return_value=result) as command, mock.patch("sys.stdout", new_callable=io.StringIO):
                    if module is invite:
                        with mock.patch.object(invite, "check_invitation"):
                            module.main()
                    else:
                        module.main()
                    args = command.call_args.args[0]
                    self.assertIn(command_name, args)
                    self.assertEqual(args[args.index("-vault") + 1], other["vault_id"])
                    if module is invite:
                        self.assertEqual(args[args.index("-issuer") + 1], other["device_id"])

    def test_selected_admin_cannot_be_revoked_as_a_device(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            (private / "deployment.json").write_text("{}")
            other = {"vault_id": "10000000-0000-4000-8000-000000000002", "device_id": "20000000-0000-4000-8000-000000000002", "token": TOKEN}
            argv = ["tool", "--private-dir", str(private), "--vault-name", "synthetic", "--revoke", other["device_id"], "--confirm-device", other["device_id"]]
            with mock.patch.object(devices.sys, "platform", "linux"), mock.patch.object(devices.sys, "argv", argv), mock.patch.object(devices.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(devices.deploy, "verify_local_docker"), mock.patch.object(devices.deploy, "prepare", return_value={}), mock.patch.object(devices.deploy, "verify_project_owner"), mock.patch.object(devices.deploy, "verify_existing_volume"), mock.patch.object(devices.deploy, "read_owner", return_value=OWNER), mock.patch.object(devices.deploy, "read_additional_owner", return_value=other), mock.patch.object(devices.deploy, "verify_owner"), mock.patch.object(devices.deploy, "command") as command:
                with self.assertRaisesRegex(RuntimeError, "identidad administrativa"):
                    devices.main()
                command.assert_not_called()

    def test_interrupted_creation_preserves_the_reserved_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            (private / "admin-output").mkdir(mode=0o700)
            path = private / "admin-output/vault-uncertain.jasync-secret.json"
            def interrupted(*_args, **_kwargs):
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as output:
                    json.dump(OWNER, output)
                raise RuntimeError("synthetic uncertain result")
            argv = ["tool", "--private-dir", str(private), "--name", "uncertain"]
            with mock.patch.object(create.sys, "platform", "linux"), mock.patch.object(create.sys, "argv", argv), mock.patch.object(create.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(create.deploy, "verify_local_docker"), mock.patch.object(create.deploy, "prepare", return_value={}), mock.patch.object(create.deploy, "verify_project_owner"), mock.patch.object(create.deploy, "verify_existing_volume"), mock.patch.object(create.deploy, "read_owner", return_value=OWNER), mock.patch.object(create.deploy, "verify_owner"), mock.patch.object(create.deploy, "command", side_effect=interrupted) as command:
                with self.assertRaisesRegex(RuntimeError, "uncertain"):
                    create.main()
                saved = path.read_bytes()
                with self.assertRaisesRegex(RuntimeError, "already exists"):
                    create.main()
                self.assertEqual(path.read_bytes(), saved)
                self.assertEqual(command.call_count, 1)


if __name__ == "__main__":
    unittest.main()
