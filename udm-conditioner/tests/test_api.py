"""Every route's status codes through an in-process server, the history, and TLS serving."""
import http.client
import json
import os
import shutil
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest import mock

from mason_udm_conditioner import VERSION, api, shaper as shaper_mod, tc
from mason_udm_conditioner.shaper import Shaper
from tests.fake_tc import A, B, FakeRun, FakeTc, patch_tc

LEASES = os.path.join(os.path.dirname(__file__), "fixtures", "dnsmasq.lease")


class ServerTestCase(unittest.TestCase):
    context = None

    def setUp(self):
        self.tc = FakeTc()
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        patch_tc(self, lambda lines: self.tc.batch(lines), present=("br10",),
                 ifindex=lambda name: None if name == "br20" else 1)
        self.logs = []
        for p in (mock.patch.object(shaper_mod, "log", self.logs.append),
                  mock.patch.object(api, "log", self.logs.append)):
            p.start()
            self.addCleanup(p.stop)
        self.shaper = Shaper(["br10", "br20"], {"br10": "test-a"}, os.path.join(self.dir.name, "shapes.json"))
        self.shaper.init()
        self.app = api.App(self.shaper, LEASES)
        self.server = api.Server(("127.0.0.1", 0), self.app, self.context)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def connection(self):
        return http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)

    def request(self, method, path, body=None, raw=None, headers=None):
        conn = self.connection()
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        conn.request(method, path, body=data, headers={"Content-Type": "application/json", **(headers or {})})
        res = conn.getresponse()
        text = res.read()
        conn.close()
        return res.status, json.loads(text) if res.getheader("Content-Type") == "application/json" else text


class RouteTest(ServerTestCase):
    def test_health(self):
        status, body = self.request("GET", "/v1/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["version"], VERSION)
        self.assertEqual(body["iface"], "br10,br20")
        self.assertEqual(body["interfaces"], body["radios"])
        self.assertEqual([i["name"] for i in body["interfaces"]], ["br10", "br20"])
        self.assertEqual(body["interfaces"][0]["ssid"], "test-a")
        self.assertTrue(body["treeIntact"])
        self.assertEqual((body["activeCount"], body["maxSlots"]), (0, tc.SLOTS))
        self.assertGreaterEqual(body["uptimeMs"], 0)

    def test_post_get_and_delete_shape(self):
        status, body = self.request("POST", "/v1/shape", {"shapes": [{"ip": A, "latencyMs": 100}]})
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        self.assertEqual(body["merge"], False)
        self.assertEqual(body["applied"], [{"ip": A, "slot": 1, "expectedRttDeltaMs": 200,
                                            "down": {"latencyMs": 100, "jitterMs": 0, "mbit": None, "lossPct": 0},
                                            "up": {"latencyMs": 100, "jitterMs": 0, "mbit": None, "lossPct": 0}}])
        self.assertEqual(body["commandCount"], 8)
        self.assertEqual(body["warnings"], [])
        self.assertEqual(self.tc.down(A), (tc.UNCAPPED_KBIT, "delay 100ms limit 200000"))

        status, body = self.request("POST", "/v1/shape/", {"merge": True, "shapes": [{"ip": B, "mbit": 2}]})
        self.assertEqual((status, body["merge"], len(body["applied"])), (200, True, 2))

        # A batch tc refuses gets 500, and nothing changes.
        self.tc.stderr = "Error: Exclusivity flag on, cannot modify.\n"
        with mock.patch.object(tc, "build_baseline", lambda ifaces: setattr(self, "tc", FakeTc())):
            status, body = self.request("POST", "/v1/shape", {"merge": True, "shapes": [{"ip": B}]})
        self.assertEqual(status, 500)
        self.assertEqual(body, {"ok": False, "error": "tc refused the change, so nothing was changed: "
                                                      "Error: Exclusivity flag on, cannot modify."})
        self.assertEqual(sorted(a["ip"] for a in self.shaper.list()), [A, B])
        self.assertEqual(self.tc.down(B)[0], 2000)

        status, body = self.request("GET", "/v1/shape")
        self.assertEqual(status, 200)
        self.assertEqual(sorted(s["ip"] for s in body["shapes"]), [A, B])
        self.assertTrue(all("appliedAtMs" in s for s in body["shapes"]))

        status, body = self.request("DELETE", "/v1/shape")
        self.assertEqual(status, 200)
        self.assertEqual(body["cleared"], [A, B])
        self.assertEqual(self.tc.filters, {})

    def test_bad_requests_get_400(self):
        cases = [
            ({"shapes": [{"ip": A, "latency": 5}]}, 'Unknown field "latency"'),
            ({"shape": []}, '{"shapes": [...]}'),
            ({"shapes": [{"ip": "10.0.0.300"}]}, "Invalid IPv4"),
            ({"shapes": [{"ip": A, "mbit": -1}]}, ">= 0 for mbit"),
        ]
        for req, error in cases:
            status, body = self.request("POST", "/v1/shape", req)
            self.assertEqual(status, 400, req)
            self.assertEqual(body["ok"], False)
            self.assertIn(error, body["error"])
        status, body = self.request("POST", "/v1/shape", raw=b"{not json")
        self.assertEqual(status, 400)
        self.assertIn("Invalid JSON", body["error"])
        status, body = self.request("POST", "/v1/shape", raw=b"\xff\xfe")
        self.assertEqual(status, 400)
        status, body = self.request("POST", "/v1/shape", raw=b"")
        self.assertEqual(status, 400)  # an empty body has no shapes array
        self.assertEqual(self.shaper.list(), [])

    def test_unknown_routes_get_404(self):
        for method, path in (("GET", "/v1/nope"), ("GET", "/v1/reset"), ("POST", "/v1/health"),
                             ("DELETE", "/v1/devices"), ("GET", "/")):
            status, body = self.request(method, path, {} if method != "GET" else None)
            self.assertEqual(status, 404, (method, path))
            self.assertEqual(body["error"], f"No route {method} {path.rstrip('/') or '/'}")

    def test_failures_get_500(self):
        with mock.patch.object(tc, "build_baseline", side_effect=RuntimeError("Failed to build shaping tree: x")):
            status, body = self.request("POST", "/v1/reset")
        self.assertEqual(status, 500)
        self.assertEqual(body, {"ok": False, "error": "Failed to build shaping tree: x"})
        with mock.patch.object(tc, "tc_batch", side_effect=OSError("tc: not found")):
            status, body = self.request("POST", "/v1/shape", {"shapes": [{"ip": A, "mbit": 1}]})
        self.assertEqual(status, 500)
        self.assertEqual(body["error"], "tc: not found")
        with mock.patch.object(tc, "class_stats", side_effect=RuntimeError("boom")):
            status, _body = self.request("GET", "/v1/stats")
        self.assertEqual(status, 500)

    def test_reset(self):
        self.request("POST", "/v1/shape", {"shapes": [{"ip": A, "mbit": 1}]})
        status, body = self.request("POST", "/v1/reset")
        self.assertEqual((status, body), (200, {"ok": True, "rebuilt": True}))
        self.assertEqual(self.shaper.list(), [])

    def test_devices(self):
        run = FakeRun({"ip -4 neigh show dev br10": (0, "192.0.2.10 lladdr aa:bb:cc:00:00:01 REACHABLE\n", "")})
        with mock.patch.object(tc, "run", run):
            status, body = self.request("GET", "/v1/devices")
        self.assertEqual(status, 200)
        self.assertEqual(body["iface"], "br10,br20")
        self.assertEqual(body["count"], 1)
        self.assertEqual(body["devices"][0]["ssid"], "test-a")
        self.assertEqual(body["devices"][0]["hostname"], "Pixel-8")

    def test_stats(self):
        with mock.patch.object(tc, "class_stats", lambda: {"down": "d", "up": "u"}):
            status, body = self.request("GET", "/v1/stats")
        self.assertEqual((status, body), (200, {"shapes": [], "raw": {"down": "d", "up": "u"}}))

    def test_unsupported_method_is_refused_by_the_server(self):
        status, _body = self.request("PUT", "/v1/shape", {})
        self.assertEqual(status, 501)


class HistoryTest(ServerTestCase):
    def test_changes_are_recorded_newest_first_and_reads_are_not(self):
        self.request("POST", "/v1/shape", {"merge": True, "shapes": [{"ip": A, "mbit": 1}]})
        self.request("POST", "/v1/shape", {"shapes": [{"ip": A, "bogus": 1}]})
        self.request("POST", "/v1/shape", raw=b"[1]")
        self.request("GET", "/v1/shape")
        self.request("DELETE", "/v1/shape")
        self.request("POST", "/v1/reset")
        status, body = self.request("GET", "/v1/history")
        self.assertEqual(status, 200)
        self.assertEqual(body["count"], 5)
        entries = body["entries"]
        self.assertEqual([(e["method"], e["path"], e["status"]) for e in entries], [
            ("POST", "/v1/reset", 200), ("DELETE", "/v1/shape", 200), ("POST", "/v1/shape", 400),
            ("POST", "/v1/shape", 400), ("POST", "/v1/shape", 200)])
        first = entries[-1]
        self.assertEqual(first["merge"], True)
        self.assertEqual(first["requested"], [{"ip": A, "mbit": 1}])
        self.assertEqual(first["applied"][0]["ip"], A)
        self.assertEqual(first["client"], "127.0.0.1")
        self.assertTrue(first["at"].endswith("Z"))
        self.assertIn("Unknown field", entries[-2]["error"])
        self.assertIsNone(entries[-3]["requested"])  # a body that is not an object
        self.assertEqual(entries[1]["cleared"], [A])
        self.assertEqual(len([line for line in self.logs if line.startswith("shape-call ")]), 5)

    def test_limit(self):
        for _ in range(3):
            self.request("DELETE", "/v1/shape")
        _status, body = self.request("GET", "/v1/history?limit=2")
        self.assertEqual((body["count"], len(body["entries"])), (3, 2))
        _status, body = self.request("GET", "/v1/history?limit=nope")
        self.assertEqual(len(body["entries"]), 3)

    def test_history_keeps_the_last_500(self):
        for n in range(api.HISTORY_MAX + 25):
            self.app.record({"n": n})
        entries, count = self.app.recent(api.HISTORY_MAX)
        self.assertEqual(count, api.HISTORY_MAX)
        self.assertEqual((entries[0]["n"], entries[-1]["n"]), (api.HISTORY_MAX + 24, 25))
        _status, body = self.request("GET", "/v1/history?limit=100000")
        self.assertEqual(len(body["entries"]), api.HISTORY_MAX)


def make_cert(directory):
    cert, key = os.path.join(directory, "cert.pem"), os.path.join(directory, "key.pem")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", key,
                    "-out", cert, "-subj", "/CN=127.0.0.1"], check=True, capture_output=True)
    return cert, key


@unittest.skipUnless(shutil.which("openssl"), "needs openssl to make a certificate")
class TlsTest(ServerTestCase):
    def setUp(self):
        self.certs = tempfile.TemporaryDirectory()
        self.addCleanup(self.certs.cleanup)
        self.cert, key = make_cert(self.certs.name)
        self.context = api.tls_context(self.cert, key)
        super().setUp()

    def connection(self):
        client = ssl.create_default_context(cafile=self.cert)
        client.check_hostname = False
        return http.client.HTTPSConnection("127.0.0.1", self.server.server_address[1], timeout=10, context=client)

    def test_health_over_tls(self):
        status, body = self.request("GET", "/v1/health")
        self.assertEqual((status, body["ok"]), (200, True))

    def test_a_plain_http_client_is_dropped_and_service_continues(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)
        with self.assertRaises((http.client.HTTPException, OSError)):
            conn.request("GET", "/v1/health")
            conn.getresponse().read()
        conn.close()
        status, _body = self.request("GET", "/v1/health")
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()
