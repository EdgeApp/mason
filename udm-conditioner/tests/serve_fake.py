"""The real API server on a fake tc, for the TypeScript client's tests (src/conditioner/client.test.ts).

    python3 -m tests.serve_fake <cert> <key> <state dir>

Prints the pairing key and the port on two lines, then serves until stdin closes.
"""
import os
import sys
import threading

from mason_udm_conditioner import api
from mason_udm_conditioner.auth import Auth
from mason_udm_conditioner.shaper import Shaper
from tests.fake_tc import FakeTc, patch_tc


class Cleanups:
    def addCleanup(self, *args):
        pass


def main(cert, key, state_dir):
    fake = FakeTc()
    patch_tc(Cleanups(), fake.batch, present=("br10",))
    shaper = Shaper(["br10"], {"br10": "test-a"}, os.path.join(state_dir, "shapes.json"))
    shaper.init()
    auth = Auth(state_dir, cert)
    server = api.Server(("127.0.0.1", 0), api.App(shaper, auth), api.tls_context(cert, key))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(auth.ensure_key())
    print(server.server_address[1], flush=True)
    sys.stdin.read()
    server.shutdown()


if __name__ == "__main__":
    main(*sys.argv[1:4])
