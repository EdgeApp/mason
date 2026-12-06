"""The pairing and signing primitives against vectors.json, the nonce cache, the store, and Auth."""
import json
import os
import re
import stat
import tempfile
import unittest
from unittest import mock

from mason_udm_conditioner import auth
from mason_udm_conditioner.auth import Auth, AuthError, NonceCache, b64, unb64
from mason_udm_conditioner.store import Store

HERE = os.path.dirname(__file__)
CERT = os.path.join(HERE, "fixtures", "cert.pem")
CERT_HASH = "5wT45GbmVUC8SIT6t2yncCneQKHPH9JOv7jV1YH9tzE"  # openssl x509 -outform der | sha256, base64url
KEY = re.compile(r"^masonudm1:[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$")

with open(os.path.join(HERE, "vectors.json")) as f:
    VECTORS = json.load(f)


def pair_body(master_id="master-fingerprint", nonce=None):
    return {"masterId": master_id, "masterNonce": nonce or b64(os.urandom(32))}


def mac_for(a, body):
    secret = unb64(a.store.read(auth.PAIRING)["secret"])
    return auth.pairing_mac(secret, body["masterId"], body["masterNonce"])


def pair(a, master_id="master-fingerprint"):
    """Pair `a` as a master would, and return the root key the master derives."""
    a.ensure_key()
    body = pair_body(master_id)
    secret = unb64(a.store.read(auth.PAIRING)["secret"])
    r = a.pair(body, mac_for(a, body))
    root = auth.root_key(secret, body["masterNonce"], r["conditionerNonce"])
    assert r["proof"] == auth.proof(root, body["masterNonce"], r["conditionerNonce"])
    return root


def signed_headers(key, key_id, method, path, body=b"", time_ms=None, nonce=None, clock=None):
    time_ms = str(time_ms if time_ms is not None else int((clock or auth.time.time)() * 1000))
    nonce = nonce or b64(os.urandom(16))
    return {auth.HEADER_KEY: key_id, auth.HEADER_TIME: time_ms, auth.HEADER_NONCE: nonce,
            auth.HEADER_SIGNATURE: auth.signature(key, method, path, time_ms, nonce, body)}


class VectorTest(unittest.TestCase):
    def test_hkdf(self):
        for v in VECTORS["hkdf"]:
            self.assertEqual(b64(auth.hkdf(unb64(v["ikm"]), unb64(v["salt"]), unb64(v["info"]), v["length"])),
                             v["okm"], v["comment"])

    def test_pairing_mac_root_key_and_proof(self):
        p = VECTORS["pairing"]
        secret = unb64(p["secret"])
        self.assertEqual(p["key"], f"masonudm1:{p['certHash']}.{p['secret']}")
        self.assertRegex(p["key"], KEY)
        self.assertEqual(auth.pairing_mac(secret, p["masterId"], p["masterNonce"]), p["pairingMac"])
        root = auth.root_key(secret, p["masterNonce"], p["conditionerNonce"])
        self.assertEqual(b64(root), p["rootKey"])
        self.assertEqual(auth.proof(root, p["masterNonce"], p["conditionerNonce"]), p["proof"])

    def test_node_keys(self):
        root = unb64(VECTORS["pairing"]["rootKey"])
        for v in VECTORS["nodeKeys"]:
            self.assertEqual(b64(auth.node_key(root, v["keyId"])), v["key"])

    def test_request_signatures(self):
        for v in VECTORS["requests"]:
            body = v["body"].encode()
            self.assertEqual(auth.canonical(v["method"], v["path"], v["time"], v["nonce"], body), v["canonical"])
            self.assertEqual(auth.signature(unb64(v["key"]), v["method"], v["path"], v["time"], v["nonce"], body),
                             v["signature"])

    def test_base64url(self):
        self.assertEqual(unb64(b64(b"\xfb\xff")), b"\xfb\xff")
        for bad in ("a+b/", "abcde", 7, None):
            with self.assertRaisesRegex(ValueError, "base64url"):
                unb64(bad, "x")

    def test_cert_hash(self):
        self.assertEqual(auth.cert_hash(CERT), CERT_HASH)


class NonceCacheTest(unittest.TestCase):
    def test_a_nonce_is_refused_until_it_ages_out(self):
        now = [1000.0]
        cache = NonceCache(window=120, limit=10, clock=lambda: now[0])
        self.assertTrue(cache.add("a"))
        self.assertFalse(cache.add("a"))
        now[0] += 119
        self.assertFalse(cache.add("a"))
        self.assertTrue(cache.add("b"))
        now[0] += 1
        self.assertTrue(cache.add("c"))  # pruning drops a, now 120 s old
        self.assertEqual(list(cache.seen), ["b", "c"])
        self.assertTrue(cache.add("a"))

    def test_the_cache_stays_bounded(self):
        now = [0.0]
        cache = NonceCache(window=120, limit=3, clock=lambda: now[0])
        for n in "abc":
            cache.add(n)
        with self.assertRaises(AuthError) as refused:
            cache.add("d")
        self.assertEqual(refused.exception.status, 503)
        self.assertEqual(len(cache), 3)
        now[0] = 121
        self.assertTrue(cache.add("d"))
        self.assertEqual(len(cache), 1)


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.store = Store(os.path.join(self.dir.name, "state"))

    def mode(self, path):
        return stat.S_IMODE(os.stat(path).st_mode)

    def test_files_are_0600_in_a_0700_directory(self):
        old = os.umask(0)
        try:
            self.store.write("x.json", {"a": 1})
        finally:
            os.umask(old)
        self.assertEqual(self.mode(self.store.path("x.json")), 0o600)
        self.assertEqual(self.mode(self.store.directory), 0o700)
        self.assertEqual(self.store.read("x.json"), {"a": 1})
        self.store.write("x.json", {"a": 2})
        self.assertEqual(self.store.read("x.json"), {"a": 2})
        self.assertEqual(os.listdir(self.store.directory), ["x.json"])

    def test_missing_and_bad_files(self):
        self.assertIsNone(self.store.read("none.json"))
        self.store.delete("none.json")
        os.makedirs(self.store.directory)
        with open(self.store.path("bad.json"), "w") as f:
            f.write("{nope")
        with self.assertRaisesRegex(ValueError, "not valid JSON"):
            self.store.read("bad.json")
        with open(self.store.path("list.json"), "w") as f:
            f.write("[]")
        with self.assertRaisesRegex(ValueError, "JSON object"):
            self.store.read("list.json")

    def test_a_failed_write_leaves_the_old_file_and_no_temporary(self):
        self.store.write("x.json", {"a": 1})
        with mock.patch.object(json, "dump", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full"):
                self.store.write("x.json", {"a": 2})
        self.assertEqual(self.store.read("x.json"), {"a": 1})
        self.assertEqual(os.listdir(self.store.directory), ["x.json"])
        with mock.patch.object(os, "fdopen", side_effect=OSError("no fd")):
            with self.assertRaisesRegex(OSError, "no fd"):
                self.store.write("y.json", {})
        self.assertEqual(os.listdir(self.store.directory), ["x.json"])


class AuthTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.now = [1_764_979_200.0]
        self.auth = Auth(os.path.join(self.dir.name, "state"), CERT, clock=lambda: self.now[0])

    def test_the_key_is_made_once_and_names_the_certificate(self):
        key = self.auth.ensure_key()
        self.assertRegex(key, KEY)
        self.assertTrue(key.startswith(f"masonudm1:{CERT_HASH}."))
        self.assertEqual(self.auth.ensure_key(), key)
        self.assertEqual(self.auth.store.read(auth.PAIRING)["createdAt"], "2025-12-06T00:00:00Z")

    def test_a_good_mac_pairs_and_spends_the_key(self):
        root = pair(self.auth)
        paired = self.auth.paired()
        self.assertEqual(paired, {"masterId": "master-fingerprint", "rootKey": b64(root),
                                  "pairedAt": "2025-12-06T00:00:00Z", "allowedKeys": []})
        self.assertIsNone(self.auth.store.read(auth.PAIRING))
        self.assertIsNone(self.auth.ensure_key())

    def test_a_bad_or_missing_mac_gets_401_and_leaves_the_key(self):
        key = self.auth.ensure_key()
        body = pair_body()
        for header in (None, "", "x" * 43, mac_for(self.auth, pair_body())):
            with self.assertRaises(AuthError) as refused:
                self.auth.pair(body, header)
            self.assertEqual(refused.exception.status, 401)
        self.assertIsNone(self.auth.paired())
        self.assertEqual(self.auth.ensure_key(), key)

    def test_a_second_pair_gets_409(self):
        pair(self.auth, "first")
        with self.assertRaises(AuthError) as refused:
            self.auth.pair(pair_body(), "anything")
        self.assertEqual(refused.exception.status, 409)
        self.assertIn("Already paired to first", refused.exception.reason)

    def test_pairing_without_a_key_gets_401(self):
        with self.assertRaises(AuthError) as refused:
            self.auth.pair(pair_body(), "x")
        self.assertEqual(refused.exception.status, 401)
        self.assertIn("pairing-key", refused.exception.reason)

    def test_bad_pair_requests(self):
        for body, error in (([], "masterId"), ({"masterId": "m", "masterNonce": b64(bytes(32)), "x": 1}, "Unknown"),
                            ({"masterNonce": b64(bytes(32))}, "masterId"), ({"masterId": "a\nb"}, "masterId"),
                            ({"masterId": "m", "masterNonce": b64(bytes(16))}, "32 bytes"),
                            ({"masterId": "m", "masterNonce": "+"}, "base64url")):
            with self.assertRaisesRegex(ValueError, error):
                self.auth.pair(body, "x")

    def test_new_key_replaces_the_pairing_and_clears_the_node_keys(self):
        pair(self.auth)
        self.auth.set_keys(["node-a"])
        key = self.auth.new_key()
        self.assertRegex(key, KEY)
        self.assertIsNone(self.auth.paired())
        self.assertEqual(self.auth.ensure_key(), key)
        root = pair(self.auth, "second")
        self.assertEqual(self.auth.paired()["allowedKeys"], [])
        self.assertEqual(self.auth.paired()["rootKey"], b64(root))

    def test_key_ids(self):
        self.assertEqual(auth.as_key_ids({"keyIds": ["a", "b", "a"]}), ["a", "b"])
        for body, error in (({}, "keyIds"), ({"keyIds": "a"}, "keyIds"), ({"keyIds": [], "x": 1}, "Unknown"),
                            ({"keyIds": [""]}, "fingerprint"), ({"keyIds": ["master"]}, "fingerprint"),
                            ({"keyIds": [3]}, "fingerprint"), ({"keyIds": ["a\tb"]}, "fingerprint"),
                            ({"keyIds": ["x" * 257]}, "fingerprint")):
            with self.assertRaisesRegex(ValueError, error):
                auth.as_key_ids(body)
        with self.assertRaises(AuthError) as refused:
            self.auth.set_keys(["a"])
        self.assertEqual((refused.exception.status, refused.exception.reason), (403, "not paired"))

    def verify(self, headers, method="GET", path="/v1/shape", body=b""):
        return self.auth.verify(method, path, headers, body, self.auth.paired())

    def refused(self, headers, reason, **kw):
        with self.assertRaises(AuthError) as refused:
            self.verify(headers, **kw)
        self.assertEqual(refused.exception.status, 401)
        self.assertIn(reason, refused.exception.reason)

    def test_signed_requests(self):
        root = pair(self.auth)
        clock = lambda: self.now[0]  # noqa: E731
        good = signed_headers(root, "master", "GET", "/v1/shape", clock=clock)
        self.assertEqual(self.verify(good), "master")
        self.refused(good, "Nonce already used")
        for name in auth.SIGNED_HEADERS:
            headers = signed_headers(root, "master", "GET", "/v1/shape", clock=clock)
            del headers[name]
            self.refused(headers, f"Missing {name}")
        self.refused(signed_headers(root, "master", "GET", "/v1/shape", time_ms="soon"), "Unix milliseconds")
        self.refused(signed_headers(root, "master", "GET", "/v1/shape", nonce="no/slash", clock=clock), "base64url")
        self.refused(signed_headers(root, "master", "GET", "/v1/shape", nonce="a" * 65, clock=clock), "base64url")
        for offset in (-61_000, 61_000):
            stale = signed_headers(root, "master", "GET", "/v1/shape", time_ms=int(self.now[0] * 1000) + offset)
            self.refused(stale, "more than 60 s")
        edge = signed_headers(root, "master", "GET", "/v1/shape", time_ms=int(self.now[0] * 1000) - 60_000)
        self.assertEqual(self.verify(edge), "master")
        for kw in ({"method": "DELETE"}, {"path": "/v1/shape?x=1"}, {"body": b"{}"}):
            self.refused(signed_headers(root, "master", "GET", "/v1/shape", clock=clock), "Signature", **kw)
        self.refused(signed_headers(b"k" * 32, "master", "GET", "/v1/shape", clock=clock), "Signature")

    def test_a_node_key_works_only_as_its_own_key_id_and_only_while_allowed(self):
        root = pair(self.auth)
        clock = lambda: self.now[0]  # noqa: E731
        key_a, key_b = auth.node_key(root, "node-a"), auth.node_key(root, "node-b")
        self.refused(signed_headers(key_a, "node-a", "GET", "/v1/shape", clock=clock), "key not allowed")
        self.auth.set_keys(["node-a", "node-b"])
        self.assertEqual(self.verify(signed_headers(key_a, "node-a", "GET", "/v1/shape", clock=clock)), "node-a")
        self.refused(signed_headers(key_a, "node-b", "GET", "/v1/shape", clock=clock), "Signature")
        self.refused(signed_headers(root, "node-a", "GET", "/v1/shape", clock=clock), "Signature")
        self.refused(signed_headers(key_a, "master", "GET", "/v1/shape", clock=clock), "Signature")
        self.auth.set_keys(["node-b"])
        self.refused(signed_headers(key_a, "node-a", "GET", "/v1/shape", clock=clock), "key not allowed")
        self.assertEqual(self.verify(signed_headers(key_b, "node-b", "GET", "/v1/shape", clock=clock)), "node-b")

    def test_the_allowlist_survives_a_restart(self):
        pair(self.auth)
        self.auth.set_keys(["node-a"])
        again = Auth(self.auth.store.directory, CERT)
        self.assertEqual(again.paired()["allowedKeys"], ["node-a"])

    def test_an_unchanged_allowlist_is_not_written_again(self):
        pair(self.auth)
        self.auth.set_keys(["node-a"])
        writes = []
        real = self.auth.store.write
        self.auth.store.write = lambda name, data: (writes.append(name), real(name, data))
        self.assertEqual(self.auth.set_keys(["node-a"]), ["node-a"])
        self.assertEqual(writes, [])
        self.auth.set_keys(["node-a", "node-b"])
        self.assertEqual(len(writes), 1)
        self.assertEqual(self.auth.paired()["allowedKeys"], ["node-a", "node-b"])


if __name__ == "__main__":
    unittest.main()
