"""mason-udm-conditioner [serve | --teardown | --version | --help]

serve (the default) builds the shaping tree on the bridges COND_IFACES names, reapplies the shapes
saved before the last stop, and serves the API over HTTPS. --teardown removes the hooks and IFB
devices, as the unit's ExecStopPost does.

Environment:
  COND_IFACES  bridges to shape, each with an optional label: br5:test-a,br6:test-b (required)
  COND_PORT    HTTPS port (10443)
  COND_HOST    listen address (0.0.0.0)
  COND_CERT    TLS certificate (/persistent/mason-udm-conditioner/cert.pem)
  COND_KEY     TLS key (/persistent/mason-udm-conditioner/key.pem)
  COND_STATE   saved shapes (/run/mason-udm-conditioner/shapes.json)
  COND_LEASES  dnsmasq lease file (/run/dnsmasq.lease)
"""
import os
import sys
import threading

from . import VERSION, api, tc
from .devices import DEFAULT_LEASES
from .shaper import DEFAULT_STATE, Shaper, log
from .validate import as_ifaces

ROOT = "/persistent/mason-udm-conditioner"
DEFAULT_PORT = 10443
USAGE = "usage: mason-udm-conditioner [serve | --teardown | --version | --help]"


def as_port(raw):
    try:
        port = int(raw)
    except (TypeError, ValueError):
        raise ValueError(f'Expected COND_PORT to be a port number, got "{raw}"')
    if not 0 < port < 65536:
        raise ValueError(f"Expected COND_PORT to be a port number, got {port}")
    return port


def serve(env):
    """Build the tree, restore the saved shapes, start the reconciler and serve until killed."""
    ifaces, labels = as_ifaces(env.get("COND_IFACES"))
    port = as_port(env.get("COND_PORT", DEFAULT_PORT))
    host = env.get("COND_HOST", "0.0.0.0")
    shaper = Shaper(ifaces, labels, env.get("COND_STATE", DEFAULT_STATE))
    context = api.tls_context(env.get("COND_CERT", f"{ROOT}/cert.pem"), env.get("COND_KEY", f"{ROOT}/key.pem"))
    saved = shaper.load_state()  # read before init, which rebuilds the tree and records it empty
    shaper.init()
    if saved:
        log(f"restored {shaper.restore(saved)} shape(s) from {shaper.state_path}")
    threading.Thread(target=shaper.reconcile_forever, daemon=True).start()
    server = api.Server((host, port), api.App(shaper, env.get("COND_LEASES", DEFAULT_LEASES)), context)
    log(f"mason-udm-conditioner {VERSION} listening on https://{host}:{port}, shaping {', '.join(ifaces)}")
    server.serve_forever()


def teardown(env):
    """Remove the hooks from the configured bridges and delete both IFBs. A configuration serve
    would refuse hooked no bridge, so only the IFBs go."""
    try:
        ifaces, _labels = as_ifaces(env.get("COND_IFACES"))
    except ValueError:
        ifaces = []
    tc.teardown_baseline(ifaces)


def main(argv=None, env=None):
    argv = sys.argv[1:] if argv is None else argv
    env = os.environ if env is None else env
    command = argv[0] if argv else "serve"
    if len(argv) > 1:
        print(USAGE, file=sys.stderr)
        return 2
    if command in ("-h", "--help", "help"):
        print(__doc__.strip())
        return 0
    if command == "--version":
        print(VERSION)
        return 0
    if command == "--teardown":
        teardown(env)
        return 0
    if command != "serve":
        print(f"Unknown command {command}\n{USAGE}", file=sys.stderr)
        return 2
    try:
        serve(env)
    except (ValueError, OSError) as e:
        print(e, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
