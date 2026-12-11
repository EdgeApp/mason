"""Gateway setup: what Mason's install.sh runs after unpacking a release, and the boot hook's restore.

mason-udm-conditioner setup [--ifaces <bridge[:label],…>] [--port <n>] [--new-key]
  points `current` at this release, migrates a 1.x udm-conditioner, makes the certificate once,
  writes `env` and the unit, (re)starts the service, installs the on_boot.d hook when
  /data/on_boot.d exists, and prints the pairing key (or which master it is paired to).
mason-udm-conditioner restore
  the boot hook's command: puts the unit back if a UniFi OS update removed it, and starts the
  service. Offline: it uses only the kept `current` release and `env`.
mason-udm-conditioner uninstall
  stops the service and removes the unit and the hook, keeping /persistent/mason-udm-conditioner.

MASON_UDM_ROOT (default /) is the root under which /persistent, /etc and /data are resolved, and
MASON_UDM_SYSTEMCTL replaces systemctl, so the tests run all three against a temporary root.
"""
import os
import py_compile
import re
import shutil
import socket
import subprocess
import time

from . import VERSION
from .auth import Auth
from .store import Store
from .validate import as_ifaces

NAME = "mason-udm-conditioner"
PERSIST = "/persistent/mason-udm-conditioner"
UNIT = f"{NAME}.service"
HOOK = "10-mason-udm-conditioner.sh"
OLD_UNIT = "udm-conditioner.service"
DEFAULT_PORT = 10443
ACTIVE_WAIT_S = 10
NO_HOOK_NOTE = ("The service survives UniFi OS updates by itself. There is no /data/on_boot.d "
                "(unifi-common's on-boot runner), so no boot hook: if an update ever removes the "
                "service, re-run this install command.")
USAGE = ("usage: mason-udm-conditioner setup [--ifaces <bridge[:label],…>] [--port <n>] [--new-key]\n"
         "       mason-udm-conditioner restore | uninstall")


class SetupError(Exception):
    """A refusal to print and exit 1 with."""


def as_setup_args(argv):
    """setup's words: {ifaces, port, newKey}. --ifaces and --port also take the =value form."""
    args = {"ifaces": None, "port": None, "newKey": False}
    words = list(argv)
    while words:
        word = words.pop(0)
        flag, eq, value = word.partition("=")
        if flag in ("--ifaces", "--port"):
            if not eq:
                if not words:
                    raise SetupError(f"{flag} needs a value\n{USAGE}")
                value = words.pop(0)
            key = flag[2:]
            if key == "port":
                value = as_setup_port(value)
            args[key] = value
        elif word == "--new-key":
            args["newKey"] = True
        else:
            raise SetupError(f"Unknown setup option {word}\n{USAGE}")
    return args


def as_setup_port(raw):
    try:
        port = int(raw)
    except ValueError:
        raise SetupError(f'Expected --port to be a port number, got "{raw}"')
    if not 0 < port < 65536:
        raise SetupError(f"Expected --port to be a port number, got {port}")
    return port


def read_env(path):
    """A KEY=value file (the env file, or a unit's Environment= lines once stripped): {KEY: value}."""
    values = {}
    try:
        with open(path) as f:
            lines = f.read().splitlines()
    except FileNotFoundError:
        return values
    for line in lines:
        line = line.strip()
        if line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        values[key.strip()] = value.strip().strip('"')
    return values


def unit_environment(path):
    """The Environment= assignments of a systemd unit file, the last one of each name winning."""
    values = {}
    try:
        with open(path) as f:
            lines = f.read().splitlines()
    except FileNotFoundError:
        return values
    for line in lines:
        line = line.strip()
        if not line.startswith("Environment="):
            continue
        for assignment in re.findall(r'"[^"]*"|\S+', line[len("Environment="):]):
            key, eq, value = assignment.strip('"').partition("=")
            if eq:
                values[key] = value
    return values


def release_of(module_file):
    """The release directory a module runs from: <release>/lib/mason_udm_conditioner/<module>.py."""
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(module_file))))


class Gateway:
    """The gateway's files and services, under `root`. `run` runs a command and returns its
    CompletedProcess; `addresses` returns the gateway's IPv4 addresses, the one to print first."""

    def __init__(self, root="/", systemctl="systemctl", run=None, addresses=None, out=print,
                 sleep=time.sleep, clock=time.monotonic):
        self.root = root
        self.persist = self.path(PERSIST)
        self.systemctl_bin = systemctl
        self.run = run or (lambda cmd: subprocess.run(cmd, capture_output=True, text=True))
        self.addresses = addresses or gateway_addresses
        self.out = out
        self.sleep = sleep
        self.clock = clock

    def path(self, absolute):
        return os.path.join(self.root, absolute.lstrip("/"))

    @property
    def unit_path(self):
        return self.path(f"/etc/systemd/system/{UNIT}")

    @property
    def old_unit_path(self):
        return self.path(f"/etc/systemd/system/{OLD_UNIT}")

    @property
    def boot_dir(self):
        return self.path("/data/on_boot.d")

    @property
    def env_path(self):
        return os.path.join(self.persist, "env")

    @property
    def current(self):
        return os.path.join(self.persist, "current")

    def systemctl(self, *args, check=True):
        result = self.run([self.systemctl_bin, *args])
        if check and result.returncode != 0:
            detail = (result.stderr or result.stdout or "").strip()
            raise SetupError(f"systemctl {' '.join(args)} failed{': ' + detail if detail else ''}")
        return result

    def active(self, unit=NAME):
        return self.systemctl("is-active", "-q", unit, check=False).returncode == 0

    def render(self, release, name):
        """A file of the release's share/, with its /persistent paths moved under the root."""
        with open(os.path.join(release, "share", name)) as f:
            return f.read().replace(PERSIST, self.persist)

    def write_unit(self, release):
        """Writes the unit when it is missing or differs from the release's; True when it did."""
        text = self.render(release, UNIT)
        try:
            with open(self.unit_path) as f:
                if f.read() == text:
                    return False
        except FileNotFoundError:
            pass
        write_file(self.unit_path, text, 0o644)
        return True

    def auth(self):
        env = read_env(self.env_path)
        return Auth(Store(env.get("COND_STATE_DIR", os.path.join(self.persist, "state"))),
                    env.get("COND_CERT", os.path.join(self.persist, "cert.pem")))

    # setup

    def setup(self, release, args):
        version = os.path.basename(release)
        if os.path.dirname(os.path.realpath(release)) != os.path.realpath(os.path.join(self.persist, "releases")):
            raise SetupError(f"setup runs from a release in {self.persist}/releases, not from {release}")
        env = read_env(self.env_path)
        old_env = unit_environment(self.old_unit_path)
        spec = args["ifaces"] or env.get("COND_IFACES") or old_env.get("COND_IFACES")
        if not spec:
            raise SetupError("--ifaces is required on first install: the test VLAN bridges to shape, "
                             "for example --ifaces br5:test1,br6:test2")
        try:
            ifaces, labels = as_ifaces(spec)
        except ValueError as e:
            raise SetupError(str(e))
        port = args["port"] or as_setup_port(env.get("COND_PORT", DEFAULT_PORT))

        self.compile(release)
        self.point_current(version)
        if os.path.exists(self.old_unit_path):
            self.migrate()
        self.make_cert()
        env.update({"COND_IFACES": spec, "COND_PORT": str(port)})
        if self.persist != PERSIST:
            # A root other than / (the tests): the service finds its files under it.
            env.setdefault("COND_CERT", os.path.join(self.persist, "cert.pem"))
            env.setdefault("COND_KEY", os.path.join(self.persist, "key.pem"))
            env.setdefault("COND_STATE_DIR", os.path.join(self.persist, "state"))
        write_file(self.env_path, "".join(f"{k}={v}\n" for k, v in env.items()), 0o644)
        # The key is made before the service starts, so the two never make different ones.
        auth = self.auth()
        key = auth.new_key() if args["newKey"] else auth.ensure_key()
        self.write_unit(release)
        self.systemctl("daemon-reload")
        self.systemctl("enable", NAME)
        self.systemctl("restart", NAME)
        self.wait_active()
        hooked = self.install_hook(release)

        shaping = ", ".join(f"{i} ({labels[i]})" if labels[i] else i for i in ifaces)
        addresses = self.addresses()
        where = f"{addresses[0]}:{port}" if addresses else f"port {port}"
        self.out(f"Mason UDM conditioner {VERSION} is running on {where}, shaping {shaping}.")
        self.out(f"The service survives UniFi OS updates by itself. Installed the boot hook "
                 f"{self.boot_dir}/{HOOK}, which puts it back at boot where unifi-common's on-boot "
                 "runner runs that directory; otherwise, if an update ever removes the service, re-run "
                 "this install command." if hooked else NO_HOOK_NOTE)
        if key is not None:
            self.out(f"Pairing key: {key}")
            self.out("Pair it in Mason: Admin → Nodes → Pair a node")
        else:
            self.out(f"Already paired to {auth.paired().get('masterId')}")

    def compile(self, release):
        lib = os.path.join(release, "lib", "mason_udm_conditioner")
        for name in sorted(os.listdir(lib)):
            if name.endswith(".py"):
                try:
                    py_compile.compile(os.path.join(lib, name), doraise=True)
                except py_compile.PyCompileError as e:
                    raise SetupError(f"{name} does not compile with this python3, so {NAME} stays on "
                                     f"the release it was running: {e.msg.strip()}")

    def point_current(self, version):
        """Repoints `current` in one rename, so it always names a whole release."""
        tmp = f"{self.current}.new"
        if os.path.lexists(tmp):
            os.unlink(tmp)
        os.symlink(os.path.join("releases", version), tmp)
        os.replace(tmp, self.current)

    def migrate(self):
        """Stops and disables a 1.x udm-conditioner and removes its unit. Its ExecStopPost tears its
        hooks down; /persistent/udm-conditioner stays."""
        self.systemctl("stop", "udm-conditioner", check=False)
        self.systemctl("disable", "udm-conditioner", check=False)
        os.unlink(self.old_unit_path)
        dropins = f"{self.old_unit_path}.d"
        if os.path.isdir(dropins):
            shutil.rmtree(dropins)
        self.out(f"Migrated udm-conditioner 1.x: stopped and removed its unit; {self.path('/persistent/udm-conditioner')} is kept.")

    def make_cert(self):
        cert = os.path.join(self.persist, "cert.pem")
        key = os.path.join(self.persist, "key.pem")
        if os.path.exists(cert) and os.path.exists(key):
            return
        san = ",".join(f"IP:{a}" for a in self.addresses()) or "IP:127.0.0.1"
        result = self.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650",
                           "-keyout", key, "-out", cert, "-subj", f"/CN={NAME}",
                           "-addext", f"subjectAltName={san}"])
        if result.returncode != 0:
            raise SetupError(f"openssl could not make the certificate: {(result.stderr or '').strip()}")
        os.chmod(key, 0o600)

    def wait_active(self):
        deadline = self.clock() + ACTIVE_WAIT_S
        while not self.active():
            if self.clock() >= deadline:
                status = self.systemctl("status", "--no-pager", "--lines=10", NAME, check=False)
                raise SetupError(f"{NAME} did not become active within {ACTIVE_WAIT_S} s:\n"
                                 f"{(status.stdout or '').strip()}")
            self.sleep(0.5)

    def install_hook(self, release):
        """Copies the on_boot.d hook in, replacing it every run; False when there is no on_boot.d."""
        if not os.path.isdir(self.boot_dir):
            return False
        write_file(os.path.join(self.boot_dir, HOOK), self.render(release, HOOK), 0o755)
        return True

    # restore and uninstall

    def restore(self):
        """The boot hook's command: the unit back from the `current` release if it is missing or
        differs, and the service started.
        Nothing else is touched, and nothing is downloaded."""
        release = os.path.realpath(self.current)
        if not os.path.isfile(os.path.join(release, "share", UNIT)):
            raise SetupError(f"{self.current} is not a {NAME} release: run the install command again")
        if self.write_unit(release):
            self.systemctl("daemon-reload")
            self.systemctl("enable", NAME)
            self.out(f"Restored {self.unit_path}")
        if not self.active():
            self.systemctl("start", NAME)
            self.out(f"Started {NAME} {os.path.basename(release)}")

    def uninstall(self):
        self.systemctl("stop", NAME, check=False)
        self.systemctl("disable", NAME, check=False)
        removed = []
        for path in (self.unit_path, os.path.join(self.boot_dir, HOOK)):
            if os.path.lexists(path):
                os.unlink(path)
                removed.append(path)
        self.systemctl("daemon-reload", check=False)
        what = " and ".join(removed) if removed else "nothing (no unit or hook was installed)"
        self.out(f"Stopped {NAME} and removed {what}. {self.persist} is kept: the certificate, "
                 "the pairing, env and the releases.")


def write_file(path, text, mode):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        f.write(text)
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def gateway_addresses(run=None):
    """The gateway's IPv4 addresses: br0's (the main LAN, where Mason reaches it) first, then the
    other global ones. Where `ip` is missing, the address the default route leaves from."""
    run = run or (lambda cmd: subprocess.run(cmd, capture_output=True, text=True))
    found = []
    for cmd in (["ip", "-4", "-o", "addr", "show", "dev", "br0"],
                ["ip", "-4", "-o", "addr", "show", "scope", "global"]):
        try:
            result = run(cmd)
        except OSError:
            break
        if result.returncode == 0:
            for address in re.findall(r"\binet (\d+\.\d+\.\d+\.\d+)/", result.stdout):
                if address not in found:
                    found.append(address)
    if not found:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(("192.0.2.1", 9))  # no packet is sent; this only picks the route
                found.append(s.getsockname()[0])
        except OSError:
            pass
    return found


def main(command, argv, env, module_file=__file__, out=print):
    root = env.get("MASON_UDM_ROOT") or "/"
    gateway = Gateway(root, env.get("MASON_UDM_SYSTEMCTL") or "systemctl", out=out)
    if command == "setup":
        gateway.setup(release_of(module_file), as_setup_args(argv))
    elif argv:
        raise SetupError(USAGE)
    elif command == "restore":
        gateway.restore()
    else:
        gateway.uninstall()
    return 0
