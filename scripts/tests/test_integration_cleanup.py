import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


class IntegrationCleanupTests(unittest.TestCase):
    def run_script(self, script, *, go_status=0, down_status=0):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            docker = folder / "docker"
            docker.write_text(
                '#!/bin/sh\n'
                'case " $* " in\n'
                '  *" down "*) exit "$TEST_DOWN_STATUS" ;;\n'
                '  *" port "*) echo 127.0.0.1:54321 ;;\n'
                'esac\n'
                'exit 0\n'
            )
            go = folder / "go"
            go.write_text('#!/bin/sh\nexit "$TEST_GO_STATUS"\n')
            docker.chmod(0o755)
            go.chmod(0o755)
            env = os.environ.copy()
            env.update(PATH=f"{folder}{os.pathsep}{env['PATH']}",
                       TEST_DOWN_STATUS=str(down_status), TEST_GO_STATUS=str(go_status))
            return subprocess.run(["sh", str(ROOT / "scripts" / script)],
                                  env=env, capture_output=True, text=True, timeout=30)

    def test_failed_cleanup_cannot_report_success(self):
        result = self.run_script("test-postgres.sh", down_status=42)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("could not remove temporary project", result.stderr)

    def test_original_failure_survives_cleanup(self):
        for script in ("test-postgres.sh", "test-backup-restore.sh"):
            with self.subTest(script=script):
                result = self.run_script(script, go_status=17, down_status=42)
                self.assertEqual(result.returncode, 17)
                self.assertIn("could not remove temporary project", result.stderr)


if __name__ == "__main__":
    unittest.main()
