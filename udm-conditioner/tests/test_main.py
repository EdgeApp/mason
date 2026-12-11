"""__main__'s arguments and serve's start-up, and the launcher's module path."""
import contextlib
import io
import json
import os
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from mason_udm_conditioner import VERSION, api, shaper as shaper_mod, tc
from mason_udm_conditioner import __main__ as main_mod
from tests.fake_tc import A, FakeTc, patch_tc
from tests.test_auth import CERT, CERT_HASH, KEY, pair

PACKAGE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def run_main(argv, env=None):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = main_mod.main(argv, env if env is not None else {})
    return code, out.getvalue(), err.getvalue()


class ArgumentsTest(unittest.TestCase):
    def test_version_and_help(self):
        self.assertEqual(run_main(["--version"]), (0, f"{VERSION}\n", ""))
        for flag in ("--help", "-h", "help"):
            code, out, _err = run_main([flag])
            self.assertEqual(code, 0)
            self.assertIn("COND_IFACES", out)

    def test_unknown_commands_and_extra_words_exit_2(self):
        code, _out, err = run_main(["frobnicate"])
        self.assertEqual(code, 2)
        self.assertIn("Unknown command frobnicate", err)
        code, _out, err = run_main(["serve", "now"])
        self.assertEqual(code, 2)
        self.assertIn("usage:", err)

    def test_serve_is_the_default(self):
        with mock.patch.object(main_mod, "serve") as serve:
            self.assertEqual(run_main([], {"COND_IFACES": "br5"})[0], 0)
            self.assertEqual(run_main(["serve"], {"COND_IFACES": "br5"})[0], 0)
        self.assertEqual(serve.call_count, 2)
        serve.assert_called_with({"COND_IFACES": "br5"})

    def test_argv_and_environment_default_to_the_process(self):
        with mock.patch.object(sys, "argv", ["mason-udm-conditioner", "--version"]), \
                mock.patch("builtins.print") as printed:
            self.assertEqual(main_mod.main(), 0)
        printed.assert_called_once_with(VERSION)

    def test_serve_refuses_a_missing_or_main_lan_bridge(self):
        code, _out, err = run_main(["serve"], {})
        self.assertEqual(code, 1)
        self.assertIn("Set COND_IFACES", err)
        code, _out, err = run_main(["serve"], {"COND_IFACES": "br0"})
        self.assertEqual(code, 1)
        self.assertIn("Refusing to shape br0", err)

    def test_serve_refuses_a_bad_port(self):
        for port in ("abc", "0", "70000"):
            code, _out, err = run_main(["serve"], {"COND_IFACES": "br5", "COND_PORT": port})
            self.assertEqual(code, 1, port)
            self.assertIn("COND_PORT", err)

    def test_serve_reports_a_missing_certificate(self):
        env = {"COND_IFACES": "br5", "COND_CERT": "/nonexistent/cert.pem", "COND_KEY": "/nonexistent/key.pem"}
        code, _out, err = run_main(["serve"], env)
        self.assertEqual(code, 1)
        self.assertIn("No such file", err)

    def test_teardown_unhooks_the_configured_bridges(self):
        torn = []
        with mock.patch.object(tc, "teardown_baseline", torn.append):
            self.assertEqual(run_main(["--teardown"], {"COND_IFACES": "br5:a,br6"})[0], 0)
            self.assertEqual(run_main(["--teardown"], {"COND_IFACES": "br0"})[0], 0)
            self.assertEqual(run_main(["--teardown"], {})[0], 0)
        self.assertEqual(torn, [["br5", "br6"], [], []])


class ServeTest(unittest.TestCase):
    def setUp(self):
        self.tc = FakeTc()
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        patch_tc(self, lambda lines: self.tc.batch(lines), present=("br5",))
        self.logs = []
        for p in (mock.patch.object(shaper_mod, "log", self.logs.append),
                  mock.patch.object(main_mod, "log", self.logs.append),
                  mock.patch.object(api, "tls_context", lambda cert, key: ("ctx", cert, key)),
                  mock.patch.object(main_mod.threading, "Thread")):
            p.start()
            self.addCleanup(p.stop)
        self.state = os.path.join(self.dir.name, "shapes.json")
        self.servers = []

    def fake_server(self, addr, app, context):
        server = mock.Mock(addr=addr, app=app, context=context)
        self.servers.append(server)
        return server

    def test_serve_restores_saved_shapes_and_listens(self):
        side = {"rateKbit": 2000, "delayMs": 50, "jitterMs": 0, "lossPct": 0}
        with open(self.state, "w") as f:
            json.dump({"shapes": [{"ip": A, "down": side, "up": None}]}, f)
        env = {"COND_IFACES": "br5:test-a", "COND_PORT": "10444", "COND_HOST": "127.0.0.1",
               "COND_STATE": self.state, "COND_LEASES": "/tmp/leases", "COND_CERT": CERT, "COND_KEY": "k",
               "COND_STATE_DIR": os.path.join(self.dir.name, "state")}
        with mock.patch.object(api, "Server", self.fake_server):
            self.assertEqual(run_main(["serve"], env)[0], 0)
        [server] = self.servers
        self.assertEqual(server.addr, ("127.0.0.1", 10444))
        self.assertEqual(server.context, ("ctx", CERT, "k"))
        self.assertEqual(server.app.leases_path, "/tmp/leases")
        server.serve_forever.assert_called_once_with()
        shaper = server.app.shaper
        self.assertEqual((shaper.ifaces, shaper.labels), (["br5"], {"br5": "test-a"}))
        self.assertEqual(self.tc.down(A), (2000, "delay 50ms limit 34"))
        self.assertIsNone(self.tc.up(A))
        self.assertIn(f"restored 1 shape(s) from {self.state}", self.logs)
        self.assertIn(f"mason-udm-conditioner {VERSION} listening on https://127.0.0.1:10444, shaping br5", self.logs)
        main_mod.threading.Thread.assert_called_once_with(target=shaper.reconcile_forever, daemon=True)
        key = server.app.auth.ensure_key()
        self.assertRegex(key, KEY)
        self.assertIn(f"pairing key: {key}", self.logs)  # logged while unpaired

    def test_serve_logs_the_master_once_paired(self):
        env = {"COND_IFACES": "br5", "COND_STATE": self.state, "COND_CERT": CERT,
               "COND_STATE_DIR": os.path.join(self.dir.name, "state")}
        pair(main_mod.auth_for(env), "master-x")
        with mock.patch.object(api, "Server", self.fake_server):
            main_mod.serve(env)
        self.assertTrue(any(line.startswith("paired to master-x since ") for line in self.logs))
        self.assertFalse(any(line.startswith("pairing key") for line in self.logs))

    def test_serve_defaults(self):
        with mock.patch.object(api, "Server", self.fake_server), \
                mock.patch.object(main_mod, "pairing_status", lambda auth: "k"):
            main_mod.serve({"COND_IFACES": "br5", "COND_STATE": self.state})
        [server] = self.servers
        self.assertEqual(server.addr, ("0.0.0.0", main_mod.DEFAULT_PORT))
        self.assertEqual(server.context, ("ctx", f"{main_mod.ROOT}/cert.pem", f"{main_mod.ROOT}/key.pem"))
        self.assertEqual(server.app.leases_path, "/run/dnsmasq.lease")
        self.assertFalse(any(line.startswith("restored") for line in self.logs))
        auth = server.app.auth
        self.assertEqual((auth.store.directory, auth.cert_path),
                         ("/persistent/mason-udm-conditioner/state", "/persistent/mason-udm-conditioner/cert.pem"))


class PairingKeyTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.env = {"COND_CERT": CERT, "COND_STATE_DIR": os.path.join(self.dir.name, "state")}

    def test_pairing_key_prints_the_key_then_the_master(self):
        code, out, _err = run_main(["pairing-key"], self.env)
        key = out.strip()
        self.assertEqual(code, 0)
        self.assertRegex(key, KEY)
        self.assertTrue(key.startswith(f"masonudm1:{CERT_HASH}."))
        self.assertEqual(run_main(["pairing-key"], self.env), (0, f"{key}\n", ""))
        pair(main_mod.auth_for(self.env), "master-x")
        code, out, _err = run_main(["pairing-key"], self.env)
        self.assertEqual(code, 0)
        self.assertRegex(out, r"^paired to master-x since \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$")

    def test_new_key_replaces_the_pairing(self):
        auth = main_mod.auth_for(self.env)
        pair(auth, "master-x")
        auth.set_keys(["node-a"])
        code, out, _err = run_main(["--new-key"], self.env)
        self.assertEqual(code, 0)
        self.assertRegex(out.strip(), KEY)
        self.assertIsNone(auth.paired())
        self.assertEqual(run_main(["pairing-key"], self.env)[1], out)
        code, again, _err = run_main(["--new-key"], self.env)
        self.assertNotEqual(again, out)

    def test_a_missing_certificate_exits_1(self):
        code, _out, err = run_main(["pairing-key"], {**self.env, "COND_CERT": "/nonexistent/cert.pem"})
        self.assertEqual(code, 1)
        self.assertIn("No such file", err)


class ModuleEntryTest(unittest.TestCase):
    def test_python_dash_m_runs_main(self):
        with mock.patch.dict(sys.modules), mock.patch.object(sys, "argv", ["mason_udm_conditioner", "--version"]), \
                contextlib.redirect_stdout(io.StringIO()) as out, \
                self.assertRaises(SystemExit) as exited:
            sys.modules.pop("mason_udm_conditioner.__main__", None)
            runpy.run_module("mason_udm_conditioner", run_name="__main__")
        self.assertEqual(exited.exception.code, 0)
        self.assertEqual(out.getvalue(), f"{VERSION}\n")


class LauncherTest(unittest.TestCase):
    """bin/mason-udm-conditioner, installed as a release lays it out: <release>/bin and <release>/lib."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.release = os.path.join(self.dir.name, "releases", "9.9.9")
        os.makedirs(os.path.join(self.release, "bin"))
        shutil.copy(os.path.join(PACKAGE, "bin", "mason-udm-conditioner"), os.path.join(self.release, "bin"))
        shutil.copytree(os.path.join(PACKAGE, "src", "mason_udm_conditioner"),
                        os.path.join(self.release, "lib", "mason_udm_conditioner"),
                        ignore=shutil.ignore_patterns("__pycache__"))
        os.symlink(os.path.join("releases", "9.9.9"), os.path.join(self.dir.name, "current"))

    def launch(self, *args, path=None):
        env = {"PATH": path or os.environ["PATH"], "PYTHONPATH": "/elsewhere"}
        launcher = os.path.join(self.dir.name, "current", "bin", "mason-udm-conditioner")
        return subprocess.run([launcher, *args], env=env, capture_output=True, text=True, timeout=30)

    def test_the_launcher_puts_only_its_release_lib_on_the_path(self):
        fake_bin = os.path.join(self.dir.name, "fakebin")
        os.makedirs(fake_bin)
        with open(os.path.join(fake_bin, "python3"), "w") as f:
            f.write('#!/bin/sh\nprintf "%s\\n" "PYTHONPATH=$PYTHONPATH" "$@"\n')
        os.chmod(os.path.join(fake_bin, "python3"), 0o755)
        r = self.launch("serve", "x y", path=f"{fake_bin}:/usr/bin:/bin")
        self.assertEqual(r.returncode, 0, r.stderr)
        real = os.path.realpath(self.release)
        self.assertEqual(r.stdout.splitlines(), [f"PYTHONPATH={real}/lib", "-m", "mason_udm_conditioner", "serve", "x y"])

    @unittest.skipUnless(shutil.which("python3"), "needs python3")
    def test_the_launcher_runs_the_release_package(self):
        r = self.launch("--version")
        self.assertEqual((r.returncode, r.stdout), (0, f"{VERSION}\n"), r.stderr)


if __name__ == "__main__":
    unittest.main()
