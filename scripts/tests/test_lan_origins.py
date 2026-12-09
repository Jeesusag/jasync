import importlib.util
import json
import os
from pathlib import Path
import tempfile
import subprocess
import sys
import unittest
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


origins = load("lan_origins", "lan-origins.py")
deploy = load("lan_deploy", "deploy-lan.py")
bootstrap = load("lan_bootstrap", "deploy-bootstrap.py")


class LanOriginsTests(unittest.TestCase):
    def test_exact_origins_only(self):
        allowed = ["app://obsidian.md", "http://localhost", "capacitor://localhost", "https://[::1]:4321"]
        self.assertEqual(origins.validate(allowed), allowed)
        for bad in ("*", "https://*.example.test", "https://example.test/path", "http://localhost/", "null", "http://user@example.test", "http://localhost:", "http://localhost:99999", "HTTP://localhost", "http://LOCALHOST", "http://localhost?", "http://localhost#fragment"):
            with self.subTest(origin=bad), self.assertRaises(ValueError):
                origins.validate([bad])
        with self.assertRaises(ValueError):
            origins.validate(["http://localhost", "http://localhost"])

    def test_origin_updates_preserve_previous_state_and_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            self.assertEqual(origins.read(private), [])
            origins.write(private, ["app://obsidian.md"])
            origins.write(private, ["app://obsidian.md", "http://localhost"])
            self.assertEqual(origins.read(private), ["app://obsidian.md", "http://localhost"])
            history = [json.loads(path.read_text())["origins"] for path in (private / "origins-history").iterdir()]
            self.assertIn(["app://obsidian.md"], history)
            origins.write(private, [])
            self.assertEqual(origins.read(private), [])
            path = private / "origins.json"
            path.write_text('{"version":1,"origins":[],"origins":["*"]}')
            with self.assertRaisesRegex(ValueError, "duplicate"):
                origins.read(private)
            self.assertIn('"*"', path.read_text())

    def test_lock_excludes_another_deployment(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(deploy.Path, "home", return_value=Path(tmp)):
            with deploy.deployment_lock():
                with self.assertRaisesRegex(RuntimeError, "already running"):
                    with deploy.deployment_lock():
                        pass
            with deploy.deployment_lock():
                pass

    def test_inherited_lock_survives_process_execution(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(deploy.Path, "home", return_value=Path(tmp)):
            with deploy.deployment_lock() as fd:
                env = dict(os.environ, HOME=tmp, JASYNC_DEPLOY_LOCK_FD=str(fd))
                source = "import importlib.util,sys; s=importlib.util.spec_from_file_location('deployed',sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); lock=m.deployment_lock(); lock.__enter__(); print('locked'); lock.__exit__(None,None,None)"
                result = subprocess.run([sys.executable, "-c", source, str(SCRIPTS / "deploy-lan.py")], env=env, pass_fds=(fd,), capture_output=True, text=True, check=True)
                self.assertEqual(result.stdout.strip(), "locked")

    def test_origin_symlink_is_rejected_without_touching_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            target = private / "untouched"
            target.write_text("unchanged")
            (private / "origins.json").symlink_to(target)
            with self.assertRaises(RuntimeError):
                origins.write(private, ["http://localhost"])
            self.assertEqual(target.read_text(), "unchanged")

    def test_bootstrap_locks_before_pull_and_hands_lock_to_updated_process(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []
            def run(args, **kwargs):
                calls.append(args)
                if args[1:3] == ["branch", "--show-current"]:
                    return subprocess.CompletedProcess(args, 0, stdout="main\n")
                if args[1:3] == ["status", "--porcelain"]:
                    return subprocess.CompletedProcess(args, 0, stdout="")
                if args[1:3] == ["pull", "--ff-only"]:
                    with self.assertRaisesRegex(RuntimeError, "already running"):
                        with bootstrap.deploy.deployment_lock():
                            pass
                    return subprocess.CompletedProcess(args, 0)
                raise AssertionError("unexpected command")
            def execute(executable, argv, env):
                fd = int(env["JASYNC_DEPLOY_LOCK_FD"])
                self.assertTrue(os.get_inheritable(fd))
                self.assertTrue(argv[1].endswith("deploy-lan.py"))
                raise RuntimeError("synthetic exec")
            with mock.patch.object(bootstrap.Path, "home", return_value=Path(tmp)), mock.patch.object(bootstrap.sys, "platform", "linux"), mock.patch.object(bootstrap.sys, "argv", ["deploy-bootstrap.py"]), mock.patch.object(bootstrap.subprocess, "run", side_effect=run), mock.patch.object(bootstrap.os, "execve", side_effect=execute):
                with self.assertRaisesRegex(RuntimeError, "synthetic exec"):
                    bootstrap.main()
            self.assertEqual([args[1] for args in calls], ["branch", "status", "pull"])


if __name__ == "__main__":
    unittest.main()
