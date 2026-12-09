import contextlib
import importlib.util
import io
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


backup = load("jasync_backup", "backup.py")
restore = load("jasync_restore", "restore-new-database.py")


class BackupRestoreTests(unittest.TestCase):
    def test_backup_is_private_and_never_replaces_existing_file(self):
        with tempfile.TemporaryDirectory() as folder:
            destination = Path(folder) / "backup.dump"
            def dump(command, **kwargs):
                if "pg_dump" in command:
                    kwargs["stdout"].write(b"PGDMPsynthetic")
                else:
                    self.assertIn("--list", command)
                    self.assertEqual(os.read(kwargs["stdin"].fileno(), 100), b"PGDMPsynthetic")
                return mock.Mock(returncode=0)
            with mock.patch.object(sys, "argv", ["backup", "--output", str(destination)]), mock.patch.object(backup.subprocess, "run", side_effect=dump), contextlib.redirect_stdout(io.StringIO()):
                backup.main()
                self.assertEqual(destination.read_bytes(), b"PGDMPsynthetic")
                self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o600)
                with self.assertRaisesRegex(ValueError, "already exists"):
                    backup.main()
                self.assertEqual(destination.read_bytes(), b"PGDMPsynthetic")

    def test_failed_dump_and_destination_race_do_not_publish_partial_file(self):
        with tempfile.TemporaryDirectory() as folder:
            destination = Path(folder) / "backup.dump"
            def failed(command, **kwargs):
                kwargs["stdout"].write(b"incomplete")
                return mock.Mock(returncode=1)
            with mock.patch.object(sys, "argv", ["backup", "--output", str(destination)]), mock.patch.object(backup.subprocess, "run", side_effect=failed):
                with self.assertRaisesRegex(RuntimeError, "pg_dump failed"):
                    backup.main()
                self.assertFalse(destination.exists())
                self.assertEqual(list(Path(folder).iterdir()), [])
            def racing(command, **kwargs):
                if "pg_dump" in command:
                    kwargs["stdout"].write(b"PGDMPsynthetic")
                    destination.write_bytes(b"existing")
                return mock.Mock(returncode=0)
            with mock.patch.object(sys, "argv", ["backup", "--output", str(destination)]), mock.patch.object(backup.subprocess, "run", side_effect=racing):
                with self.assertRaises(FileExistsError):
                    backup.main()
                self.assertEqual(destination.read_bytes(), b"existing")

    def test_restore_never_runs_pg_restore_if_database_creation_fails(self):
        with tempfile.TemporaryDirectory() as folder:
            archive = Path(folder) / "backup.dump"
            archive.write_bytes(b"PGDMPsynthetic")
            arguments = ["restore", "--backup", str(archive), "--target-database", "jasync_restore_test"]
            with mock.patch.object(sys, "argv", arguments), mock.patch.object(restore.subprocess, "run", side_effect=[mock.Mock(returncode=0), mock.Mock(returncode=1)]) as run:
                with self.assertRaisesRegex(RuntimeError, "createdb failed"):
                    restore.main()
                self.assertEqual(run.call_count, 2)
                self.assertIn("createdb", run.call_args.args[0])

    def test_invalid_archive_index_does_not_publish_or_create_database(self):
        with tempfile.TemporaryDirectory() as folder:
            destination = Path(folder) / "backup.dump"
            def corrupt_dump(command, **kwargs):
                if "pg_dump" in command:
                    kwargs["stdout"].write(b"PGDMPbroken")
                    return mock.Mock(returncode=0)
                return mock.Mock(returncode=1)
            with mock.patch.object(sys, "argv", ["backup", "--output", str(destination)]), mock.patch.object(backup.subprocess, "run", side_effect=corrupt_dump):
                with self.assertRaisesRegex(RuntimeError, "archive inspection failed"):
                    backup.main()
            self.assertFalse(destination.exists())
            self.assertEqual(list(Path(folder).iterdir()), [])
            destination.write_bytes(b"PGDMPbroken")
            with mock.patch.object(sys, "argv", ["restore", "--backup", str(destination), "--target-database", "jasync_restore_test"]), mock.patch.object(restore.subprocess, "run", return_value=mock.Mock(returncode=1)) as run:
                with self.assertRaisesRegex(RuntimeError, "no database was created"):
                    restore.main()
                self.assertEqual(run.call_count, 1)
                self.assertIn("--list", run.call_args.args[0])

    def test_backup_changed_during_inspection_is_not_published(self):
        with tempfile.TemporaryDirectory() as folder:
            destination = Path(folder) / "backup.dump"
            def mutate(command, **kwargs):
                if "pg_dump" in command:
                    kwargs["stdout"].write(b"PGDMPsynthetic")
                else:
                    with open(kwargs["stdin"].name, "ab") as stream:
                        stream.write(b"changed")
                return mock.Mock(returncode=0)
            with mock.patch.object(sys, "argv", ["backup", "--output", str(destination)]), mock.patch.object(backup.subprocess, "run", side_effect=mutate):
                with self.assertRaisesRegex(RuntimeError, "archive changed during inspection"):
                    backup.main()
            self.assertFalse(destination.exists())
            self.assertEqual(list(Path(folder).iterdir()), [])

    def test_restore_passes_complete_archive_to_child_process(self):
        with tempfile.TemporaryDirectory() as folder:
            archive = Path(folder) / "backup.dump"
            archive.write_bytes(b"PGDMPsynthetic")
            def invoke(command, **kwargs):
                if "pg_restore" in command:
                    self.assertEqual(os.read(kwargs["stdin"].fileno(), 100), b"PGDMPsynthetic")
                return mock.Mock(returncode=0)
            with mock.patch.object(sys, "argv", ["restore", "--backup", str(archive), "--target-database", "jasync_restore_test"]), mock.patch.object(restore.subprocess, "run", side_effect=invoke), contextlib.redirect_stdout(io.StringIO()):
                restore.main()

    def test_restore_detects_archive_changes_before_creation_and_during_restore(self):
        with tempfile.TemporaryDirectory() as folder:
            archive = Path(folder) / "backup.dump"
            archive.write_bytes(b"PGDMPsynthetic")
            arguments = ["restore", "--backup", str(archive), "--target-database", "jasync_restore_test"]
            def change_during_inspection(command, **kwargs):
                self.assertIn("--list", command)
                archive.write_bytes(b"PGDMPchanged-before-create")
                return mock.Mock(returncode=0)
            with mock.patch.object(sys, "argv", arguments), mock.patch.object(restore.subprocess, "run", side_effect=change_during_inspection) as run:
                with self.assertRaisesRegex(RuntimeError, "no database was created"):
                    restore.main()
                self.assertEqual(run.call_count, 1)
            archive.write_bytes(b"PGDMPsynthetic")
            def change_during_restore(command, **kwargs):
                if "pg_restore" in command and "--list" not in command:
                    archive.write_bytes(b"PGDMPchanged-during-restore")
                return mock.Mock(returncode=0)
            with mock.patch.object(sys, "argv", arguments), mock.patch.object(restore.subprocess, "run", side_effect=change_during_restore) as run:
                with self.assertRaisesRegex(RuntimeError, "left for inspection"):
                    restore.main()
                self.assertEqual(run.call_count, 3)

    def test_restore_rejects_invalid_name_and_archive_before_database_changes(self):
        with tempfile.TemporaryDirectory() as folder:
            archive = Path(folder) / "backup.dump"
            archive.write_bytes(b"not a dump")
            with mock.patch.object(restore.subprocess, "run") as run:
                for target in ("jasync", "jasync_restore_test"):
                    with mock.patch.object(sys, "argv", ["restore", "--backup", str(archive), "--target-database", target]):
                        with self.assertRaises(ValueError):
                            restore.main()
                run.assert_not_called()

    def test_restore_hash_detects_changed_bytes_when_metadata_check_does_not(self):
        with tempfile.TemporaryDirectory() as folder:
            archive = Path(folder) / "backup.dump"
            archive.write_bytes(b"PGDMPsynthetic")
            arguments = ["restore", "--backup", str(archive), "--target-database", "jasync_restore_test"]
            def mutate(command, **kwargs):
                self.assertIn("--list", command)
                archive.write_bytes(b"PGDMPsynthetiC")
                return mock.Mock(returncode=0)
            with mock.patch.object(sys, "argv", arguments), mock.patch.object(restore, "archive_identity", return_value=(1, 2, 3, 4, 5)), mock.patch.object(restore.subprocess, "run", side_effect=mutate) as run:
                with self.assertRaisesRegex(RuntimeError, "no database was created"):
                    restore.main()
                self.assertEqual(run.call_count, 1)


if __name__ == "__main__":
    unittest.main()
