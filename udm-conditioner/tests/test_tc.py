"""tc plumbing: arithmetic, the commands the baseline runs, and the host reads, against FakeRun."""
import ipaddress
import os
import subprocess
import tempfile
import unittest
from unittest import mock

from mason_udm_conditioner import tc
from tests.fake_tc import FakeRun


class ArithmeticTest(unittest.TestCase):
    def test_rates(self):
        self.assertEqual(tc.mbit_to_kbit(0), tc.UNCAPPED_KBIT)
        self.assertEqual(tc.mbit_to_kbit(0.0001), 1)
        self.assertEqual(tc.mbit_to_kbit(1.5), 1500)
        self.assertEqual(tc.burst_bytes(1000), tc.MTU + 100)
        self.assertEqual(tc.burst_bytes(tc.UNCAPPED_KBIT), 1250000)
        self.assertEqual(tc.quantum_bytes(8), tc.MTU)
        self.assertEqual(tc.quantum_bytes(tc.UNCAPPED_KBIT), 200000)
        self.assertEqual(tc.netem_limit(1000, 0, 0), 32)
        self.assertEqual(tc.netem_limit(tc.UNCAPPED_KBIT, 10000, 0), 200000)

    def test_netem_args(self):
        p = {"rateKbit": 1000, "delayMs": 0, "jitterMs": 0, "lossPct": 0}
        self.assertEqual(tc.netem_args(p), "limit 32")
        self.assertEqual(tc.netem_args({**p, "jitterMs": 2}), "delay 0ms 2ms limit 32")
        self.assertEqual(tc.netem_args({**p, "delayMs": 1.5, "lossPct": 0.25}), "delay 1.5ms loss 0.25% limit 32")

    def test_slot_names(self):
        self.assertEqual((tc.class_id(3), tc.netem_handle(3), tc.filter_prio(3)), ("1:3", "103:", 13))
        self.assertEqual(tc.sides_for("both"), ("down", "up"))

    def test_filter_lines_match_by_direction(self):
        self.assertEqual(tc.filter_lines(tc.DEV_DOWN, 2, "192.0.2.1"), [
            f"filter delete dev {tc.DEV_DOWN} parent 1: prio 12",
            f"filter add dev {tc.DEV_DOWN} parent 1: protocol ip prio 12 u32 match ip dst 192.0.2.1/32 flowid 1:2",
        ])
        self.assertIn("match ip src 192.0.2.1/32", tc.filter_lines(tc.DEV_UP, 2, "192.0.2.1")[1])
        self.assertEqual(len(tc.filter_lines(tc.DEV_UP, 2, None)), 1)

    def test_real_errors(self):
        self.assertEqual(tc.real_errors(""), [])
        self.assertEqual(tc.real_errors("Cannot find device\nError: bad\n\n"), ["Error: bad"])


class CommandTest(unittest.TestCase):
    def setUp(self):
        self.run = FakeRun()
        p = mock.patch.object(tc, "run", self.run)
        p.start()
        self.addCleanup(p.stop)
        self.sys = tempfile.TemporaryDirectory()
        self.addCleanup(self.sys.cleanup)
        p = mock.patch.object(tc, "SYS_NET", self.sys.name)
        p.start()
        self.addCleanup(p.stop)

    def netdev(self, name, index):
        os.makedirs(os.path.join(self.sys.name, name), exist_ok=True)
        with open(os.path.join(self.sys.name, name, "ifindex"), "w") as f:
            f.write(f"{index}\n")

    def test_read_ifindex_and_present_ifaces(self):
        self.netdev("br5", 12)
        os.makedirs(os.path.join(self.sys.name, "br6"))
        self.assertEqual(tc.read_ifindex("br5"), 12)
        self.assertIsNone(tc.read_ifindex("br6"))  # no ifindex file
        self.assertIsNone(tc.read_ifindex("br7"))
        self.assertEqual(tc.present_ifaces(["br5", "br6", "br7"]), ["br5", "br6"])

    def test_must_raises_with_the_command_and_its_error(self):
        self.run.answers["ip link add"] = (2, "", "RTNETLINK answers: File exists\n")
        with self.assertRaisesRegex(RuntimeError, "ip link add x: RTNETLINK answers: File exists"):
            tc.must(["ip", "link", "add", "x"])
        self.run.answers["ip link set"] = (1, "only stdout\n", "")
        with self.assertRaisesRegex(RuntimeError, "only stdout"):
            tc.must(["ip", "link", "set", "x"])
        self.assertEqual(tc.must(["ip", "addr"]), "")
        tc.quiet(["ip", "link", "add", "x"])

    def test_tc_batch_sends_one_invocation(self):
        self.assertEqual(tc.tc_batch([]), (0.0, ""))
        self.assertEqual(self.run.calls, [])
        self.run.answers["tc -force -batch -"] = (1, "", "Error: x\n")
        ms, err = tc.tc_batch(["a", "b"])
        self.assertGreaterEqual(ms, 0)
        self.assertEqual(err, "Error: x\n")
        self.assertEqual(self.run.calls, [(["tc", "-force", "-batch", "-"], "a\nb\n")])

    def test_build_baseline_builds_both_ifbs_and_hooks_present_bridges(self):
        self.netdev("br5", 5)
        tc.build_baseline(["br5", "br6"])
        cmds = self.run.commands()
        self.assertEqual(cmds[:len(tc.MODULES)], [f"modprobe {m}" for m in tc.MODULES])
        self.assertIn("tc qdisc del dev br5 clsact", cmds)
        self.assertIn(f"ip link del {tc.DEV_DOWN}", cmds)
        self.assertIn(f"ip link add {tc.DEV_UP} type ifb", cmds)
        [batch] = [stdin for args, stdin in self.run.calls if args[:2] == ["tc", "-force"]]
        lines = batch.splitlines()
        self.assertEqual(len(lines), 2 * (2 + 2 * tc.SLOTS))
        self.assertIn(f"qdisc add dev {tc.DEV_DOWN} root handle 1: htb default 9999", lines)
        self.assertIn(f"qdisc add dev {tc.DEV_UP} parent 1:32 handle 132: netem limit 1000", lines)
        self.assertIn(f"tc filter add dev br5 egress protocol all prio 1 basic action mirred egress redirect dev {tc.DEV_DOWN}", cmds)
        self.assertIn(f"tc filter add dev br5 ingress protocol all prio 1 basic action mirred egress redirect dev {tc.DEV_UP}", cmds)
        self.assertFalse(any("br6" in c for c in cmds))

    def test_a_failed_tree_build_raises(self):
        self.run.answers["tc -force -batch -"] = (1, "", "Error: Specified qdisc not found.\n")
        with self.assertRaisesRegex(RuntimeError, "Failed to build shaping tree"):
            tc.build_ifb_tree()

    def test_teardown_removes_hooks_and_ifbs(self):
        self.netdev("br5", 5)
        tc.teardown_baseline(["br5", "br6"])
        self.assertEqual(self.run.commands(), ["tc qdisc del dev br5 clsact", f"ip link del {tc.DEV_DOWN}",
                                               f"ip link del {tc.DEV_UP}"])

    def test_ifb_tree_intact(self):
        self.run.answers["tc qdisc show"] = (0, "qdisc htb 1: root\n", "")
        self.assertTrue(tc.ifb_tree_intact())
        self.run.answers["tc qdisc show"] = (0, "qdisc noqueue 0: root\n", "")
        self.assertFalse(tc.ifb_tree_intact())
        self.run.answers["tc qdisc show"] = (1, "", "Cannot find device\n")
        self.assertFalse(tc.ifb_tree_intact())

    def test_unhooked_ifaces(self):
        for name in ("br5", "br6", "br7"):
            self.netdev(name, 1)
        self.run.answers["tc filter show dev br5 egress"] = (0, f"... redirect to device {tc.DEV_DOWN}", "")
        self.run.answers["tc filter show dev br5 ingress"] = (0, f"... redirect to device {tc.DEV_UP}", "")
        self.run.answers["tc filter show dev br6 egress"] = (0, f"... redirect to device {tc.DEV_DOWN}", "")
        self.assertEqual(tc.unhooked_ifaces(["br5", "br6", "br7", "br8"]), ["br6", "br7"])

    def test_iface_subnets(self):
        self.netdev("br5", 1)
        self.netdev("br6", 2)
        self.run.answers["ip -4 -o addr show dev br5"] = (
            0, "9: br5    inet 10.10.5.1/24 brd 10.10.5.255 scope global br5\n", "")
        self.assertEqual(tc.iface_subnets(["br5", "br6"]), {"br5": ipaddress.ip_network("10.10.5.0/24")})

    def test_class_stats(self):
        self.run.answers[f"tc -s class show dev {tc.DEV_DOWN}"] = (0, "down counters", "")
        self.run.answers[f"tc -s class show dev {tc.DEV_UP}"] = (0, "up counters", "")
        self.assertEqual(tc.class_stats(), {"down": "down counters", "up": "up counters"})


class RunTest(unittest.TestCase):
    def test_run_returns_code_stdout_and_stderr(self):
        with mock.patch.object(subprocess, "run") as sp:
            sp.return_value = subprocess.CompletedProcess(["x"], 3, "out", "err")
            self.assertEqual(tc.run(["x"], stdin="in"), (3, "out", "err"))
        sp.assert_called_once_with(["x"], input="in", capture_output=True, text=True)

    def test_run_executes_a_real_command(self):
        self.assertEqual(tc.run(["sh", "-c", "cat; echo e >&2; exit 4"], stdin="i"), (4, "i", "e\n"))


if __name__ == "__main__":
    unittest.main()
