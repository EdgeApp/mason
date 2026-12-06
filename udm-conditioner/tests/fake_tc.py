"""A fake tc for the shaper tests.

FakeTc applies each batch line to a model of the two IFBs - per-device filters, HTB rates and netem
arguments - so a test checks what the kernel would end up holding, not the exact lines. FakeRun
stands in for tc.run, answering each command from a table and recording it.
"""
import ipaddress
import re
from unittest import mock

from mason_udm_conditioner import tc

A = "192.0.2.10"
B = "192.0.2.20"
NET = ipaddress.ip_network("192.0.2.0/24")


class FakeTc:
    def __init__(self):
        self.filters = {}  # (dev, prio) -> (direction match, ip, flowid)
        self.rates = {}  # (dev, classid) -> kbit
        self.netem = {}  # (dev, classid) -> netem arguments
        self.batches = []
        self.stderr = ""  # what the next batches report

    def batch(self, lines):
        self.batches.append(lines)
        for line in lines:
            self.apply(line)
        return 0.0, self.stderr

    def apply(self, line):
        m = re.match(r"filter delete dev (\S+) parent 1: prio (\d+)$", line)
        if m:
            self.filters.pop((m.group(1), int(m.group(2))), None)
            return
        m = re.match(r"filter add dev (\S+) parent 1: protocol ip prio (\d+) u32 match ip (dst|src) (\S+)/32 flowid (\S+)$", line)
        if m:
            key = (m.group(1), int(m.group(2)))
            assert key not in self.filters, f"duplicate filter: {line}"
            self.filters[key] = (m.group(3), m.group(4), m.group(5))
            return
        m = re.match(r"class change dev (\S+) parent 1: classid (\S+) htb rate (\d+)kbit ", line)
        if m:
            self.rates[(m.group(1), m.group(2))] = int(m.group(3))
            return
        m = re.match(r"qdisc change dev (\S+) parent (\S+) handle \S+ netem (.*)$", line)
        if m:
            self.netem[(m.group(1), m.group(2))] = m.group(3)
            return
        raise AssertionError(f"unexpected tc line: {line}")

    def side(self, dev, ip):
        """(kbit, netem args) applied to ip on one IFB, or None when no filter classifies it."""
        found = [(p, f) for (d, p), f in self.filters.items() if d == dev and f[1] == ip]
        if not found:
            return None
        assert len(found) == 1, found
        _prio, (match, _ip, flowid) = found[0]
        assert match == ("dst" if dev == tc.DEV_DOWN else "src")
        return self.rates[(dev, flowid)], self.netem[(dev, flowid)]

    def down(self, ip):
        return self.side(tc.DEV_DOWN, ip)

    def up(self, ip):
        return self.side(tc.DEV_UP, ip)

    def filter_lines_in_last_batch(self):
        return [line for line in self.batches[-1] if line.startswith("filter")]


class FakeRun:
    """tc.run's stand-in: each command's answer is the first entry of `answers` whose key is a
    prefix of the command's words, else (0, "", "")."""

    def __init__(self, answers=None):
        self.answers = dict(answers or {})
        self.calls = []

    def __call__(self, args, stdin=None):
        self.calls.append((list(args), stdin))
        words = " ".join(args)
        for key, answer in self.answers.items():
            if words.startswith(key):
                return answer
        return 0, "", ""

    def commands(self):
        return [" ".join(args) for args, _stdin in self.calls]


def patch_tc(test, batch, ifindex=lambda name: 1, subnets=None, present=()):
    """Patch the tc layer for a Shaper test: batches go to `batch`, nothing else touches the host."""
    nets = {"br10": NET} if subnets is None else subnets
    patches = [
        mock.patch.object(tc, "tc_batch", batch),
        mock.patch.object(tc, "read_ifindex", lambda name: ifindex(name)),
        mock.patch.object(tc, "present_ifaces", lambda ifaces: [i for i in ifaces if i in present]),
        mock.patch.object(tc, "iface_subnets", lambda ifaces: dict(nets)),
        mock.patch.object(tc, "build_baseline", lambda ifaces: None),
        mock.patch.object(tc, "teardown_baseline", lambda ifaces: None),
        mock.patch.object(tc, "attach_hooks", lambda iface: None),
        mock.patch.object(tc, "ifb_tree_intact", lambda: True),
        mock.patch.object(tc, "unhooked_ifaces", lambda ifaces: []),
    ]
    for p in patches:
        p.start()
        test.addCleanup(p.stop)
