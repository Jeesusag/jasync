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
access = load("vault_access_lan_test", "vault-access-lan.py")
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
            (private / "admin-output").mkdir(mode=0o700)
            other = {"vault_id": "10000000-0000-4000-8000-000000000002", "device_id": "20000000-0000-4000-8000-000000000002", "token": TOKEN}
            for module, command_name in ((invite, "invite"), (devices, "devices")):
                argv = ["tool", "--private-dir", str(private), "--vault-name", "synthetic"]
                result = mock.Mock(stdout="[]")
                with self.subTest(command=command_name), mock.patch.object(module.sys, "platform", "linux"), mock.patch.object(module.sys, "argv", argv), mock.patch.object(module.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(module.deploy, "verify_local_docker"), mock.patch.object(module.deploy, "prepare", return_value={}), mock.patch.object(module.deploy, "verify_project_owner"), mock.patch.object(module.deploy, "verify_existing_volume"), mock.patch.object(module.deploy, "read_owner", return_value=OWNER), mock.patch.object(module.deploy, "read_additional_owner", return_value=other), mock.patch.object(module.deploy, "verify_owner"), mock.patch.object(module.deploy, "verify_owner_identity") as identity, mock.patch.object(module.deploy, "command", return_value=result) as command, mock.patch("sys.stdout", new_callable=io.StringIO):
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
                        self.assertEqual(args[args.index("-credential") + 1], "/credential.json")
                        self.assertIn(f"{private.resolve() / 'admin-output' / 'vault-synthetic.jasync-secret.json'}:/credential.json:ro",args)
                        mounted=Path(args[args.index("--volume")+1].removesuffix(":/output"))
                        self.assertEqual(mounted.parent,private.resolve() / 'admin-output' / 'invitations')
                        self.assertTrue(mounted.name.startswith("invite-vault-synthetic-"))
                        self.assertNotIn(f"{private.resolve() / 'admin-output'}:/output",args)
                        with mock.patch.object(invite.sys,"argv",argv+["--new"]), mock.patch.object(invite,"check_invitation"):
                            module.main()
                        second_args=command.call_args.args[0];second_mount=Path(second_args[second_args.index("--volume")+1].removesuffix(":/output"))
                        self.assertNotEqual(mounted,second_mount);self.assertNotIn(f"{mounted}:/output",second_args)
                        command.reset_mock();identity.side_effect=RuntimeError("identity mismatch")
                        with self.assertRaisesRegex(RuntimeError,"identity mismatch"):
                            module.main()
                        command.assert_not_called()

    def test_invitation_output_rejects_symlink_or_unsafe_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            admin=Path(tmp)/"admin-output";admin.mkdir(mode=0o700)
            directory,original=invite.invitation_directory(admin)
            self.assertEqual(directory.stat().st_mode & 0o777,0o700)
            self.assertTrue(os.path.samestat(original,directory.lstat()))
            directory.chmod(0o755)
            with self.assertRaisesRegex(RuntimeError,"permissions"):
                invite.invitation_directory(admin)
            directory.chmod(0o700);directory.rename(admin/"preserved");directory.mkdir(mode=0o700)
            with self.assertRaisesRegex(RuntimeError,"directory changed"):
                invite.sync_directory(directory,original)
            directory.rmdir();directory.symlink_to(Path(tmp),target_is_directory=True)
            with self.assertRaisesRegex(RuntimeError,"permissions"):
                invite.invitation_directory(admin)

    def test_legacy_pending_invitation_blocks_new_issuance(self):
        with tempfile.TemporaryDirectory() as tmp:
            private=Path(tmp);(private/"deployment.json").write_text("{}");admin=private/"admin-output";admin.mkdir(mode=0o700)
            old=admin/"invite-synthetic.jasync-secret.json";old.write_text("pending");old.chmod(0o600)
            argv=["tool","--private-dir",str(private)]
            with mock.patch.object(invite.sys,"platform","linux"), mock.patch.object(invite.sys,"argv",argv), mock.patch.object(invite.deploy,"deployment_lock",return_value=nullcontext()), mock.patch.object(invite.deploy,"verify_local_docker"), mock.patch.object(invite.deploy,"prepare",return_value={}), mock.patch.object(invite.deploy,"verify_project_owner"), mock.patch.object(invite.deploy,"verify_existing_volume"), mock.patch.object(invite.deploy,"read_owner",return_value=OWNER), mock.patch.object(invite.deploy,"verify_owner"), mock.patch.object(invite.deploy,"verify_owner_identity"), mock.patch.object(invite.deploy,"command") as command:
                with self.assertRaisesRegex(RuntimeError,"previous invitation files"):
                    invite.main()
                command.assert_not_called();self.assertEqual(old.read_text(),"pending")
                old.unlink();flat=admin/"invitations"/"invite-legacy.jasync-secret.json";flat.write_text("pending")
                with self.assertRaisesRegex(RuntimeError,"previous invitation files"):invite.main()
                command.assert_not_called();self.assertEqual(flat.read_text(),"pending");flat.unlink()
                (admin/"invitations"/"invite-interrupted").mkdir(mode=0o700)
                with self.assertRaisesRegex(RuntimeError,"previous invitation files"):
                    invite.main()
                command.assert_not_called()

    def test_uncertain_invitation_is_preserved_in_separate_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            private=Path(tmp);(private/"deployment.json").write_text("{}");(private/"admin-output").mkdir(mode=0o700)
            argv=["tool","--private-dir",str(private)];output=private/"admin-output"/"invitations"
            def interrupted(args,**_kwargs):
                attempt=Path(args[args.index("--volume")+1].removesuffix(":/output"))
                (attempt/"invitation.jasync-secret.json").write_text("synthetic pending")
                raise RuntimeError("uncertain result")
            with mock.patch.object(invite.sys,"platform","linux"), mock.patch.object(invite.sys,"argv",argv), mock.patch.object(invite.deploy,"deployment_lock",return_value=nullcontext()), mock.patch.object(invite.deploy,"verify_local_docker"), mock.patch.object(invite.deploy,"prepare",return_value={}), mock.patch.object(invite.deploy,"verify_project_owner"), mock.patch.object(invite.deploy,"verify_existing_volume"), mock.patch.object(invite.deploy,"read_owner",return_value=OWNER), mock.patch.object(invite.deploy,"verify_owner"), mock.patch.object(invite.deploy,"verify_owner_identity"), mock.patch.object(invite.deploy,"command",side_effect=interrupted) as command:
                with self.assertRaisesRegex(RuntimeError,"uncertain result"):invite.main()
                with self.assertRaisesRegex(RuntimeError,"previous invitation files"):invite.main()
                self.assertEqual(command.call_count,1);pending=list(output.glob("invite-*/invitation.jasync-secret.json"));self.assertEqual(len(pending),1);self.assertEqual(pending[0].read_text(),"synthetic pending")
                def replace_directory(*_args,**_kwargs):
                    output.rename(output.with_name("invitations-preserved"));output.mkdir(mode=0o700)
                command.side_effect=replace_directory
                with mock.patch.object(invite.sys,"argv",argv+["--new"]):
                    with self.assertRaisesRegex(RuntimeError,"directory changed"):invite.main()
                self.assertEqual((output.with_name("invitations-preserved")/pending[0].parent.name/pending[0].name).read_text(),"synthetic pending")

    def test_invitation_directory_sync_failures_never_report_success(self):
        for failed_call in (1,2,3):
            with self.subTest(failed_call=failed_call), tempfile.TemporaryDirectory() as tmp:
                private=Path(tmp);(private/"deployment.json").write_text("{}");(private/"admin-output").mkdir(mode=0o700)
                argv=["tool","--private-dir",str(private)];real_sync=invite.sync_directory;calls=0
                def failing_sync(path,expected):
                    nonlocal calls
                    calls+=1
                    if calls==failed_call:raise OSError("synthetic directory sync failure")
                    return real_sync(path,expected)
                def create_file(args,**_kwargs):
                    attempt=Path(args[args.index("--volume")+1].removesuffix(":/output"))
                    (attempt/"invitation.jasync-secret.json").write_text("synthetic pending")
                with mock.patch.object(invite.sys,"platform","linux"), mock.patch.object(invite.sys,"argv",argv), mock.patch.object(invite.deploy,"deployment_lock",return_value=nullcontext()), mock.patch.object(invite.deploy,"verify_local_docker"), mock.patch.object(invite.deploy,"prepare",return_value={}), mock.patch.object(invite.deploy,"verify_project_owner"), mock.patch.object(invite.deploy,"verify_existing_volume"), mock.patch.object(invite.deploy,"read_owner",return_value=OWNER), mock.patch.object(invite.deploy,"verify_owner"), mock.patch.object(invite.deploy,"verify_owner_identity"), mock.patch.object(invite,"sync_directory",side_effect=failing_sync), mock.patch.object(invite,"check_invitation"), mock.patch.object(invite.deploy,"command",side_effect=create_file) as command, mock.patch("sys.stdout",new_callable=io.StringIO) as output:
                    with self.assertRaisesRegex(OSError,"sync failure"):invite.main()
                    self.assertNotIn("Invitation saved",output.getvalue())
                    self.assertEqual(command.call_count,1 if failed_call==3 else 0)
                    if failed_call>=2:
                        pending=list((private/"admin-output"/"invitations").glob("invite-*") );self.assertEqual(len(pending),1)
                        if failed_call==3:self.assertEqual((pending[0]/"invitation.jasync-secret.json").read_text(),"synthetic pending")
                        with self.assertRaisesRegex(RuntimeError,"previous invitation files"):invite.main()
                        self.assertEqual(command.call_count,1 if failed_call==3 else 0)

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

    def test_resume_creation_only_verifies_existing_credential(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            (private / "admin-output").mkdir(mode=0o700)
            path = private / "admin-output/vault-uncertain.jasync-secret.json"
            path.write_text(json.dumps(OWNER)); path.chmod(0o600)
            original = path.read_bytes()
            deployment = {**OWNER, "vault_id": "10000000-0000-4000-8000-000000000002"}
            argv = ["tool", "--private-dir", str(private), "--name", "uncertain", "--resume"]
            with mock.patch.object(create.sys, "platform", "linux"), mock.patch.object(create.sys, "argv", argv), mock.patch.object(create.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(create.deploy, "verify_local_docker"), mock.patch.object(create.deploy, "prepare", return_value={}), mock.patch.object(create.deploy, "verify_project_owner"), mock.patch.object(create.deploy, "verify_existing_volume"), mock.patch.object(create.deploy, "read_owner", return_value=deployment), mock.patch.object(create.deploy, "verify_owner") as verify, mock.patch.object(create.deploy, "verify_owner_identity") as identity, mock.patch.object(create.deploy, "command") as command, mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                create.main()
                self.assertEqual(verify.call_args_list, [mock.call(deployment, {}), mock.call(OWNER, {})])
                command.assert_not_called(); self.assertEqual(path.read_bytes(), original)
                self.assertIn("Vault access verified", output.getvalue()); self.assertNotIn(TOKEN, output.getvalue())
                identity.assert_called_once_with(OWNER, {})
                verify.side_effect = [None, RuntimeError("synthetic auth failure")]
                with self.assertRaisesRegex(RuntimeError, "auth failure"):
                    create.main()
                self.assertEqual(path.read_bytes(), original); command.assert_not_called()
                verify.side_effect = None
                identity.side_effect = RuntimeError("synthetic identity mismatch")
                with self.assertRaisesRegex(RuntimeError, "identity mismatch"):
                    create.main()
                self.assertEqual(path.read_bytes(), original); command.assert_not_called(); identity.side_effect = None
                with mock.patch.object(create.deploy, "read_owner", return_value=OWNER):
                    with self.assertRaisesRegex(RuntimeError, "existing deployment vault"):
                        create.main()
                self.assertEqual(path.read_bytes(), original); command.assert_not_called()
                path.write_text("{"); path.chmod(0o600)
                with self.assertRaises(json.JSONDecodeError):
                    create.main()
                command.assert_not_called()
                path.unlink()
                with self.assertRaises(FileNotFoundError):
                    create.main()
                command.assert_not_called()

    def test_identity_response_must_match_both_identifiers_exactly(self):
        owner=OWNER;state={"api_port":12345};response=mock.MagicMock();response.status=200
        opener=mock.MagicMock();opener.open.return_value.__enter__.return_value=response
        with mock.patch.object(create.deploy, "build_opener", return_value=opener) as builder:
            response.read.return_value=json.dumps({"vault_id":VAULT,"device_id":DEVICE}).encode()
            create.deploy.verify_owner_identity(owner,state)
            request=opener.open.call_args.args[0]
            self.assertIsInstance(builder.call_args.args[1],create.deploy.RejectCredentialRedirect)
            self.assertIsNone(builder.call_args.args[1].redirect_request(None,None,302,"",{},"http://other.example/"))
            self.assertEqual(request.full_url, f"http://127.0.0.1:12345/v1/vaults/{VAULT}/device-identity")
            self.assertEqual(request.get_header("Authorization"), "Bearer "+TOKEN)
            for body in (json.dumps({"vault_id":VAULT,"device_id":"20000000-0000-4000-8000-000000000099"}).encode(), b'{}', b'{"vault_id":"x","vault_id":"y"}', b'x'*1025):
                response.read.return_value=body
                with self.subTest(body=body[:20]), self.assertRaises((RuntimeError,ValueError)):
                    create.deploy.verify_owner_identity(owner,state)

    def test_access_retry_and_recovery_preserve_separate_credentials(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            directory = private / "admin-output"
            directory.mkdir(mode=0o700)
            original_path = access.deploy.additional_owner_path(private, "synthetic")
            original_path.write_text(json.dumps(OWNER))
            original_path.chmod(0o600)
            deployment = {**OWNER, "vault_id":"10000000-0000-4000-8000-000000000002"}
            recovery_id = "30000000-0000-4000-8000-000000000001"
            operation = "40000000-0000-4000-8000-000000000001"
            recovered_path = access.deploy.additional_recovery_path(private, "synthetic", recovery_id)
            recovered = {**OWNER, "device_id":"20000000-0000-4000-8000-000000000003"}
            base = ["tool", "--private-dir", str(private), "--vault-name", "synthetic", "--vault", VAULT, "--confirm-vault", VAULT]
            saved = original_path.read_bytes()
            def interrupted(*_args, **_kwargs):
                fd = os.open(recovered_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as output:
                    json.dump(recovered, output)
                raise RuntimeError("synthetic lost response")
            with mock.patch.object(access.sys, "platform", "linux"), mock.patch.object(access.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(access.deploy, "verify_local_docker"), mock.patch.object(access.deploy, "prepare", return_value={}), mock.patch.object(access.deploy, "verify_project_owner"), mock.patch.object(access.deploy, "verify_existing_volume"), mock.patch.object(access.deploy, "read_owner", return_value=deployment), mock.patch.object(access.deploy, "verify_owner"), mock.patch.object(access.deploy, "command") as command, mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                with mock.patch.object(access.sys, "argv", base + ["disable", "--operation", operation]):
                    access.main()
                    access.main()
                self.assertEqual(command.call_count, 2)
                self.assertEqual(command.call_args.args[0][-2:], ["-operation", operation])
                command.reset_mock(side_effect=True)
                command.side_effect = interrupted
                with mock.patch.object(access.sys, "argv", base + ["recover", "--recovery-id", recovery_id]):
                    with self.assertRaisesRegex(RuntimeError, "lost response"):
                        access.main()
                preserved = recovered_path.read_bytes()
                command.side_effect = None
                with mock.patch.object(access.sys, "argv", base + ["recover", "--recovery-id", recovery_id]):
                    with self.assertRaisesRegex(RuntimeError, "exists"):
                        access.main()
                with mock.patch.object(access.sys, "argv", base + ["recover", "--recovery-id", recovery_id, "--resume"]):
                    access.main()
                cmd = command.call_args.args[0]
                self.assertIn("-resume", cmd)
                self.assertEqual(cmd[cmd.index("--volume")+1],str(directory.resolve())+":/output")
                self.assertEqual(cmd[cmd.index("-out")+1],"/output/"+recovered_path.name)
                self.assertEqual(cmd[cmd.index("-vault")+1],VAULT)
                self.assertEqual(recovered_path.read_bytes(), preserved)
                self.assertEqual(original_path.read_bytes(), saved)
                self.assertNotIn(TOKEN, output.getvalue())

    def test_recovery_credential_requires_matching_vault_and_private_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            (private / "admin-output").mkdir(mode=0o700)
            name, recovery_id = "synthetic", "30000000-0000-4000-8000-000000000001"
            original = access.deploy.additional_owner_path(private,name)
            path = access.deploy.additional_recovery_path(private,name,recovery_id)
            for target, data in ((original, OWNER), (path, {**OWNER,"vault_id":"10000000-0000-4000-8000-000000000002"})):
                target.write_text(json.dumps(data)); target.chmod(0o600)
            with self.assertRaisesRegex(RuntimeError, "another vault"):
                access.deploy.read_additional_recovery_owner(private,name,recovery_id)
            path.write_text(json.dumps(OWNER)); path.chmod(0o644)
            with self.assertRaisesRegex(RuntimeError, "permissions"):
                access.deploy.read_additional_recovery_owner(private,name,recovery_id)
            path.unlink(); path.symlink_to(original)
            with self.assertRaisesRegex(RuntimeError, "permissions"):
                access.deploy.read_additional_recovery_owner(private,name,recovery_id)
            with self.assertRaises(ValueError):
                access.deploy.additional_recovery_path(private,name,"../bad")

    def test_initial_vault_recovery_retries_without_replacing_original(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            directory = private / "admin-output"
            directory.mkdir(mode=0o700)
            original = directory / "owner.jasync-secret.json"
            original.write_text(json.dumps(OWNER)); original.chmod(0o600)
            rid = "30000000-0000-4000-8000-000000000001"
            operation = "40000000-0000-4000-8000-000000000001"
            recovered = {**OWNER, "device_id":"20000000-0000-4000-8000-000000000003"}
            destination = access.deploy.initial_recovery_path(private, rid)
            base = ["tool", "--private-dir", str(private), "--initial", "--vault", VAULT, "--confirm-vault", VAULT]
            saved = original.read_bytes()
            def interrupted(*_args, **_kwargs):
                fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "w") as output:
                    json.dump(recovered, output)
                raise RuntimeError("synthetic lost response")
            with mock.patch.object(access.sys,"platform","linux"), mock.patch.object(access.deploy,"deployment_lock",return_value=nullcontext()), mock.patch.object(access.deploy,"verify_local_docker"), mock.patch.object(access.deploy,"prepare",return_value={}), mock.patch.object(access.deploy,"verify_project_owner"), mock.patch.object(access.deploy,"verify_existing_volume"), mock.patch.object(access.deploy,"verify_owner") as verify, mock.patch.object(access.deploy,"command") as command, mock.patch("sys.stdout",new_callable=io.StringIO) as output:
                with mock.patch.object(access.sys,"argv",base+["disable","--operation",operation]):
                    access.main(); access.main()
                verify.assert_not_called()
                self.assertEqual(command.call_args.args[0][-2:], ["-operation",operation])
                command.reset_mock();command.side_effect=interrupted
                with mock.patch.object(access.sys,"argv",base+["recover","--recovery-id",rid]):
                    with self.assertRaisesRegex(RuntimeError,"lost response"): access.main()
                preserved=destination.read_bytes();command.side_effect=None
                with mock.patch.object(access.sys,"argv",base+["recover","--recovery-id",rid]):
                    with self.assertRaisesRegex(RuntimeError,"exists"): access.main()
                with mock.patch.object(access.sys,"argv",base+["recover","--recovery-id",rid,"--resume"]): access.main()
                self.assertIn("-resume",command.call_args.args[0]);verify.assert_called_once_with(recovered,{})
                self.assertEqual(original.read_bytes(),saved);self.assertEqual(destination.read_bytes(),preserved)
                self.assertNotIn(TOKEN,output.getvalue())
                self.assertIn("--deployment-recovery-id",output.getvalue())

    def test_initial_recovery_file_is_private_and_bound_to_original_vault(self):
        with tempfile.TemporaryDirectory() as tmp:
            private=Path(tmp);directory=private/"admin-output";directory.mkdir(mode=0o700)
            original=directory/"owner.jasync-secret.json";original.write_text(json.dumps(OWNER));original.chmod(0o600)
            rid="30000000-0000-4000-8000-000000000001"
            path=access.deploy.initial_recovery_path(private,rid)
            self.assertNotEqual(path,access.deploy.additional_recovery_path(private,"initial-owner",rid))
            path.write_text(json.dumps({**OWNER,"vault_id":"10000000-0000-4000-8000-000000000002"}));path.chmod(0o600)
            with self.assertRaisesRegex(RuntimeError,"another vault"): access.deploy.read_initial_recovery_owner(private,rid)
            path.write_text(json.dumps(OWNER));path.chmod(0o644)
            with self.assertRaisesRegex(RuntimeError,"permissions"): access.deploy.read_initial_recovery_owner(private,rid)
            path.unlink();path.symlink_to(original)
            with self.assertRaisesRegex(RuntimeError,"permissions"): access.deploy.read_initial_recovery_owner(private,rid)

    def test_initial_recovery_is_selected_for_invites_and_devices(self):
        with tempfile.TemporaryDirectory() as tmp:
            private=Path(tmp);(private/"deployment.json").write_text("{}");(private/"admin-output").mkdir(mode=0o700)
            rid="30000000-0000-4000-8000-000000000001";recovered={**OWNER,"device_id":"20000000-0000-4000-8000-000000000003"}
            for module in (invite,devices):
                argv=["tool","--private-dir",str(private),"--deployment-recovery-id",rid]
                with self.subTest(module=module.__name__), mock.patch.object(module.sys,"platform","linux"), mock.patch.object(module.sys,"argv",argv), mock.patch.object(module.deploy,"deployment_lock",return_value=nullcontext()), mock.patch.object(module.deploy,"verify_local_docker"), mock.patch.object(module.deploy,"prepare",return_value={}), mock.patch.object(module.deploy,"verify_project_owner"), mock.patch.object(module.deploy,"verify_existing_volume"), mock.patch.object(module.deploy,"read_owner",return_value=OWNER), mock.patch.object(module.deploy,"read_initial_recovery_owner",return_value=recovered) as selected, mock.patch.object(module.deploy,"verify_owner") as verify, mock.patch.object(module.deploy,"verify_owner_identity"), mock.patch.object(module.deploy,"command",return_value=mock.Mock(stdout="[]")) as command, mock.patch("sys.stdout",new_callable=io.StringIO):
                    if module is invite:
                        with mock.patch.object(invite,"check_invitation"): module.main()
                        call=command.call_args.args[0];self.assertEqual(call[call.index("-issuer")+1],recovered["device_id"])
                    else: module.main()
                    selected.assert_called_once_with(private.resolve(),rid);verify.assert_called_once_with(recovered,{})

    def test_recovered_initial_owner_can_administer_an_additional_vault(self):
        with tempfile.TemporaryDirectory() as tmp:
            private=Path(tmp);(private/"admin-output").mkdir(mode=0o700)
            rid="30000000-0000-4000-8000-000000000001"
            recovered={**OWNER,"device_id":"20000000-0000-4000-8000-000000000003"}
            other={**OWNER,"vault_id":"10000000-0000-4000-8000-000000000002"}
            operation="40000000-0000-4000-8000-000000000001"
            argv=["tool","disable","--private-dir",str(private),"--vault-name","synthetic","--vault",other["vault_id"],"--confirm-vault",other["vault_id"],"--operation",operation,"--deployment-recovery-id",rid]
            with mock.patch.object(access.sys,"platform","linux"), mock.patch.object(access.sys,"argv",argv), mock.patch.object(access.deploy,"deployment_lock",return_value=nullcontext()), mock.patch.object(access.deploy,"verify_local_docker"), mock.patch.object(access.deploy,"prepare",return_value={}), mock.patch.object(access.deploy,"verify_project_owner"), mock.patch.object(access.deploy,"verify_existing_volume"), mock.patch.object(access.deploy,"read_owner",return_value=OWNER), mock.patch.object(access.deploy,"read_initial_recovery_owner",return_value=recovered) as selected, mock.patch.object(access.deploy,"read_additional_owner",return_value=other), mock.patch.object(access.deploy,"verify_owner") as verify, mock.patch.object(access.deploy,"command") as command, mock.patch("sys.stdout",new_callable=io.StringIO):
                access.main();selected.assert_called_once_with(private.resolve(),rid);verify.assert_called_once_with(recovered,{})
                self.assertEqual(command.call_args.args[0][-4:], ["-confirm-vault",other["vault_id"],"-operation",operation])

    def test_new_vault_creation_uses_recovered_initial_owner(self):
        with tempfile.TemporaryDirectory() as tmp:
            private=Path(tmp);(private/"admin-output").mkdir(mode=0o700)
            rid="30000000-0000-4000-8000-000000000001"
            recovered={**OWNER,"device_id":"20000000-0000-4000-8000-000000000003"}
            created={**OWNER,"vault_id":"10000000-0000-4000-8000-000000000002"}
            argv=["tool","--private-dir",str(private),"--name","synthetic","--deployment-recovery-id",rid]
            with mock.patch.object(create.sys,"platform","linux"), mock.patch.object(create.sys,"argv",argv), mock.patch.object(create.deploy,"deployment_lock",return_value=nullcontext()), mock.patch.object(create.deploy,"verify_local_docker"), mock.patch.object(create.deploy,"prepare",return_value={}), mock.patch.object(create.deploy,"verify_project_owner"), mock.patch.object(create.deploy,"verify_existing_volume"), mock.patch.object(create.deploy,"read_owner",return_value=OWNER), mock.patch.object(create.deploy,"read_initial_recovery_owner",return_value=recovered) as selected, mock.patch.object(create.deploy,"read_additional_owner",return_value=created), mock.patch.object(create.deploy,"verify_owner") as verify, mock.patch.object(create.deploy,"command"), mock.patch("sys.stdout",new_callable=io.StringIO):
                create.main();selected.assert_called_once_with(private.resolve(),rid)
                self.assertEqual(verify.call_args_list,[mock.call(recovered,{}),mock.call(created,{})])

    def test_access_rejects_mismatched_or_inappropriate_confirmation(self):
        other = "10000000-0000-4000-8000-000000000002"
        for argv in (["tool","disable","--vault-name","x","--vault",VAULT,"--confirm-vault",other,"--operation","40000000-0000-4000-8000-000000000001"],
                     ["tool","disable","--vault-name","x","--vault",VAULT,"--confirm-vault",VAULT,"--operation","bad"],
                     ["tool","recover","--vault-name","x","--vault",VAULT,"--confirm-vault",VAULT,"--recovery-id","bad"],
                     ["tool","disable","--initial","--vault",VAULT,"--confirm-vault",other,"--operation","40000000-0000-4000-8000-000000000001"],
                     ["tool","recover","--initial","--vault",VAULT,"--confirm-vault",VAULT,"--recovery-id","30000000-0000-4000-8000-000000000001","--deployment-recovery-id","30000000-0000-4000-8000-000000000001"]):
            with self.subTest(argv=argv), mock.patch.object(access.sys,"argv",argv), mock.patch.object(access.deploy,"command") as command:
                with self.assertRaises(ValueError): access.main()
                command.assert_not_called()

    def test_invitation_and_devices_select_recovered_issuer(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            (private / "deployment.json").write_text("{}")
            (private / "admin-output").mkdir(mode=0o700)
            other = {"vault_id":"10000000-0000-4000-8000-000000000002", "device_id":"20000000-0000-4000-8000-000000000002", "token":TOKEN}
            recovered = {**other,"device_id":"20000000-0000-4000-8000-000000000003"}
            rid = "30000000-0000-4000-8000-000000000001"
            for module, command_name in ((invite,"invite"),(devices,"devices")):
                argv = ["tool","--private-dir",str(private),"--vault-name","synthetic","--recovery-id",rid]
                with self.subTest(command=command_name), mock.patch.object(module.sys,"platform","linux"), mock.patch.object(module.sys,"argv",argv), mock.patch.object(module.deploy,"deployment_lock",return_value=nullcontext()), mock.patch.object(module.deploy,"verify_local_docker"), mock.patch.object(module.deploy,"prepare",return_value={}), mock.patch.object(module.deploy,"verify_project_owner"), mock.patch.object(module.deploy,"verify_existing_volume"), mock.patch.object(module.deploy,"read_owner",return_value=OWNER), mock.patch.object(module.deploy,"read_additional_owner",return_value=other), mock.patch.object(module.deploy,"read_additional_recovery_owner",return_value=recovered), mock.patch.object(module.deploy,"verify_owner"), mock.patch.object(module.deploy,"verify_owner_identity"), mock.patch.object(module.deploy,"command",return_value=mock.Mock(stdout="[]")) as command, mock.patch("sys.stdout",new_callable=io.StringIO):
                    if module is invite:
                        with mock.patch.object(invite,"check_invitation"): module.main()
                    else: module.main()
                    args = command.call_args.args[0]
                    self.assertEqual(args[args.index("-vault")+1], recovered["vault_id"])
                    if module is invite: self.assertEqual(args[args.index("-issuer")+1],recovered["device_id"])
                    if module is devices:
                        command.reset_mock()
                        with mock.patch.object(module.sys,"argv",argv+["--revoke",recovered["device_id"],"--confirm-device",recovered["device_id"]]):
                            with self.assertRaisesRegex(RuntimeError,"identidad administrativa"): module.main()
                        command.assert_not_called()


if __name__ == "__main__":
    unittest.main()
