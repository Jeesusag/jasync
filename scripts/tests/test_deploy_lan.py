import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / file)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


deploy = load("deploy_lan", "deploy-lan.py")
nginx = load("install_loopback_nginx", "install-loopback-nginx.py")


class DeployLanTests(unittest.TestCase):
    def test_prepare_is_repeatable_and_rejects_modified_configuration(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "private"
            with mock.patch.object(deploy, "assert_project_unoccupied"), mock.patch.object(deploy, "available_ports", return_value=[18787, 18788]):
                first = deploy.prepare(target, {})
                self.assertEqual(deploy.prepare(target, {}), first)
                with (target / "compose.env").open("a") as output:
                    output.write("JASYNC_API_PORT=3333\n")
                with self.assertRaisesRegex(RuntimeError, "duplicate"):
                    deploy.prepare(target, {})

    def test_existing_project_or_missing_state_is_never_adopted(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "private"
            target.mkdir()
            with self.assertRaisesRegex(RuntimeError, "state"):
                deploy.prepare(target, {})
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps([{"Name": deploy.PROJECT}]))
        with mock.patch.object(deploy, "command", return_value=result):
            with self.assertRaisesRegex(RuntimeError, "already in use"):
                deploy.assert_project_unoccupied({})
        with mock.patch.object(deploy.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, stdout="")):
            with self.assertRaisesRegex(RuntimeError, "volume is missing"):
                deploy.verify_existing_volume({})

    def test_nginx_config_only_listens_on_loopback_and_rejects_injection(self):
        config = nginx.render("obsidiansync.hospitalmoscati.com", 18787, 18788)
        self.assertIn("listen 127.0.0.1:18787;", config)
        self.assertIn("proxy_pass http://127.0.0.1:18788;", config)
        self.assertIn("proxy_set_header Upgrade $http_upgrade;", config)
        with self.assertRaises(ValueError):
            nginx.render("example.com;return 200", 18787, 18788)
        with self.assertRaises(ValueError):
            nginx.render("example.com", 443, 18788)

    def test_nginx_install_preserves_existing_file_and_removes_only_failed_new_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "site.conf"
            target.write_text("existing configuration")
            with mock.patch.object(nginx.subprocess, "run") as run:
                with self.assertRaisesRegex(RuntimeError, "already exists"):
                    nginx.install(target, "new configuration")
                run.assert_not_called()
            self.assertEqual(target.read_text(), "existing configuration")
            target.unlink()
            with mock.patch.object(nginx.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "nginx")):
                with self.assertRaises(subprocess.CalledProcessError):
                    nginx.install(target, "new configuration")
            self.assertFalse(target.exists())

    def test_partial_owner_credential_is_preserved_and_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            output = private / "admin-output"
            output.mkdir(mode=0o700)
            path = output / "owner.jasync-secret.json"
            path.write_text("{}")
            path.chmod(0o600)
            with self.assertRaisesRegex(RuntimeError, "incomplete"):
                deploy.read_owner(private)
            self.assertEqual(path.read_text(), "{}")


if __name__ == "__main__":
    unittest.main()
