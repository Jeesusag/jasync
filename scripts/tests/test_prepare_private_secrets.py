import importlib.util
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "prepare-private-secrets.py"
spec = importlib.util.spec_from_file_location("prepare_private_secrets", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PreparePrivateSecretsTests(unittest.TestCase):
    def test_creates_private_files_and_refuses_existing_directory(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo = root / "repo"
            repo.mkdir()
            target = root / "private"
            with mock.patch.object(module.os, "getuid", return_value=1001), mock.patch.object(module.os, "getgid", return_value=1002):
                module.prepare(target, repo)
                before = (target / "api-password").read_text()
                with self.assertRaises(FileExistsError):
                    module.prepare(target, repo)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE((target / "admin-output").stat().st_mode), 0o700)
            for item in target.iterdir():
                if item.is_file():
                    self.assertEqual(stat.S_IMODE(item.stat().st_mode), 0o600)
            self.assertEqual((target / "api-password").read_text(), before)
            self.assertEqual(len(before), 64)
            self.assertNotEqual(before, (target / "postgres-password").read_text())
            self.assertIn('user: "1001:1002"', (target / "compose.override.yaml").read_text())
            self.assertNotIn(before, (target / "compose.env").read_text())

    def test_refuses_root_repository_paths_and_symlink_targets(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo = root / "repo"
            repo.mkdir()
            with mock.patch.object(module.os, "getuid", return_value=0):
                with self.assertRaises(ValueError):
                    module.prepare(root / "private", repo)
            with mock.patch.object(module.os, "getuid", return_value=1001):
                with self.assertRaises(ValueError):
                    module.prepare(repo / "private", repo)
                (root / "link").symlink_to(repo, target_is_directory=True)
                with self.assertRaises(ValueError):
                    module.prepare(root / "link" / "private", repo)
                (root / "existing").symlink_to(repo, target_is_directory=True)
                with self.assertRaises(FileExistsError):
                    module.prepare(root / "existing", repo)


if __name__ == "__main__":
    unittest.main()
