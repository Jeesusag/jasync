import importlib.util
from contextlib import nullcontext
import io
import base64
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
import threading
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
tls = load("install_lan_tls", "install-lan-tls.py")
enable_tls = load("enable_lan_tls", "enable-lan-tls.py")
invite = load("invite_lan", "invite-lan.py")
status = load("status_lan", "status-lan.py")
devices = load("devices_lan", "devices-lan.py")


class DeployLanTests(unittest.TestCase):
    def test_device_inventory_rejects_ambiguous_ids_and_invalid_timestamps(self):
        first = {"device_id": "20000000-0000-4000-8000-000000000001", "revoked_at": None}
        second = {"device_id": "20000000-0000-4000-8000-000000000002", "revoked_at": "2026-12-09T08:10:11.123456789Z"}
        self.assertEqual(devices.validate_inventory([first, second]), [first, second])
        for invalid in ([first, first], [second, first], [{**first, "revoked_at": "2026-02-30T00:00:00Z"}], [{**first, "revoked_at": "\u001b[31m"}], [{**first, "revoked_at": "2026-12-09T08:10:11"}]):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(RuntimeError, "inventario"):
                devices.validate_inventory(invalid)

    def test_devices_lan_lists_and_explicitly_revokes_only_a_confirmed_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp) / "private"
            private.mkdir()
            (private / "deployment.json").write_text("{}")
            owner = {"vault_id": "10000000-0000-4000-8000-000000000001", "device_id": "20000000-0000-4000-8000-000000000001"}
            target = "20000000-0000-4000-8000-000000000002"
            base = ["devices-lan.py", "--private-dir", str(private)]
            result = subprocess.CompletedProcess([], 0, stdout=json.dumps([{"device_id": target, "revoked_at": None}]))
            with mock.patch.object(devices.sys, "platform", "linux"), mock.patch.object(devices.os, "getuid", return_value=1000), mock.patch.object(devices.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(devices.deploy, "verify_local_docker"), mock.patch.object(devices.deploy, "prepare", return_value={}), mock.patch.object(devices.deploy, "verify_project_owner"), mock.patch.object(devices.deploy, "verify_existing_volume"), mock.patch.object(devices.deploy, "read_owner", return_value=owner), mock.patch.object(devices.deploy, "verify_owner"), mock.patch.object(devices.deploy, "verify_owner_identity") as identity, mock.patch.object(devices.deploy, "command", return_value=result) as command, mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                with mock.patch.object(devices.sys, "argv", base):
                    devices.main()
                identity.assert_not_called()
                self.assertEqual(json.loads(output.getvalue())[0]["device_id"], target)
                self.assertIn("devices", command.call_args.args[0])
                command.reset_mock()
                with mock.patch.object(devices.sys, "argv", base + ["--revoke", target, "--confirm-device", target]):
                    devices.main()
                identity.assert_called_once_with(owner, {})
                self.assertEqual(command.call_args.args[0][-9:], ["revoke", "-vault", owner["vault_id"], "-device", target, "-issuer", owner["device_id"], "-credential", "/credential.json"])
                self.assertIn(f"{private.resolve() / 'admin-output' / 'owner.jasync-secret.json'}:/credential.json:ro", command.call_args.args[0])
                command.reset_mock()
                identity.side_effect=RuntimeError("credential identity mismatch")
                with mock.patch.object(devices.sys, "argv", base + ["--revoke", target, "--confirm-device", target]):
                    with self.assertRaisesRegex(RuntimeError, "identity mismatch"):
                        devices.main()
                command.assert_not_called();identity.side_effect=None
                with mock.patch.object(devices.sys, "argv", base + ["--revoke", owner["device_id"], "--confirm-device", owner["device_id"]]):
                    with self.assertRaisesRegex(RuntimeError, "identidad administrativa"):
                        devices.main()
                command.assert_not_called()

    def test_devices_lan_rejects_mismatched_confirmation_before_deployment(self):
        args = ["devices-lan.py", "--revoke", "20000000-0000-4000-8000-000000000002", "--confirm-device", "20000000-0000-4000-8000-000000000003"]
        with mock.patch.object(devices.sys, "argv", args), mock.patch.object(devices.deploy, "command") as command:
            with self.assertRaisesRegex(ValueError, "mismo UUID"):
                devices.main()
            command.assert_not_called()

    def test_https_readiness_checks_real_certificate_and_hostname(self):
        with tempfile.TemporaryDirectory() as tmp:
            cert, key = Path(tmp) / "cert.pem", Path(tmp) / "key.pem"
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key), "-out", str(cert), "-days", "2", "-subj", "/CN=sync.example.test", "-addext", "subjectAltName=DNS:sync.example.test"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
            for hostname, trusted, status_code in [("sync.example.test", True, 204), ("wrong.example.test", True, 204), ("sync.example.test", False, 204), ("sync.example.test", True, 503)]:
                with self.subTest(hostname=hostname, trusted=trusted, status_code=status_code):
                    server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                    server_context.load_cert_chain(str(cert), str(key))
                    sni = []
                    server_context.set_servername_callback(lambda _socket, name, _context: sni.append(name))
                    client_context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                    client, server = socket.socketpair()
                    client.settimeout(5)
                    server.settimeout(5)
                    def serve():
                        try:
                            with server_context.wrap_socket(server, server_side=True) as connection:
                                connection.recv(4096)
                                connection.sendall(f"HTTP/1.1 {status_code} Test\r\nConnection: close\r\n\r\n".encode("ascii"))
                        except (OSError, ssl.SSLError):
                            server.close()
                    thread = threading.Thread(target=serve, daemon=True)
                    thread.start()
                    class ClientContext:
                        def load_verify_locations(self, cafile):
                            self_cafile = "/etc/ssl/certs/ca-certificates.crt"
                            if cafile != self_cafile:
                                raise AssertionError("unexpected CA path")
                            if trusted:
                                client_context.load_verify_locations(cafile=str(cert))
                        def wrap_socket(self, raw, server_hostname):
                            return client_context.wrap_socket(raw, server_hostname=server_hostname)
                    try:
                        with mock.patch.object(status.tls.ssl, "SSLContext", return_value=ClientContext()), mock.patch.object(status.tls.socket, "create_connection", return_value=client):
                            if trusted and hostname == "sync.example.test" and status_code == 204:
                                status.tls.check_https("172.16.17.206", 19443, hostname)
                            elif trusted and hostname == "sync.example.test":
                                with self.assertRaisesRegex(RuntimeError, "readiness"):
                                    status.tls.check_https("172.16.17.206", 19443, hostname)
                            else:
                                with self.assertRaises(ssl.SSLCertVerificationError):
                                    status.tls.check_https("172.16.17.206", 19443, hostname)
                    finally:
                        client.close()
                        thread.join(5)
                        self.assertFalse(thread.is_alive())
                    self.assertEqual(sni, [hostname])

    def test_status_optional_https_checks_private_route_with_configured_hostname(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp) / "private"
            private.mkdir()
            (private / "deployment.json").write_text("{}")
            args = ["status-lan.py", "--private-dir", str(private), "--tls-address", "172.16.17.206", "--tls-port", "19443"]
            state = {"api_port": 18787, "host": "obsidiansync.example.test"}
            result = subprocess.CompletedProcess([], 0, stdout="container-id\n")
            with mock.patch.object(status.sys, "argv", args), mock.patch.object(status.sys, "platform", "linux"), mock.patch.object(status.deploy.os, "getuid", return_value=1000), mock.patch.object(status.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(status.deploy, "verify_local_docker"), mock.patch.object(status.deploy, "prepare", return_value=state), mock.patch.object(status.deploy, "verify_project_owner"), mock.patch.object(status.deploy, "verify_existing_volume"), mock.patch.object(status.deploy, "command", return_value=result), mock.patch.object(status.deploy, "read_owner", return_value={"synthetic": True}), mock.patch.object(status.deploy, "verify_owner"), mock.patch.object(status.deploy, "verify_proxy"), mock.patch.object(status.deploy.origin_config, "read", return_value=[]), mock.patch.object(status, "verify_origins"), mock.patch.object(status.tls, "check_https") as check, mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                status.main()
                check.assert_called_once_with("172.16.17.206", 19443, "obsidiansync.example.test")
                self.assertIn("no verifica DNS, firewall, WSS", output.getvalue())
                self.assertIn("desde dispositivos", output.getvalue())

    def test_status_rejects_incomplete_or_non_private_https_target(self):
        for args in [["--tls-address", "172.16.17.206"], ["--tls-port", "19443"], ["--tls-address", "8.8.8.8", "--tls-port", "19443"], ["--tls-address", "172.16.17.206", "--tls-port", "65536"]]:
            with self.subTest(args=args), mock.patch.object(status.sys, "argv", ["status-lan.py", *args]), mock.patch.object(status.tls, "check_https") as check:
                with self.assertRaises(ValueError):
                    status.main()
                check.assert_not_called()

    def test_status_checks_configured_and_unconfigured_origins_without_credentials(self):
        seen = []
        class Response:
            def __init__(self, origin):
                self.status = 204 if origin == "app://obsidian.md" else 403
                self.origin = origin if self.status == 204 else None
            def getheader(self, name):
                return self.origin if name == "Access-Control-Allow-Origin" else None
        class Connection:
            def __init__(self, host, port, timeout):
                self.host, self.port, self.timeout = host, port, timeout
            def request(self, method, path, headers):
                seen.append((self.host, self.port, method, path, headers))
                self.origin = headers["Origin"]
            def getresponse(self):
                return Response(self.origin)
            def close(self):
                pass
        with mock.patch.object(status.http.client, "HTTPConnection", Connection):
            status.verify_origins(18787, ["app://obsidian.md"])
            self.assertEqual(len(seen), 2)
            self.assertTrue(all(item[0:4] == ("127.0.0.1", 18787, "OPTIONS", "/readyz") for item in seen))
            self.assertTrue(all("Authorization" not in item[4] for item in seen))
            self.assertTrue(seen[1][4]["Origin"].endswith(".invalid"))
            with self.assertRaisesRegex(RuntimeError, "no acepta"):
                status.verify_origins(18787, ["https://not-configured.example"])
        class Permissive(Connection):
            def getresponse(self):
                result = Response(self.origin)
                result.status, result.origin = 204, self.origin
                return result
        with mock.patch.object(status.http.client, "HTTPConnection", Permissive):
            with self.assertRaisesRegex(RuntimeError, "no rechazó"):
                status.verify_origins(18787, [])

    def test_status_rejects_stopped_service_without_reading_credentials(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp) / "private"
            private.mkdir()
            (private / "deployment.json").write_text("{}")
            args = ["status-lan.py", "--private-dir", str(private)]
            with mock.patch.object(status.sys, "argv", args), mock.patch.object(status.sys, "platform", "linux"), mock.patch.object(status.deploy.os, "getuid", return_value=1000), mock.patch.object(status.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(status.deploy, "verify_local_docker"), mock.patch.object(status.deploy, "prepare", return_value={}), mock.patch.object(status.deploy, "verify_project_owner"), mock.patch.object(status.deploy, "verify_existing_volume"), mock.patch.object(status.deploy, "command", return_value=subprocess.CompletedProcess([], 0, stdout="")), mock.patch.object(status.deploy, "read_owner") as read_owner:
                with self.assertRaisesRegex(RuntimeError, "no está en ejecución"):
                    status.main()
                read_owner.assert_not_called()

    def test_backup_directory_rejects_unsafe_permissions_and_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            directory = deploy.backup_directory(private, create=True)
            self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
            directory.chmod(0o755)
            with self.assertRaisesRegex(RuntimeError, "permissions"):
                deploy.backup_directory(private, create=True)
            directory.chmod(0o700)
            directory.rmdir()
            directory.symlink_to(private, target_is_directory=True)
            with self.assertRaisesRegex(RuntimeError, "permissions"):
                deploy.backup_directory(private, create=True)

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

    def test_read_only_prepare_does_not_initialize_missing_deployment(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "private"
            with mock.patch.object(deploy, "assert_project_unoccupied") as check, mock.patch.object(deploy, "command") as command:
                with self.assertRaisesRegex(RuntimeError, "no configuration was created"):
                    deploy.prepare(target, {}, allow_create=False)
                check.assert_not_called()
                command.assert_not_called()
                self.assertFalse(target.exists())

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

    def test_invitation_requires_private_canonical_file_and_preserves_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "invite.jasync-secret.json"
            path.write_text(json.dumps({"code": base64.urlsafe_b64encode(bytes(32)).decode().rstrip("=")}))
            path.chmod(0o600)
            invite.check_invitation(path)
            path.write_text('{"code":"' + "B" * 43 + '"}')
            with self.assertRaisesRegex(RuntimeError, "invalid"):
                invite.check_invitation(path)
            self.assertTrue(path.exists())
            path.write_text('{"code":"' + "A" * 43 + '","code":"' + "A" * 43 + '"}')
            with self.assertRaisesRegex(ValueError, "duplicate"):
                invite.check_invitation(path)

    def test_tls_route_rejects_public_addresses_reserved_ports_and_injection(self):
        with tempfile.TemporaryDirectory() as tmp:
            certificate, key = Path(tmp) / "cert.pem", Path(tmp) / "key.pem"
            certificate.touch(); key.touch()
            args = ("sync.example.test", "192.168.1.20", 18443, 18788, str(certificate), str(key))
            tls.validate(*args)
            rendered = tls.render(*args)
            self.assertIn("listen 192.168.1.20:18443 ssl;", rendered)
            self.assertNotIn("listen 0.0.0.0", rendered)
            for address in ("8.8.8.8", "127.0.0.1", "::1", "192.168.1.20;return 200"):
                with self.assertRaises(ValueError):
                    tls.validate(args[0], address, *args[2:])
            with self.assertRaises(ValueError):
                tls.validate(args[0], args[1], 8443, *args[3:])
            with self.assertRaises(ValueError):
                tls.validate(args[0], args[1], args[2], args[3], str(certificate) + ";bad", str(key))

    def test_certificate_checks_reject_wrong_hostname_or_private_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ca, ca_key, cert, key, csr, wrong, extensions = (root / name for name in ("ca.pem", "ca.key", "server.pem", "server.key", "server.csr", "wrong.key", "ext.cnf"))
            quiet = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "check": True}
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(ca_key), "-out", str(ca), "-days", "2", "-subj", "/CN=Jasync synthetic test CA"], **quiet)
            subprocess.run(["openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key), "-out", str(csr), "-subj", "/CN=sync.example.test"], **quiet)
            extensions.write_text("subjectAltName=DNS:sync.example.test\n")
            subprocess.run(["openssl", "x509", "-req", "-in", str(csr), "-CA", str(ca), "-CAkey", str(ca_key), "-CAcreateserial", "-out", str(cert), "-days", "2", "-extfile", str(extensions)], **quiet)
            subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", str(wrong)], **quiet)
            actual = subprocess.run
            def use_test_ca(command, **kwargs):
                if command[:2] == ["openssl", "verify"]:
                    command = command[:2] + ["-CAfile", str(ca)] + command[2:]
                return actual(command, **kwargs)
            with mock.patch.object(tls.subprocess, "run", side_effect=use_test_ca):
                tls.verify_certificate("sync.example.test", str(cert), str(key))
                with self.assertRaisesRegex(RuntimeError, "hostname verification failed"):
                    tls.verify_certificate("wrong.example.test", str(cert), str(key))
                with self.assertRaisesRegex(RuntimeError, "key verification failed"):
                    tls.verify_certificate("sync.example.test", str(cert), str(wrong))

    def test_enabling_tls_refuses_uninitialized_deployment_before_sudo(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = ["enable-lan-tls.py", "--private-dir", str(Path(tmp) / "missing"), "--address", "192.168.1.20", "--port", "18443", "--certificate", "/test/cert.pem", "--key", "/test/key.pem"]
            with mock.patch.object(enable_tls.sys, "platform", "linux"), mock.patch.object(enable_tls.sys, "argv", args), mock.patch.object(enable_tls.os, "getuid", return_value=1001), mock.patch.object(enable_tls.deploy, "deployment_lock", return_value=nullcontext()), mock.patch.object(enable_tls.deploy, "command") as command:
                with self.assertRaisesRegex(RuntimeError, "not initialized"):
                    enable_tls.main()
                command.assert_not_called()

    def test_certificate_validation_requires_the_intermediate_chain(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ca, ca_key, intermediate, intermediate_key, intermediate_csr, leaf, leaf_key, leaf_csr, fullchain, ca_ext, leaf_ext = (root / name for name in ("ca.pem", "ca.key", "intermediate.pem", "intermediate.key", "intermediate.csr", "leaf.pem", "leaf.key", "leaf.csr", "fullchain.pem", "ca.ext", "leaf.ext"))
            quiet = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "check": True}
            ca_ext.write_text("basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n")
            leaf_ext.write_text("basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:sync.example.test\nextendedKeyUsage=serverAuth\n")
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(ca_key), "-out", str(ca), "-days", "2", "-subj", "/CN=Synthetic root"], **quiet)
            subprocess.run(["openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", str(intermediate_key), "-out", str(intermediate_csr), "-subj", "/CN=Synthetic intermediate"], **quiet)
            subprocess.run(["openssl", "x509", "-req", "-in", str(intermediate_csr), "-CA", str(ca), "-CAkey", str(ca_key), "-CAcreateserial", "-out", str(intermediate), "-days", "2", "-extfile", str(ca_ext)], **quiet)
            subprocess.run(["openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", str(leaf_key), "-out", str(leaf_csr), "-subj", "/CN=sync.example.test"], **quiet)
            subprocess.run(["openssl", "x509", "-req", "-in", str(leaf_csr), "-CA", str(intermediate), "-CAkey", str(intermediate_key), "-CAcreateserial", "-out", str(leaf), "-days", "2", "-extfile", str(leaf_ext)], **quiet)
            fullchain.write_bytes(leaf.read_bytes() + intermediate.read_bytes())
            actual = subprocess.run
            def use_test_ca(command, **kwargs):
                if command[:2] == ["openssl", "verify"]:
                    command = command[:2] + ["-CAfile", str(ca)] + command[2:]
                return actual(command, **kwargs)
            with mock.patch.object(tls.subprocess, "run", side_effect=use_test_ca):
                tls.verify_certificate("sync.example.test", str(fullchain), str(leaf_key))
                with self.assertRaisesRegex(RuntimeError, "chain verification failed"):
                    tls.verify_certificate("sync.example.test", str(leaf), str(leaf_key))

    def test_expiry_error_is_reported_before_chain_error(self):
        def result(command, **kwargs):
            failed = "-checkend" in command or command[:2] == ["openssl", "verify"]
            return subprocess.CompletedProcess(command, 1 if failed else 0, stdout=b"synthetic", stderr=b"private details")
        with mock.patch.object(tls.subprocess, "run", side_effect=result):
            with self.assertRaisesRegex(RuntimeError, "expiry or parsing verification failed") as error:
                tls.verify_certificate("sync.example.test", "/test/cert.pem", "/test/key.pem")
            self.assertNotIn("private details", str(error.exception))

    def test_tls_rejects_a_caller_supplied_inherited_lock(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(enable_tls.deploy.Path, "home", return_value=Path(tmp)), mock.patch.object(enable_tls.sys, "platform", "linux"), mock.patch.object(enable_tls.os, "getuid", return_value=1001):
            args = ["enable-lan-tls.py", "--address", "172.16.0.20", "--port", "18443", "--certificate", "/test/cert.pem", "--key", "/test/key.pem"]
            with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(enable_tls.sys, "argv", args), mock.patch.object(enable_tls, "enable") as enable:
                # Patch the fstat ownership only for this synthetic non-root check.
                with mock.patch.object(enable_tls.os, "getuid", return_value=os.stat(tmp).st_uid):
                    with enable_tls.deploy.deployment_lock() as fd:
                        os.environ["JASYNC_DEPLOY_LOCK_FD"] = str(fd)
                        with self.assertRaisesRegex(RuntimeError, "already running"):
                            enable_tls.main()
                        enable.assert_not_called()


if __name__ == "__main__":
    unittest.main()
