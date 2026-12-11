"""The HTTP API: the signature gate, routes, the shaping history, and the TLS server."""
import json
import ssl
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import VERSION, tc
from .auth import HEADER_PAIRING, HEADER_SIGNATURE, MASTER, MAX_BODY, AuthError, as_key_ids
from .devices import DEFAULT_LEASES, devices
from .shaper import applied_view, log
from .validate import as_history_limit, as_shape_request

HISTORY_MAX = 500
HISTORY_DEFAULT = 50


class App:
    """What the routes serve: the shaper, the bridges it hooks, the pairing, and the history."""

    def __init__(self, shaper, auth, leases_path=DEFAULT_LEASES):
        self.shaper = shaper
        self.auth = auth
        self.leases_path = leases_path
        self.started_at = time.time()
        self.history = []
        self.history_lock = threading.Lock()

    def record(self, entry):
        """Keep a shaping call for GET /v1/history, trimmed to the last HISTORY_MAX, and write it
        to the journal as a shape-call line. Several agents may share this API; this is how to
        tell who shaped what."""
        with self.history_lock:
            self.history.append(entry)
            del self.history[:-HISTORY_MAX]
        log(f"shape-call {json.dumps(entry)}")

    def recent(self, limit):
        """The last `limit` entries, newest first, and how many are kept."""
        with self.history_lock:
            return list(reversed(self.history[-limit:])), len(self.history)


class Handler(BaseHTTPRequestHandler):
    server_version = f"mason-udm-conditioner/{VERSION}"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass  # mutations are logged as shape-call lines; GETs are not worth the journal space

    @property
    def app(self):
        return self.server.app

    def send_json(self, status, body):
        self.response_body, self.status = body, status
        if self.command != "GET" and self.recorded:
            # before the response, so a caller that has its answer finds the call in the history
            self.app.record(history_entry(self))
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def read_raw(self):
        """The whole body, read before verification since the signature covers it."""
        if self.headers.get("Transfer-Encoding"):
            self.close_connection = True  # the body is left unread
            raise AuthError(411, "Send the body with a Content-Length")
        raw = self.headers.get("Content-Length") or "0"
        if not raw.isdigit():
            self.close_connection = True  # where this body ends is unknown
            raise ValueError("Invalid Content-Length")
        if int(raw) > MAX_BODY:
            self.close_connection = True  # the body is left unread
            raise AuthError(413, f"Request body is larger than {MAX_BODY} bytes")
        return self.rfile.read(int(raw)) if int(raw) else b""

    def dispatch(self, method):
        url = urlparse(self.path)
        path = self.route_path = url.path.rstrip("/") or "/"
        auth = self.app.auth
        self.key_id, self.recorded, self.request_json = None, False, None
        try:
            raw = self.read_raw()
            paired = auth.paired()
            if (method, path) == ("POST", "/v1/pair"):
                self.request_json = parse_json(raw)
                r_pair(self, self.request_json, None)
            elif (method, path) == ("GET", "/v1/health") and (paired is None or not self.headers.get(HEADER_SIGNATURE)):
                h_public_health(self, paired)
            elif paired is None:
                raise AuthError(403, "not paired")
            else:
                self.key_id = auth.verify(method, self.path, self.headers, raw, paired)
                self.recorded = True
                route = ROUTES.get((method, path))
                if route is None:
                    self.send_json(404, {"ok": False, "error": f"No route {method} {path}"})
                elif route in MASTER_ONLY and self.key_id != MASTER:
                    raise AuthError(403, f"{method} {path} takes the master key")
                else:
                    if method != "GET":
                        self.request_json = parse_json(raw)
                    if self.key_id != MASTER and not node_may(route, self.request_json):
                        raise AuthError(403, f"{method} {path} takes the master key; a node key shapes only with merge")
                    route(self, self.request_json, parse_qs(url.query))
        except AuthError as e:
            self.send_json(e.status, {"ok": False, "error": e.reason})
        except ValueError as e:
            self.send_json(400, {"ok": False, "error": str(e)})
        except Exception as e:
            self.send_json(500, {"ok": False, "error": str(e)})

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def do_PUT(self):
        self.dispatch("PUT")


def parse_json(raw):
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except ValueError as e:
        raise ValueError(f"Invalid JSON: {e}")


def history_entry(h):
    """One call that changed state (or tried to), for the history and the journal."""
    method, path, body = h.command, h.route_path, h.request_json
    rb = h.response_body or {}
    req = body if isinstance(body, dict) else {}
    now = time.time()
    return {"atMs": int(now * 1000), "at": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + "Z",
            "method": method, "path": path, "client": h.client_address[0], "keyId": h.key_id,
            "status": h.status,
            "merge": req.get("merge") if isinstance(body, dict) else None,
            "requested": req.get("shapes") if isinstance(body, dict) else None,
            "applied": rb.get("applied"), "cleared": rb.get("cleared"),
            "applyDurationMs": rb.get("applyDurationMs"), "error": rb.get("error")}


def h_public_health(h, paired):
    """Unsigned health: enough to tell the service is up and whether it is paired, nothing more."""
    h.send_json(200, {"ok": True, "version": VERSION, "paired": paired is not None})


def r_health(h, _body, _q):
    shaper = h.app.shaper
    ifaces = shaper.interfaces()
    paired = h.app.auth.paired() or {}
    h.send_json(200, {"ok": True, "version": VERSION, "paired": True, "pairedAt": paired.get("pairedAt"),
                      "iface": ",".join(shaper.ifaces), "interfaces": ifaces,
                      "radios": ifaces, "uptimeMs": int((time.time() - h.app.started_at) * 1000),
                      "treeIntact": shaper.intact(), "activeCount": len(shaper.list()), "maxSlots": tc.SLOTS})


def r_pair(h, body, _q):
    r = h.app.auth.pair(body, h.headers.get(HEADER_PAIRING))
    h.recorded = True  # a refused pairing is not recorded, so unauthenticated callers cannot fill the history
    log(f"paired to {r['masterId']}")
    h.send_json(200, {"ok": True, "conditionerNonce": r["conditionerNonce"], "proof": r["proof"],
                      "version": VERSION, "interfaces": h.app.shaper.interfaces()})


def r_unpair(h, _body, _q):
    key = h.app.auth.unpair()
    log(f"unpaired; new pairing key: {key}")
    h.send_json(200, {"ok": True, "paired": False})


def r_keys(h, body, _q):
    h.send_json(200, {"keyIds": h.app.auth.set_keys(as_key_ids(body))})


def r_get_shape(h, _body, _q):
    h.send_json(200, {"shapes": h.app.shaper.list()})


def r_post_shape(h, body, _q):
    shapes, merge = as_shape_request(body)
    r = h.app.shaper.set_shapes(shapes, merge)
    h.send_json(200, {"ok": True, "merge": merge, "cleared": r["cleared"],
                      "applied": [applied_view(a) for a in r["applied"]],
                      "applyDurationMs": round(r["applyDurationMs"], 2), "tcDurationMs": round(r["tcDurationMs"], 2),
                      "commandCount": len(r["commands"]), "warnings": r["warnings"]})


def r_delete_shape(h, _body, _q):
    r = h.app.shaper.clear()
    h.send_json(200, {"ok": True, "cleared": r["cleared"], "applyDurationMs": round(r["applyDurationMs"], 2),
                      "warnings": r["warnings"]})


def r_reset(h, _body, _q):
    h.app.shaper.reset()
    h.send_json(200, {"ok": True, "rebuilt": True})


def r_devices(h, _body, _q):
    shaper = h.app.shaper
    d = devices(shaper.ifaces, shaper.labels, h.app.leases_path)
    h.send_json(200, {"iface": ",".join(shaper.ifaces), "count": len(d), "devices": d})


def r_stats(h, _body, _q):
    h.send_json(200, {"shapes": h.app.shaper.list(), "raw": tc.class_stats()})


def r_history(h, _body, q):
    limit = as_history_limit(q.get("limit", [None])[0], HISTORY_DEFAULT, HISTORY_MAX)
    entries, count = h.app.recent(limit)
    h.send_json(200, {"count": count, "entries": entries})


ROUTES = {
    ("GET", "/v1/health"): r_health,
    ("GET", "/v1/shape"): r_get_shape,
    ("POST", "/v1/shape"): r_post_shape,
    ("DELETE", "/v1/shape"): r_delete_shape,
    ("POST", "/v1/reset"): r_reset,
    ("GET", "/v1/devices"): r_devices,
    ("GET", "/v1/stats"): r_stats,
    ("GET", "/v1/history"): r_history,
    ("POST", "/v1/unpair"): r_unpair,
    ("PUT", "/v1/keys"): r_keys,
}
MASTER_ONLY = (r_unpair, r_keys)


def node_may(route, body):
    """Whether a node key may call route: the reads, and POST /v1/shape with merge, which touches
    only the IPs it names. Clearing every shape, a reset and a whole-set shape are the master's, so
    a node key cannot clear or replace the whole set; nothing scopes the IPs it names, which may be
    any device's."""
    if route is r_post_shape:
        return isinstance(body, dict) and body.get("merge") is True
    return route not in (r_delete_shape, r_reset)


class Server(ThreadingHTTPServer):
    """The API server. With an SSL context, TLS handshakes happen in each request's thread, so a
    slow or stalled client can never hold up accept() for everyone else."""
    daemon_threads = True

    def __init__(self, addr, app, context=None):
        super().__init__(addr, Handler)
        self.app = app
        self.context = context

    def finish_request(self, request, client_address):
        if self.context is None:
            super().finish_request(request, client_address)
            return
        request.settimeout(15)
        # The TLS socket takes over the connection's descriptor, so it is the one to close; the
        # plain socket socketserver closes afterwards is already detached.
        tls = self.context.wrap_socket(request, server_side=True, do_handshake_on_connect=False)
        try:
            tls.do_handshake()
            super().finish_request(tls, client_address)
        except (ssl.SSLError, OSError):
            pass
        finally:
            tls.close()


def tls_context(cert, key):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    return ctx
