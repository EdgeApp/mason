"""Gateway setup, the 1.x migration, the on_boot.d hook, restore and uninstall, against a temporary
root with a recording systemctl."""
import contextlib
import importlib.util
import io
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from unittest import mock

from mason_udm_conditioner import VERSION, setup
from mason_udm_conditioner import __main__ as main_mod
from mason_udm_conditioner.setup import Gateway, SetupError, as_setup_args
from tests.test_auth import CERT, KEY, pair

PACKAGE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(PACKAGE, "src", "mason_udm_conditioner")
OLD_UNIT = """[Unit]
Description=udm-conditioner - per-device network conditioning on the test VLANs

[Service]
Environment=COND_IFACES=br10:test-a,br20:test-b
Environment="COND_IFACES=br5:old-a,br6:old-b" COND_PORT=10443
ExecStart=/usr/bin/python3 -u /persistent/udm-conditioner/udm_conditioner.py
"""


class FakeSystem:
    """Records systemctl calls and answers is-active from `self.active`; runs openssl for real."""

    def __init__(self, active=True):
        self.calls = []
        self.active = active
        self.fail = set()

    def __call__(self, cmd):
        if cmd[0] == "systemctl":
            self.calls.append(cmd[1:])
            if cmd[1] == "is-active":
                return subprocess.CompletedProcess(cmd, 0 if self.active else 3, "", "")
            if cmd[1] == "status":
                return subprocess.CompletedProcess(cmd, 3, "inactive (dead)\n", "")
            if cmd[1] in self.fail:
                return subprocess.CompletedProcess(cmd, 1, "", f"{cmd[1]} refused\n")
            return subprocess.CompletedProcess(cmd, 0, "", "")
        return subprocess.run(cmd, capture_output=True, text=True)


def make_release(root, version):
    """An unpacked release under root/persistent/mason-udm-conditioner/releases/<version>, as
    install.sh leaves it."""
    release = os.path.join(root, "persistent", "mason-udm-conditioner", "releases", version)
    shutil.copytree(SRC, os.path.join(release, "lib", "mason_udm_conditioner"),
                    ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copytree(os.path.join(PACKAGE, "share"), os.path.join(release, "share"))
    shutil.copytree(os.path.join(PACKAGE, "bin"), os.path.join(release, "bin"))
    return release


class SetupCase(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.system = FakeSystem()
        self.lines = []
        self.gw = self.gateway()
        self.persist = self.gw.persist

    def gateway(self, **kwargs):
        options = {"systemctl": "systemctl", "run": self.system, "addresses": lambda: ["10.10.7.1"],
                   "out": self.lines.append, "sleep": lambda _s: None}
        options.update(kwargs)
        return Gateway(self.root, **options)

    def with_cert(self):
        """The fixture certificate in place, so setup makes none."""
        os.makedirs(self.persist, exist_ok=True)
        shutil.copy(CERT, os.path.join(self.persist, "cert.pem"))
        with open(os.path.join(self.persist, "key.pem"), "w") as f:
            f.write("fixture key\n")

    def setup_release(self, version, *argv):
        self.lines.clear()
        self.system.calls.clear()
        self.gw.setup(make_release(self.root, version) if not os.path.isdir(self.release(version))
                      else self.release(version), as_setup_args(argv))
        return "\n".join(self.lines)

    def release(self, version):
        return os.path.join(self.persist, "releases", version)

    def read(self, *parts):
        with open(os.path.join(*parts)) as f:
            return f.read()

    def mkdir(self, absolute):
        os.makedirs(self.gw.path(absolute))


class FreshSetupTest(SetupCase):
    def test_fresh_setup_writes_the_files_and_the_unit_and_prints_the_key(self):
        out = self.setup_release("2.0.0", "--ifaces", "br5:spjr-test1,br6:spjr-test2")
        self.assertEqual(os.readlink(self.gw.current), os.path.join("releases", "2.0.0"))
        env = self.read(self.persist, "env")
        self.assertIn("COND_IFACES=br5:spjr-test1,br6:spjr-test2\n", env)
        self.assertIn("COND_PORT=10443\n", env)
        self.assertIn(f"COND_STATE_DIR={self.persist}/state\n", env)
        # The certificate is made once, with the gateway's address, and its key is private.
        cert = os.path.join(self.persist, "cert.pem")
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.persist, "key.pem")).st_mode), 0o600)
        san = subprocess.run(["openssl", "x509", "-in", cert, "-noout", "-ext", "subjectAltName"],
                             capture_output=True, text=True).stdout
        self.assertIn("10.10.7.1", san)
        unit = self.read(self.gw.unit_path)
        self.assertIn(f"ExecStart={self.persist}/current/bin/mason-udm-conditioner serve", unit)
        self.assertIn(f"EnvironmentFile={self.persist}/env", unit)
        self.assertEqual(self.system.calls[:4], [["daemon-reload"], ["enable", "mason-udm-conditioner"],
                                                 ["restart", "mason-udm-conditioner"],
                                                 ["is-active", "-q", "mason-udm-conditioner"]])
        self.assertIn(f"Mason UDM conditioner {VERSION} is running on 10.10.7.1:10443, "
                      "shaping br5 (spjr-test1), br6 (spjr-test2).", out)
        key = next(line for line in self.lines if line.startswith("Pairing key: "))[len("Pairing key: "):]
        self.assertRegex(key, KEY)
        self.assertIn("Pair it in Mason: Admin → Nodes → Pair a node", out)
        # The key printed is the one the service will find: it is made before the service starts.
        self.assertEqual(self.gw.auth().ensure_key(), key)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.persist, "state", "pairing.json")).st_mode),
                         0o600)
        # Every module was compiled with this python3, wherever it keeps its bytecode.
        lib = os.path.join(self.release("2.0.0"), "lib", "mason_udm_conditioner")
        for name in os.listdir(lib):
            if name.endswith(".py"):
                self.assertTrue(os.path.exists(importlib.util.cache_from_source(os.path.join(lib, name))), name)

    def test_fresh_setup_without_ifaces_fails_before_changing_anything(self):
        make_release(self.root, "2.0.0")
        with self.assertRaisesRegex(SetupError, "--ifaces is required on first install"):
            self.gw.setup(self.release("2.0.0"), as_setup_args([]))
        self.assertFalse(os.path.lexists(self.gw.current))
        self.assertFalse(os.path.exists(self.gw.unit_path))
        self.assertEqual(self.system.calls, [])

    def test_br0_is_refused(self):
        make_release(self.root, "2.0.0")
        with self.assertRaisesRegex(SetupError, "Refusing to shape br0"):
            self.gw.setup(self.release("2.0.0"), as_setup_args(["--ifaces=br0,br5"]))
        self.assertFalse(os.path.lexists(self.gw.current))

    def test_setup_runs_only_from_an_installed_release(self):
        with self.assertRaisesRegex(SetupError, "setup runs from a release in"):
            self.gw.setup(os.path.dirname(SRC), as_setup_args(["--ifaces", "br5"]))

    def test_a_release_that_does_not_compile_leaves_current_where_it_was(self):
        self.with_cert()
        self.setup_release("2.0.0", "--ifaces", "br5")
        broken = make_release(self.root, "2.0.1")
        with open(os.path.join(broken, "lib", "mason_udm_conditioner", "api.py"), "a") as f:
            f.write("\ndef (:\n")
        with self.assertRaisesRegex(SetupError, "api.py does not compile"):
            self.gw.setup(broken, as_setup_args([]))
        self.assertEqual(os.readlink(self.gw.current), os.path.join("releases", "2.0.0"))

    def test_a_failing_systemctl_or_a_service_that_never_starts_stops_setup(self):
        self.with_cert()
        self.system.fail.add("enable")
        with self.assertRaisesRegex(SetupError, "systemctl enable mason-udm-conditioner failed: enable refused"):
            self.setup_release("2.0.0", "--ifaces", "br5")
        self.system.fail.clear()
        self.system.active = False
        ticks = iter(range(100))
        self.gw = self.gateway(clock=lambda: next(ticks))
        with self.assertRaisesRegex(SetupError, "did not become active within 10 s:\ninactive"):
            self.setup_release("2.0.0", "--ifaces", "br5")

    def test_openssl_failing_is_reported(self):
        def run(cmd):
            if cmd[0] == "openssl":
                return subprocess.CompletedProcess(cmd, 1, "", "no entropy\n")
            return self.system(cmd)
        self.gw = self.gateway(run=run)
        with self.assertRaisesRegex(SetupError, "openssl could not make the certificate: no entropy"):
            self.setup_release("2.0.0", "--ifaces", "br5")

    def test_the_address_falls_back_to_the_port_and_the_san_to_loopback(self):
        self.gw = self.gateway(addresses=lambda: [])
        out = self.setup_release("2.0.0", "--ifaces", "br5", "--port", "10500")
        self.assertIn("is running on port 10500, shaping br5.", out)
        san = subprocess.run(["openssl", "x509", "-in", os.path.join(self.persist, "cert.pem"), "-noout",
                              "-ext", "subjectAltName"], capture_output=True, text=True).stdout
        self.assertIn("127.0.0.1", san)


class UpgradeTest(SetupCase):
    def test_an_upgrade_keeps_the_cert_the_pairing_and_the_env_and_moves_current(self):
        self.setup_release("2.0.0", "--ifaces", "br5:spjr-test1,br6:spjr-test2", "--port", "10444")
        cert = self.read(self.persist, "cert.pem")
        pair(self.gw.auth(), "master-1")
        paired = self.read(self.persist, "state", "paired.json")
        out = self.setup_release("2.0.1")
        self.assertEqual(os.readlink(self.gw.current), os.path.join("releases", "2.0.1"))
        self.assertTrue(os.path.isdir(self.release("2.0.0")), "the earlier release stays")
        self.assertEqual(self.read(self.persist, "cert.pem"), cert)
        self.assertEqual(self.read(self.persist, "state", "paired.json"), paired)
        env = self.read(self.persist, "env")
        self.assertIn("COND_IFACES=br5:spjr-test1,br6:spjr-test2\n", env)
        self.assertIn("COND_PORT=10444\n", env)
        self.assertIn("Already paired to master-1", out)
        self.assertNotIn("Pairing key", out)
        self.assertIn(["restart", "mason-udm-conditioner"], self.system.calls)
        # New interfaces replace the old ones; --new-key forgets the master and prints a new key.
        out = self.setup_release("2.0.1", "--ifaces", "br7", "--new-key")
        self.assertIn("COND_IFACES=br7\n", self.read(self.persist, "env"))
        self.assertIsNone(self.gw.auth().paired())
        self.assertRegex(out, r"Pairing key: masonudm1:")

    def test_a_1x_install_is_migrated_carrying_its_interfaces(self):
        os.makedirs(os.path.dirname(self.gw.old_unit_path))
        with open(self.gw.old_unit_path, "w") as f:
            f.write(OLD_UNIT)
        os.makedirs(f"{self.gw.old_unit_path}.d")
        self.mkdir("/persistent/udm-conditioner")
        out = self.setup_release("2.0.0")
        self.assertIn("COND_IFACES=br5:old-a,br6:old-b\n", self.read(self.persist, "env"))
        self.assertEqual(self.system.calls[:2], [["stop", "udm-conditioner"], ["disable", "udm-conditioner"]])
        self.assertFalse(os.path.exists(self.gw.old_unit_path))
        self.assertFalse(os.path.exists(f"{self.gw.old_unit_path}.d"))
        self.assertTrue(os.path.isdir(self.gw.path("/persistent/udm-conditioner")))
        self.assertIn("Migrated udm-conditioner 1.x", out)
        self.assertIn("shaping br5 (old-a), br6 (old-b)", out)

    def test_ifaces_given_win_over_the_1x_unit(self):
        os.makedirs(os.path.dirname(self.gw.old_unit_path))
        with open(self.gw.old_unit_path, "w") as f:
            f.write(OLD_UNIT)
        self.setup_release("2.0.0", "--ifaces", "br9:new")
        self.assertIn("COND_IFACES=br9:new\n", self.read(self.persist, "env"))
        self.assertFalse(os.path.exists(self.gw.old_unit_path))


class BootHookTest(SetupCase):
    def test_the_hook_is_installed_when_on_boot_d_exists_and_replaced_on_every_run(self):
        self.with_cert()
        self.mkdir("/data/on_boot.d")
        out = self.setup_release("2.0.0", "--ifaces", "br5")
        hook = os.path.join(self.gw.boot_dir, "10-mason-udm-conditioner.sh")
        self.assertEqual(stat.S_IMODE(os.stat(hook).st_mode), 0o755)
        self.assertIn(f"\nexec {self.persist}/current/bin/mason-udm-conditioner restore\n", self.read(hook))
        self.assertIn(f"Installed the boot hook {hook}, which puts it back at boot", out)
        self.assertIn("re-run this install command", out)
        self.assertNotIn(setup.NO_HOOK_NOTE, out)
        with open(hook, "w") as f:
            f.write("#!/bin/sh\necho stale\n")
        os.chmod(hook, 0o644)
        self.setup_release("2.0.1")
        self.assertIn("restore\n", self.read(hook))
        self.assertEqual(stat.S_IMODE(os.stat(hook).st_mode), 0o755)

    def test_without_on_boot_d_nothing_is_installed_and_the_note_is_printed(self):
        self.with_cert()
        out = self.setup_release("2.0.0", "--ifaces", "br5")
        self.assertIn(setup.NO_HOOK_NOTE, out)
        self.assertFalse(os.path.exists(self.gw.path("/data")))

    def test_the_shipped_hook_execs_restore_from_the_current_release(self):
        with open(os.path.join(PACKAGE, "share", "10-mason-udm-conditioner.sh")) as f:
            lines = [line for line in f.read().splitlines() if line and not line.startswith("#")]
        self.assertEqual(lines, ["exec /persistent/mason-udm-conditioner/current/bin/mason-udm-conditioner restore"])


class RestoreTest(SetupCase):
    def installed(self):
        self.with_cert()
        self.mkdir("/data/on_boot.d")
        self.setup_release("2.0.0", "--ifaces", "br5")
        pair(self.gw.auth(), "master-1")
        self.system.calls.clear()
        self.lines.clear()

    def snapshot(self):
        files = {}
        for top, _dirs, names in os.walk(self.persist):
            for name in names:
                path = os.path.join(top, name)
                if "__pycache__" not in path:
                    files[path] = self.read(path)
        files["current"] = os.readlink(self.gw.current)
        return files

    def test_restore_after_an_update_writes_the_unit_and_starts_the_service_offline(self):
        self.installed()
        before = self.snapshot()
        os.unlink(self.gw.unit_path)  # an update's reset /etc
        self.system.active = False
        gw = self.gateway(addresses=mock.Mock(side_effect=AssertionError("restore looks nothing up")))
        with mock.patch("socket.socket", side_effect=AssertionError("no network")), \
                mock.patch("urllib.request.urlopen", side_effect=AssertionError("no network")):
            gw.restore()
        self.assertEqual(self.system.calls, [["daemon-reload"], ["enable", "mason-udm-conditioner"],
                                             ["is-active", "-q", "mason-udm-conditioner"],
                                             ["start", "mason-udm-conditioner"]])
        self.assertIn(f"ExecStart={self.persist}/current/bin/mason-udm-conditioner serve",
                      self.read(self.gw.unit_path))
        self.assertEqual(self.snapshot(), before, "cert, pairing, env and releases untouched")
        self.assertEqual(self.lines, [f"Restored {self.gw.unit_path}", "Started mason-udm-conditioner 2.0.0"])

    def test_restore_on_a_normal_boot_only_checks_the_status(self):
        self.installed()
        self.gw.restore()
        self.assertEqual(self.system.calls, [["is-active", "-q", "mason-udm-conditioner"]])
        self.assertEqual(self.lines, [])

    def test_restore_rewrites_a_unit_that_differs_from_the_release(self):
        self.installed()
        with open(self.gw.unit_path, "a") as f:
            f.write("# edited\n")
        self.gw.restore()
        self.assertEqual(self.system.calls[0], ["daemon-reload"])
        self.assertNotIn("# edited", self.read(self.gw.unit_path))

    def test_restore_without_an_install_says_to_run_the_install(self):
        with self.assertRaisesRegex(SetupError, "is not a mason-udm-conditioner release: run the install"):
            self.gw.restore()


class UninstallTest(SetupCase):
    def test_uninstall_removes_the_unit_and_the_hook_and_keeps_persistent(self):
        self.with_cert()
        self.mkdir("/data/on_boot.d")
        self.setup_release("2.0.0", "--ifaces", "br5")
        self.system.calls.clear()
        self.lines.clear()
        self.gw.uninstall()
        self.assertEqual(self.system.calls, [["stop", "mason-udm-conditioner"],
                                             ["disable", "mason-udm-conditioner"], ["daemon-reload"]])
        self.assertFalse(os.path.exists(self.gw.unit_path))
        self.assertFalse(os.path.exists(os.path.join(self.gw.boot_dir, "10-mason-udm-conditioner.sh")))
        for kept in ("cert.pem", "key.pem", "env", "current", "releases/2.0.0", "state/pairing.json"):
            self.assertTrue(os.path.lexists(os.path.join(self.persist, kept)), kept)
        self.assertIn(f"{self.persist} is kept", self.lines[0])
        self.lines.clear()
        self.gw.uninstall()
        self.assertIn("removed nothing (no unit or hook was installed)", self.lines[0])


class ArgumentsTest(unittest.TestCase):
    def test_setup_arguments(self):
        self.assertEqual(as_setup_args([]), {"ifaces": None, "port": None, "newKey": False})
        self.assertEqual(as_setup_args(["--ifaces", "br5:a", "--port=10444", "--new-key"]),
                         {"ifaces": "br5:a", "port": 10444, "newKey": True})
        for argv, message in ((["--ifaces"], "--ifaces needs a value"), (["--bogus"], "Unknown setup option --bogus"),
                              (["--port", "x"], 'got "x"'), (["--port", "0"], "got 0")):
            with self.assertRaisesRegex(SetupError, message):
                as_setup_args(argv)

    def test_environment_files(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "env")
            self.assertEqual(setup.read_env(path), {})
            self.assertEqual(setup.unit_environment(path), {})
            with open(path, "w") as f:
                f.write('# comment\nCOND_IFACES="br5:a"\nnot an assignment\nCOND_PORT = 10443\n')
            self.assertEqual(setup.read_env(path), {"COND_IFACES": "br5:a", "COND_PORT": "10443"})
            with open(path, "w") as f:
                f.write(OLD_UNIT + "Environment=BARE\n")
            self.assertEqual(setup.unit_environment(path), {"COND_IFACES": "br5:old-a,br6:old-b", "COND_PORT": "10443"})

    def test_release_of_a_module(self):
        with tempfile.TemporaryDirectory() as d:
            module = os.path.join(d, "releases", "2.0.0", "lib", "mason_udm_conditioner", "setup.py")
            os.makedirs(os.path.dirname(module))
            open(module, "w").close()
            self.assertEqual(setup.release_of(module), os.path.realpath(os.path.join(d, "releases", "2.0.0")))


class AddressesTest(unittest.TestCase):
    def test_br0_first_then_the_other_global_addresses(self):
        answers = {"br0": "4: br0    inet 10.10.7.1/24 brd 10.10.7.255 scope global br0\n",
                   "global": ("4: br0    inet 10.10.7.1/24 scope global br0\n"
                              "9: eth8    inet 203.0.113.5/24 scope global eth8\n")}

        def run(cmd):
            return subprocess.CompletedProcess(cmd, 0, answers["br0" if "dev" in cmd else "global"], "")
        self.assertEqual(setup.gateway_addresses(run), ["10.10.7.1", "203.0.113.5"])

    def test_without_ip_the_default_route_address(self):
        def run(cmd):
            raise FileNotFoundError("ip")
        socket_mock = mock.MagicMock()
        socket_mock.return_value.__enter__.return_value.getsockname.return_value = ("192.168.1.20", 5000)
        with mock.patch("socket.socket", socket_mock):
            self.assertEqual(setup.gateway_addresses(run), ["192.168.1.20"])
        with mock.patch("socket.socket", side_effect=OSError("no route")):
            self.assertEqual(setup.gateway_addresses(run), [])

    def test_a_failing_ip_falls_back_too(self):
        def run(cmd):
            return subprocess.CompletedProcess(cmd, 1, "", "Device does not exist")
        with mock.patch("socket.socket", side_effect=OSError("no route")):
            self.assertEqual(setup.gateway_addresses(run), [])

    def test_the_default_runner_runs_ip(self):
        with mock.patch("subprocess.run", side_effect=FileNotFoundError("ip")) as run, \
                mock.patch("socket.socket", side_effect=OSError("no route")):
            self.assertEqual(setup.gateway_addresses(), [])
        self.assertEqual(run.call_args[0][0][:2], ["ip", "-4"])


class MainTest(unittest.TestCase):
    def run_main(self, argv, env):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main_mod.main(argv, env)
        return code, out.getvalue(), err.getvalue()

    def test_the_commands_through_main(self):
        with tempfile.TemporaryDirectory() as root:
            systemctl = os.path.join(root, "systemctl")
            with open(systemctl, "w") as f:
                f.write('#!/bin/sh\necho "$*" >> "$(dirname "$0")/systemctl.log"\n')
            os.chmod(systemctl, 0o755)
            env = {"MASON_UDM_ROOT": root, "MASON_UDM_SYSTEMCTL": systemctl}
            # Run from the source tree, setup refuses: it installs only a release.
            code, _out, err = self.run_main(["setup", "--ifaces", "br5"], env)
            self.assertEqual(code, 1)
            self.assertIn("setup runs from a release in", err)
            code, _out, err = self.run_main(["restore", "now"], env)
            self.assertEqual((code, err.splitlines()[0]), (1, setup.USAGE.splitlines()[0]))
            code, _out, err = self.run_main(["restore"], env)
            self.assertEqual(code, 1)
            self.assertIn("run the install command again", err)
            code, out, _err = self.run_main(["uninstall"], env)
            self.assertEqual(code, 0)
            self.assertIn("removed nothing", out)
            with open(os.path.join(root, "systemctl.log")) as f:
                self.assertEqual(f.read().splitlines(), ["stop mason-udm-conditioner",
                                                         "disable mason-udm-conditioner", "daemon-reload"])

    def test_main_runs_setup_from_its_own_release(self):
        with tempfile.TemporaryDirectory() as root:
            release = make_release(root, "2.0.0")
            module = os.path.join(release, "lib", "mason_udm_conditioner", "setup.py")
            lines = []
            with mock.patch.object(Gateway, "setup") as run:
                self.assertEqual(setup.main("setup", ["--ifaces", "br5"], {"MASON_UDM_ROOT": root},
                                            module_file=module, out=lines.append), 0)
            self.assertEqual(run.call_args[0], (os.path.realpath(release),
                                                {"ifaces": "br5", "port": None, "newKey": False}))


class LauncherTest(unittest.TestCase):
    def test_the_installed_launcher_runs_setup_from_its_release(self):
        """bin/mason-udm-conditioner setup, as install.sh runs it, against a temporary root."""
        with tempfile.TemporaryDirectory() as root:
            release = make_release(root, VERSION)
            systemctl = os.path.join(root, "systemctl")
            with open(systemctl, "w") as f:
                f.write('#!/bin/sh\necho "$*" >> "$(dirname "$0")/systemctl.log"\n')
            os.chmod(systemctl, 0o755)
            env = dict(os.environ, MASON_UDM_ROOT=root, MASON_UDM_SYSTEMCTL=systemctl)
            env.pop("PYTHONPATH", None)
            result = subprocess.run([os.path.join(release, "bin", "mason-udm-conditioner"), "setup",
                                     "--ifaces", "br5:test1"], capture_output=True, text=True, env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("Pairing key: masonudm1:", result.stdout)
            persist = os.path.join(root, "persistent", "mason-udm-conditioner")
            self.assertEqual(os.readlink(os.path.join(persist, "current")), os.path.join("releases", VERSION))
            self.assertTrue(os.path.exists(os.path.join(root, "etc", "systemd", "system",
                                                        "mason-udm-conditioner.service")))


if __name__ == "__main__":
    unittest.main()
