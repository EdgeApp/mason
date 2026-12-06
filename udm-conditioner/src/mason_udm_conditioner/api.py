"""The HTTP API: routes, the shaping history, and the TLS server."""
import json
import ssl
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import VERSION, tc
from .devices import DEFAULT_LEASES, devices
from .shaper import applied_view, log
from .validate import as_history_limit, as_shape_request

HISTORY_MAX = 500
HISTORY_DEFAULT = 50


class App:
    """What the routes serve: the shaper, the bridges it hooks, and the shaping history."""

    def __init__(self, shaper, leases_path=DEFAULT_LEASES):
        self.shaper = shaper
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
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        self.response_body, self.status = body, status

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n == 0:
            return {}
        try:
            return json.loads(self.rfile.read(n))
        except ValueError as e:
            raise ValueError(f"Invalid JSON: {e}")

    def dispatch(self, method):
        url = urlparse(self.path)
        path = url.path.rstrip("/") or "/"
        body = None
        try:
            if method in ("POST", "DELETE"):
                body = self.read_body()
            route = ROUTES.get((method, path))
            if route is None:
                self.send_json(404, {"ok": False, "error": f"No route {method} {path}"})
            else:
                route(self, body, parse_qs(url.query))
        except ValueError as e:
            self.send_json(400, {"ok": False, "error": str(e)})
        except Exception as e:
            self.send_json(500, {"ok": False, "error": str(e)})
        if method != "GET":
            self.app.record(history_entry(self, method, path, body))

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_DELETE(self):
        self.dispatch("DELETE")


def history_entry(h, method, path, body):
    """One call that changed shaping (or tried to), for the history and the journal."""
    rb = getattr(h, "response_body", None) or {}
    req = body if isinstance(body, dict) else {}
    now = time.time()
    return {"atMs": int(now * 1000), "at": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + "Z",
            "method": method, "path": path, "client": h.client_address[0], "status": getattr(h, "status", None),
            "merge": req.get("merge") if isinstance(body, dict) else None,
            "requested": req.get("shapes") if isinstance(body, dict) else None,
            "applied": rb.get("applied"), "cleared": rb.get("cleared"),
            "applyDurationMs": rb.get("applyDurationMs"), "error": rb.get("error")}


def r_health(h, _body, _q):
    shaper = h.app.shaper
    ifaces = shaper.interfaces()
    h.send_json(200, {"ok": True, "version": VERSION, "iface": ",".join(shaper.ifaces), "interfaces": ifaces,
                      "radios": ifaces, "uptimeMs": int((time.time() - h.app.started_at) * 1000),
                      "treeIntact": shaper.intact(), "activeCount": len(shaper.list()), "maxSlots": tc.SLOTS})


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
}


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
