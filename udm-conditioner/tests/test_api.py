"""Every route's status codes through an in-process server, the history, and TLS serving."""
import http.client
import json
import os
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

from mason_udm_conditioner import VERSION, api, auth as auth_mod, shaper as shaper_mod, tc
from mason_udm_conditioner.auth import Auth
from mason_udm_conditioner.shaper import Shaper
from tests.fake_tc import A, B, FakeRun, FakeTc, patch_tc
from tests.test_auth import CERT, mac_for, pair, pair_body, signed_headers

LEASES = os.path.join(os.path.dirname(__file__), "fixtures", "dnsmasq.lease")


class ServerTestCase(unittest.TestCase):
    """A server on a fake tc, paired unless `paired` is False. request() signs with the master key
    unless told otherwise."""
    context = None
    paired = True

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
        self.auth = Auth(os.path.join(self.dir.name, "state"), CERT)
        self.root = pair(self.auth) if self.paired else None
        self.app = api.App(self.shaper, self.auth, LEASES)
        self.server = api.Server(("127.0.0.1", 0), self.app, self.context)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def connection(self):
        return http.client.HTTPConnection("127.0.0.1", self.server.server_address[1], timeout=10)

    def request(self, method, path, body=None, raw=None, headers=None, key_id="master", key=None, signed=True,
                sign_as=None):
        """`sign_as` is the (method, path, body) the signature covers, when it should differ."""
        conn = self.connection()
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        all_headers = {"Content-Type": "application/json"}
        if signed and self.root is not None:
            if key is None:
                key = self.root if key_id == "master" else auth_mod.node_key(self.root, key_id)
            s_method, s_path, s_body = sign_as or (method, path, data or b"")
            all_headers.update(signed_headers(key, key_id, s_method, s_path, s_body))
        all_headers.update(headers or {})
        conn.request(method, path, body=data, headers=all_headers)
        res = conn.getresponse()
        text = res.read()
        conn.close()
        return res.status, json.loads(text) if res.getheader("Content-Type") == "application/json" else text


class RouteTest(ServerTestCase):
    def test_health(self):
        status, body = self.request("GET", "/v1/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["version"], VERSION)
        self.assertEqual(body["paired"], True)
        self.assertEqual(body["pairedAt"], self.auth.paired()["pairedAt"])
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
                             ("DELETE", "/v1/devices"), ("GET", "/"), ("PUT", "/v1/shape"), ("GET", "/v1/keys")):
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
        status, _body = self.request("PATCH", "/v1/shape", {})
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
        self.assertEqual(first["keyId"], "master")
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

class UnpairedTest(ServerTestCase):
    paired = False

    def pair_request(self, body, mac):
        return self.request("POST", "/v1/pair", body, headers={} if mac is None else {"X-Mason-Pairing": mac})

    def test_only_health_and_pair_answer(self):
        status, body = self.request("GET", "/v1/health")
        self.assertEqual((status, body), (200, {"ok": True, "version": VERSION, "paired": False}))
        for method, path in (("GET", "/v1/shape"), ("POST", "/v1/shape"), ("DELETE", "/v1/shape"),
                             ("POST", "/v1/reset"), ("GET", "/v1/devices"), ("GET", "/v1/stats"),
                             ("GET", "/v1/history"), ("POST", "/v1/unpair"), ("PUT", "/v1/keys"), ("GET", "/v1/x")):
            status, body = self.request(method, path, {} if method != "GET" else None)
            self.assertEqual((status, body), (403, {"ok": False, "error": "not paired"}), (method, path))
        self.assertEqual(self.app.recent(10), ([], 0))

    def test_pairing_over_http(self):
        key = self.auth.ensure_key()
        body = pair_body("master-x")
        status, r = self.pair_request(body, None)
        self.assertEqual((status, r["ok"]), (401, False))
        status, r = self.pair_request(body, mac_for(self.auth, pair_body()))
        self.assertEqual(status, 401)
        self.assertIn("does not match", r["error"])
        status, r = self.pair_request({"masterId": "m"}, "x")
        self.assertEqual(status, 400)
        status, r = self.request("POST", "/v1/pair", raw=b"{nope", headers={"X-Mason-Pairing": "x"})
        self.assertEqual(status, 400)
        self.assertEqual(self.auth.ensure_key(), key)
        self.assertEqual(self.app.recent(10), ([], 0))  # refused pairings are not recorded

        secret = auth_mod.unb64(self.auth.store.read(auth_mod.PAIRING)["secret"])
        status, r = self.pair_request(body, mac_for(self.auth, body))
        self.assertEqual(status, 200)
        self.assertEqual(set(r), {"ok", "conditionerNonce", "proof", "version", "interfaces"})
        self.assertEqual(r["version"], VERSION)
        self.assertEqual([i["name"] for i in r["interfaces"]], ["br10", "br20"])
        root = auth_mod.root_key(secret, body["masterNonce"], r["conditionerNonce"])
        self.assertEqual(r["proof"], auth_mod.proof(root, body["masterNonce"], r["conditionerNonce"]))
        self.assertNotIn(auth_mod.b64(root), json.dumps(r))
        self.assertIsNone(self.auth.store.read(auth_mod.PAIRING))
        self.assertIn("paired to master-x", self.logs)
        [entry], _count = self.app.recent(10)
        self.assertEqual((entry["path"], entry["status"], entry["keyId"]), ("/v1/pair", 200, None))

        status, r = self.pair_request(pair_body(), mac_for_secret(secret, pair_body()))
        self.assertEqual(status, 409)
        self.assertIn("Already paired to master-x", r["error"])
        self.root = root
        status, r = self.request("GET", "/v1/shape")
        self.assertEqual((status, r), (200, {"shapes": []}))

    def test_pairing_with_no_key_made(self):
        status, r = self.pair_request(pair_body(), "x")
        self.assertEqual(status, 401)
        self.assertIn("pairing-key", r["error"])


def mac_for_secret(secret, body):
    return auth_mod.pairing_mac(secret, body["masterId"], body["masterNonce"])


class SignatureTest(ServerTestCase):
    def refused(self, status, body, code, reason):
        self.assertEqual(status, code, body)
        self.assertEqual(body["ok"], False)
        self.assertIn(reason, body["error"])

    def test_unsigned_requests_get_401(self):
        for method, path in (("GET", "/v1/shape"), ("POST", "/v1/shape"), ("POST", "/v1/reset"),
                             ("GET", "/v1/nope"), ("PUT", "/v1/keys")):
            status, body = self.request(method, path, {} if method != "GET" else None, signed=False)
            self.refused(status, body, 401, "Missing X-Mason-Key")
        self.assertEqual(self.app.recent(10), ([], 0))  # refused calls are not recorded

    def test_altered_requests_get_401(self):
        shape = {"shapes": [{"ip": A, "mbit": 1}]}
        other = json.dumps({"shapes": [{"ip": B, "mbit": 1}]}).encode()
        cases = [("POST", "/v1/shape", shape, ("POST", "/v1/shape", other)),
                 ("GET", "/v1/history?limit=2", None, ("GET", "/v1/history?limit=3", b"")),
                 ("GET", "/v1/history?limit=2", None, ("GET", "/v1/history", b"")),
                 ("GET", "/v1/shape", None, ("DELETE", "/v1/shape", b""))]
        for method, path, body, sign_as in cases:
            status, r = self.request(method, path, body, sign_as=sign_as)
            self.refused(status, r, 401, "Signature does not match")
        self.assertEqual(self.shaper.list(), [])

    def test_stale_and_replayed_requests_get_401(self):
        now = int(time.time() * 1000)
        for offset in (-61_000, 61_000, -120_000):
            headers = signed_headers(self.root, "master", "GET", "/v1/shape", time_ms=now + offset)
            status, r = self.request("GET", "/v1/shape", signed=False, headers=headers)
            self.refused(status, r, 401, "more than 60 s")
        headers = signed_headers(self.root, "master", "GET", "/v1/shape")
        status, _r = self.request("GET", "/v1/shape", signed=False, headers=headers)
        self.assertEqual(status, 200)
        status, r = self.request("GET", "/v1/shape", signed=False, headers=headers)
        self.refused(status, r, 401, "Nonce already used")

    def test_health_unsigned_is_the_subset_and_signed_is_everything(self):
        status, body = self.request("GET", "/v1/health", signed=False)
        self.assertEqual((status, body), (200, {"ok": True, "version": VERSION, "paired": True}))
        status, body = self.request("GET", "/v1/health")
        self.assertEqual(status, 200)
        self.assertIn("treeIntact", body)
        status, body = self.request("GET", "/v1/health", key=b"k" * 32)
        self.refused(status, body, 401, "Signature")

    def test_node_keys_and_the_allowlist(self):
        status, body = self.request("GET", "/v1/shape", key_id="node-a")
        self.refused(status, body, 401, "key not allowed")
        status, body = self.request("PUT", "/v1/keys", {"keyIds": ["node-a", "node-b"]})
        self.assertEqual((status, body), (200, {"keyIds": ["node-a", "node-b"]}))
        status, body = self.request("POST", "/v1/shape", {"merge": True, "shapes": [{"ip": A, "mbit": 1}]},
                                    key_id="node-a")
        self.assertEqual(status, 200)
        status, body = self.request("GET", "/v1/shape", key_id="node-b",
                                    key=auth_mod.node_key(self.root, "node-a"))
        self.refused(status, body, 401, "Signature")
        for method, path, req in (("PUT", "/v1/keys", {"keyIds": []}), ("POST", "/v1/unpair", None)):
            status, body = self.request(method, path, req, key_id="node-a")
            self.refused(status, body, 403, "takes the master key")
        status, body = self.request("PUT", "/v1/keys", {"keyIds": ["node-b"]})
        self.assertEqual(status, 200)
        status, body = self.request("GET", "/v1/shape", key_id="node-a")
        self.refused(status, body, 401, "key not allowed")
        status, body = self.request("GET", "/v1/shape", key_id="node-b")
        self.assertEqual(status, 200)
        status, body = self.request("PUT", "/v1/keys", {"keyIds": "node-b"})
        self.assertEqual(status, 400)
        entries, _count = self.app.recent(10)
        self.assertEqual([(e["method"], e["path"], e["keyId"], e["status"]) for e in entries], [
            ("PUT", "/v1/keys", "master", 400), ("PUT", "/v1/keys", "master", 200),
            ("POST", "/v1/unpair", "node-a", 403), ("PUT", "/v1/keys", "node-a", 403),
            ("POST", "/v1/shape", "node-a", 200), ("PUT", "/v1/keys", "master", 200)])


    def test_a_node_key_never_clears_another_nodes_shapes(self):
        status, _body = self.request("PUT", "/v1/keys", {"keyIds": ["node-a"]})
        self.assertEqual(status, 200)
        status, _body = self.request("POST", "/v1/shape", {"merge": True, "shapes": [{"ip": A, "mbit": 1}]})
        self.assertEqual(status, 200)
        for method, path, req in (("DELETE", "/v1/shape", None), ("POST", "/v1/reset", None),
                                  ("POST", "/v1/shape", {"shapes": []}),
                                  ("POST", "/v1/shape", {"merge": False, "shapes": []})):
            status, body = self.request(method, path, req, key_id="node-a")
            self.refused(status, body, 403, "a node key shapes only with merge")
        status, body = self.request("GET", "/v1/shape", key_id="node-a")
        self.assertEqual((status, [s["ip"] for s in body["shapes"]]), (200, [A]))
        status, _body = self.request("DELETE", "/v1/shape")
        self.assertEqual(status, 200)
    def test_unpair_with_the_master_key(self):
        self.request("PUT", "/v1/keys", {"keyIds": ["node-a"]})
        status, body = self.request("POST", "/v1/unpair")
        self.assertEqual((status, body), (200, {"ok": True, "paired": False}))
        self.assertIsNone(self.auth.paired())
        key = self.auth.ensure_key()
        self.assertIn(f"unpaired; new pairing key: {key}", self.logs)
        status, body = self.request("GET", "/v1/shape")
        self.refused(status, body, 403, "not paired")
        self.root = pair(self.auth)
        self.assertEqual(self.auth.paired()["allowedKeys"], [])
        status, body = self.request("GET", "/v1/shape", key_id="node-a")
        self.refused(status, body, 401, "key not allowed")

    def head_only(self, headers):
        """Send a POST's head but not its body, as a client would before the server refuses it,
        and read the answer; the server closes the connection after it."""
        head = {**signed_headers(self.root, "master", "POST", "/v1/shape"), **headers}
        with socket.create_connection(("127.0.0.1", self.server.server_address[1]), timeout=10) as sock:
            sock.sendall(("POST /v1/shape HTTP/1.1\r\nHost: x\r\n"
                          + "".join(f"{k}: {v}\r\n" for k, v in head.items()) + "\r\n").encode())
            res = http.client.HTTPResponse(sock)
            res.begin()
            body = json.loads(res.read())
            self.assertEqual(sock.recv(1), b"")  # closed: the unread body is never taken for a request
        return res.status, body

    def test_a_body_over_64k_gets_413_and_a_bad_length_400(self):
        status, body = self.head_only({"Content-Length": str(auth_mod.MAX_BODY + 1)})
        self.refused(status, body, 413, "larger than")
        status, body = self.head_only({"Content-Length": "-2"})
        self.refused(status, body, 400, "Content-Length")
        status, body = self.request("POST", "/v1/shape", raw=b"x" * auth_mod.MAX_BODY)
        self.refused(status, body, 400, "Invalid JSON")

    def test_a_chunked_body_gets_411(self):
        status, body = self.head_only({"Transfer-Encoding": "chunked"})
        self.refused(status, body, 411, "Content-Length")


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
