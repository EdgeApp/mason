"""Pairing with a Mason master, and the HMAC signatures every later request carries.

The pairing key, `masonudm1:<certHash>.<secret>`, is printed on the gateway and pasted into Mason.
`certHash` lets Mason pin this gateway's certificate; `secret` proves Mason holds the printed key.
Pairing derives a root key on both sides from the secret and two nonces, so no key material ever
crosses the wire. After that, each request is signed with the root key (the `master` key) or with
a node key derived from it, and carries a time and a single-use nonce. docs/API.md has the scheme.
"""
import base64
import hashlib
import hmac
import os
import re
import ssl
import threading
import time
from collections import OrderedDict

from .store import Store

KEY_PREFIX = "masonudm1:"
PAIRING = "pairing.json"
PAIRED = "paired.json"
MASTER = "master"

PAIR_LABEL = "mason-udm-pair-v1"
ROOT_INFO = b"mason-udm-root-v1"
PROOF_LABEL = "mason-udm-paired-v1"
NODE_INFO = "mason-udm-node-v1:"
SIGN_LABEL = "mason-udm-v1"
SIGNATURE_VERSION = "v1="

HEADER_KEY = "X-Mason-Key"
HEADER_TIME = "X-Mason-Time"
HEADER_NONCE = "X-Mason-Nonce"
HEADER_SIGNATURE = "X-Mason-Signature"
HEADER_PAIRING = "X-Mason-Pairing"
SIGNED_HEADERS = (HEADER_KEY, HEADER_TIME, HEADER_NONCE, HEADER_SIGNATURE)

MAX_SKEW_MS = 60_000
NONCE_WINDOW_S = 120
NONCE_LIMIT = 10_000
MAX_BODY = 64 * 1024
MAX_ID = 256

B64URL = re.compile(r"^[A-Za-z0-9_-]*$")
DIGITS = re.compile(r"^-?\d{1,16}$")


class AuthError(Exception):
    """A refused request: the status to answer with and why."""

    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status
        self.reason = reason


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64(text, what="value"):
    if not isinstance(text, str) or not B64URL.match(text) or len(text) % 4 == 1:
        raise ValueError(f"Expected {what} to be base64url")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def hkdf(ikm, salt, info, length=32):
    """HKDF-SHA256 (RFC 5869). An empty salt is the hash length of zeros, as HMAC pads it."""
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    okm, block = b"", b""
    for counter in range(1, -(-length // 32) + 1):
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha256).digest()
        okm += block
    return okm[:length]


def mac(key, text):
    return hmac.new(key, text.encode(), hashlib.sha256).digest()


def pairing_mac(secret, master_id, master_nonce):
    """X-Mason-Pairing: proves the caller holds the printed secret."""
    return b64(mac(secret, f"{PAIR_LABEL}\n{master_id}\n{master_nonce}"))


def root_key(secret, master_nonce, conditioner_nonce):
    salt = unb64(master_nonce, "masterNonce") + unb64(conditioner_nonce, "conditionerNonce")
    return hkdf(secret, salt, ROOT_INFO)


def proof(root, master_nonce, conditioner_nonce):
    """The pair response's proof that the conditioner derived the same root key."""
    return b64(mac(root, f"{PROOF_LABEL}\n{master_nonce}\n{conditioner_nonce}"))


def node_key(root, key_id):
    """A node's signing key. The master hands it to the node, so the root key never leaves it."""
    return hkdf(root, b"", (NODE_INFO + key_id).encode())


def canonical(method, path, time_ms, nonce, body):
    digest = hashlib.sha256(body).hexdigest()
    return f"{SIGN_LABEL}\n{method}\n{path}\n{time_ms}\n{nonce}\n{digest}"


def signature(key, method, path, time_ms, nonce, body):
    return SIGNATURE_VERSION + b64(mac(key, canonical(method, path, time_ms, nonce, body)))


def cert_hash(cert_path):
    """base64url SHA-256 of the certificate's DER encoding."""
    with open(cert_path) as f:
        der = ssl.PEM_cert_to_DER_cert(f.read())
    return b64(hashlib.sha256(der).digest())


def same(a, b):
    """Constant-time comparison of two header values, whatever characters they hold."""
    return hmac.compare_digest(a.encode("utf-8", "surrogateescape"), b.encode("utf-8", "surrogateescape"))


def iso(now):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))


class NonceCache:
    """Nonces seen in the last `window` seconds. Requests more than 60 s off are refused by time,
    so a nonce older than 120 s can never be replayed and is dropped. Only nonces of requests whose
    signature verified are kept, so only key holders can fill it."""

    def __init__(self, window=NONCE_WINDOW_S, limit=NONCE_LIMIT, clock=time.monotonic):
        self.window = window
        self.limit = limit
        self.clock = clock
        self.seen = OrderedDict()  # in the order seen, which is the order of their times
        self.lock = threading.Lock()

    def prune(self, now):
        while self.seen and next(iter(self.seen.values())) <= now - self.window:
            self.seen.popitem(last=False)

    def add(self, nonce):
        """Record the nonce; False when it was already seen within the window."""
        with self.lock:
            now = self.clock()
            self.prune(now)
            if nonce in self.seen:
                return False
            if len(self.seen) >= self.limit:
                raise AuthError(503, "Too many signed requests in the last 2 minutes; retry shortly")
            self.seen[nonce] = now
            return True

    def __len__(self):
        return len(self.seen)


def as_key_ids(raw):
    if not isinstance(raw, dict) or not isinstance(raw.get("keyIds"), list):
        raise ValueError('Expected a body of the form {"keyIds": [...]}')
    unknown = [k for k in raw if k != "keyIds"]
    if unknown:
        raise ValueError(f'Unknown field "{unknown[0]}" in the request; expected keyIds')
    ids = []
    for key_id in raw["keyIds"]:
        if not isinstance(key_id, str) or not 0 < len(key_id) <= MAX_ID or key_id == MASTER \
                or not key_id.isprintable():
            raise ValueError(f"Expected each keyId to be a node's identity fingerprint, got {key_id!r}")
        if key_id not in ids:
            ids.append(key_id)
    return ids


def as_pair_request(raw):
    if not isinstance(raw, dict):
        raise ValueError('Expected a body of the form {"masterId": "...", "masterNonce": "..."}')
    unknown = [k for k in raw if k not in ("masterId", "masterNonce")]
    if unknown:
        raise ValueError(f'Unknown field "{unknown[0]}" in the request; expected masterId, masterNonce')
    master_id, nonce = raw.get("masterId"), raw.get("masterNonce")
    if not isinstance(master_id, str) or not 0 < len(master_id) <= MAX_ID or not master_id.isprintable():
        raise ValueError("Expected masterId to be the master's identity fingerprint")
    if len(unb64(nonce, "masterNonce")) != 32:
        raise ValueError("Expected masterNonce to be 32 bytes in base64url")
    return master_id, nonce


class Auth:
    """The pairing state in the store, and request verification against it."""

    def __init__(self, store, cert_path, clock=time.time, nonces=None):
        self.store = store if isinstance(store, Store) else Store(store)
        self.cert_path = cert_path
        self.clock = clock
        self.nonces = nonces or NonceCache()
        self.lock = threading.Lock()
        self._cert_hash = None

    def cert_hash(self):
        if self._cert_hash is None:
            self._cert_hash = cert_hash(self.cert_path)
        return self._cert_hash

    def paired(self):
        """paired.json's {masterId, rootKey, pairedAt, allowedKeys}, or None while unpaired."""
        return self.store.read(PAIRED)

    def key_for(self, pairing):
        return f"{KEY_PREFIX}{self.cert_hash()}.{pairing['secret']}"

    def fresh_pairing(self):
        pairing = {"secret": b64(os.urandom(32)), "createdAt": iso(self.clock())}
        self.store.write(PAIRING, pairing)
        return pairing

    def ensure_key(self):
        """The pairing key, made on first use; None once paired."""
        with self.lock:
            if self.paired() is not None:
                return None
            return self.key_for(self.store.read(PAIRING) or self.fresh_pairing())

    def new_key(self):
        """Forget the master and the node keys, and make a new pairing key."""
        with self.lock:
            self.store.delete(PAIRED)
            return self.key_for(self.fresh_pairing())

    unpair = new_key

    def pair(self, body, pairing_header):
        master_id, master_nonce = as_pair_request(body)
        with self.lock:
            paired = self.paired()
            if paired is not None:
                raise AuthError(409, f"Already paired to {paired.get('masterId')}; run "
                                     "mason-udm-conditioner --new-key on the gateway to pair again")
            pairing = self.store.read(PAIRING)
            if pairing is None:
                raise AuthError(401, "No pairing key; run mason-udm-conditioner pairing-key on the gateway")
            secret = unb64(pairing["secret"], "the stored secret")
            if not pairing_header or not same(pairing_mac(secret, master_id, master_nonce), pairing_header):
                raise AuthError(401, "Pairing MAC does not match this conditioner's pairing key")
            conditioner_nonce = b64(os.urandom(32))
            root = root_key(secret, master_nonce, conditioner_nonce)
            self.store.write(PAIRED, {"masterId": master_id, "rootKey": b64(root),
                                      "pairedAt": iso(self.clock()), "allowedKeys": []})
            self.store.delete(PAIRING)
        return {"masterId": master_id, "conditionerNonce": conditioner_nonce,
                "proof": proof(root, master_nonce, conditioner_nonce)}

    def set_keys(self, key_ids):
        with self.lock:
            paired = self.paired()
            if paired is None:
                raise AuthError(403, "not paired")
            if paired.get("allowedKeys") == key_ids:
                return key_ids  # the master resends it every minute: flash is written only on a change
            paired["allowedKeys"] = key_ids
            self.store.write(PAIRED, paired)
        return key_ids

    def verify(self, method, path, headers, body, paired):
        """The key id a request is signed with, or AuthError(401) saying why it is refused."""
        for name in SIGNED_HEADERS:
            if not headers.get(name):
                raise AuthError(401, f"Missing {name}; requests must be signed")
        key_id, time_ms = headers[HEADER_KEY], headers[HEADER_TIME]
        nonce, sig = headers[HEADER_NONCE], headers[HEADER_SIGNATURE]
        root = unb64(paired["rootKey"], "the stored root key")
        if key_id == MASTER:
            key = root
        elif key_id in (paired.get("allowedKeys") or []):
            key = node_key(root, key_id)
        else:
            raise AuthError(401, "key not allowed")
        if not DIGITS.match(time_ms):
            raise AuthError(401, f"Expected {HEADER_TIME} to be Unix milliseconds")
        if abs(self.clock() * 1000 - int(time_ms)) > MAX_SKEW_MS:
            raise AuthError(401, f"{HEADER_TIME} is more than 60 s from the conditioner's clock")
        if len(nonce) > 64 or not B64URL.match(nonce):
            raise AuthError(401, f"Expected {HEADER_NONCE} to be base64url")
        if not same(signature(key, method, path, time_ms, nonce, body), sig):
            raise AuthError(401, "Signature does not match")
        if not self.nonces.add(nonce):
            raise AuthError(401, "Nonce already used")
        return key_id
