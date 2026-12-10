import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
from urllib.error import HTTPError

script = Path(__file__).resolve().parents[1] / "test-deploy-lan.py"
spec = importlib.util.spec_from_file_location("deploy_pairing_retry_test", script)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PairingRetryTest(unittest.TestCase):
    def test_scoped_pairing_respects_rate_limit_and_reuses_exact_request(self):
        vault = "10000000-0000-4000-8000-000000000001"
        wrong = "10000000-0000-4000-8000-000000000002"
        requests = []
        class Response(io.BytesIO):
            status = 200
        class Opener:
            def open(self, request, timeout):
                requests.append((request.full_url, request.data))
                if len(requests) == 1:
                    raise HTTPError(request.full_url, 401, "unauthorized", {}, None)
                if len(requests) == 2:
                    raise HTTPError(request.full_url, 429, "rate limited", {"Retry-After": "60"}, None)
                body = json.loads(request.data)
                return Response(json.dumps({"vault_id": vault, "device_id": body["device_id"]}).encode())
        with tempfile.TemporaryDirectory() as folder:
            invitation = Path(folder) / "synthetic.json"
            invitation.write_text(json.dumps({"code": "synthetic"}))
            with mock.patch.object(module, "build_opener", return_value=Opener()), mock.patch.object(module.time, "sleep") as sleep:
                result = module.redeem_scoped_invitation(12345, invitation, vault, wrong)
            sleep.assert_called_once_with(60)
            self.assertEqual(result["vault_id"], vault)
            self.assertEqual(len(requests), 4)
            self.assertIn(wrong, requests[0][0])
            self.assertTrue(all(vault in url for url, _ in requests[1:]))
            self.assertEqual(len({body for _, body in requests}), 1)


if __name__ == "__main__":
    unittest.main()
