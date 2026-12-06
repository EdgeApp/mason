"""The Shaper against a fake tc: sides, merge, slots, rebuilds, restarts and the reconciler."""
import json
import os
import tempfile
import threading
import unittest
from unittest import mock

from mason_udm_conditioner import shaper as shaper_mod
from mason_udm_conditioner import tc
from mason_udm_conditioner.shaper import Shaper
from mason_udm_conditioner.validate import as_shape_request
from tests.fake_tc import A, B, FakeTc, patch_tc


class ShaperTestCase(unittest.TestCase):
    ifaces = ["br10"]

    def setUp(self):
        self.tc = FakeTc()
        self.ifindex = 1
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.state = os.path.join(self.dir.name, "run", "shapes.json")
        self.logs = []
        patch_tc(self, lambda lines: self.tc.batch(lines), ifindex=lambda name: self.ifindex, present=("br10",))
        p = mock.patch.object(shaper_mod, "log", self.logs.append)
        p.start()
        self.addCleanup(p.stop)
        self.shaper = Shaper(self.ifaces, {"br10": "test-a"}, self.state)
        self.shaper.init()

    def post(self, body):
        shapes, merge = as_shape_request(body)
        return self.shaper.set_shapes(shapes, merge)


class ShaperTest(ShaperTestCase):
    def test_both_sets_each_side_alike(self):
        self.post({"shapes": [{"ip": A, "mbit": 2, "latencyMs": 50}]})
        self.assertEqual(self.tc.down(A), (2000, "delay 50ms limit 34"))
        self.assertEqual(self.tc.up(A), (2000, "delay 50ms limit 34"))

    def test_merge_sets_one_side_and_keeps_the_other(self):
        self.post({"merge": True, "shapes": [{"ip": A, "direction": "down", "mbit": 20, "latencyMs": 40}]})
        self.post({"merge": True, "shapes": [{"ip": A, "direction": "up", "mbit": 1, "lossPct": 5}]})
        self.assertEqual(self.tc.down(A), (20000, "delay 40ms limit 317"))
        self.assertEqual(self.tc.up(A), (1000, "loss 5% limit 32"))
        [view] = self.shaper.list()
        self.assertEqual(view["down"], {"latencyMs": 40, "jitterMs": 0, "mbit": 20, "lossPct": 0})
        self.assertEqual(view["up"], {"latencyMs": 0, "jitterMs": 0, "mbit": 1, "lossPct": 5})
        self.assertEqual(view["expectedRttDeltaMs"], 40)

    def test_two_entries_for_one_ip_combine_in_one_request(self):
        r = self.post({"shapes": [
            {"ip": A, "direction": "down", "mbit": 50},
            {"ip": A, "direction": "up", "mbit": 5, "latencyMs": 10},
        ]})
        self.assertEqual(len(r["applied"]), 1)
        self.assertEqual(self.tc.down(A)[0], 50000)
        self.assertEqual(self.tc.up(A), (5000, "delay 10ms limit 67"))

    def test_later_entries_override_earlier_ones_for_their_sides(self):
        self.post({"shapes": [
            {"ip": A, "mbit": 10},
            {"ip": A, "direction": "up", "mbit": 1},
        ]})
        self.assertEqual(self.tc.down(A)[0], 10000)
        self.assertEqual(self.tc.up(A)[0], 1000)

    def test_one_side_only_leaves_the_other_unclassified(self):
        self.post({"shapes": [{"ip": A, "direction": "up", "mbit": 3}]})
        self.assertIsNone(self.tc.down(A))
        self.assertEqual(self.tc.up(A)[0], 3000)
        [view] = self.shaper.list()
        self.assertIsNone(view["down"])

    def test_empty_entry_with_direction_clears_that_side_only(self):
        self.post({"shapes": [{"ip": A, "mbit": 4}]})
        r = self.post({"merge": True, "shapes": [{"ip": A, "direction": "up"}]})
        self.assertEqual(r["cleared"], [])
        self.assertEqual(self.tc.down(A)[0], 4000)
        self.assertIsNone(self.tc.up(A))
        r = self.post({"merge": True, "shapes": [{"ip": A}]})
        self.assertEqual(r["cleared"], [A])
        self.assertIsNone(self.tc.down(A))
        self.assertEqual(self.tc.filters, {})
        self.assertEqual(self.shaper.list(), [])

    def test_clearing_the_last_side_clears_the_ip(self):
        self.post({"shapes": [{"ip": A, "direction": "down", "mbit": 4}]})
        r = self.post({"merge": True, "shapes": [{"ip": A, "direction": "down"}]})
        self.assertEqual(r["cleared"], [A])
        self.assertEqual(self.tc.filters, {})

    def test_without_merge_the_request_is_the_whole_set(self):
        self.post({"shapes": [{"ip": A, "mbit": 4}, {"ip": B, "direction": "up", "mbit": 2}]})
        r = self.post({"shapes": [{"ip": B, "direction": "down", "mbit": 8}]})
        self.assertEqual(r["cleared"], [A])
        self.assertIsNone(self.tc.down(A))
        self.assertEqual(self.tc.down(B)[0], 8000)
        # Without merge, B's earlier upload shape is not carried over.
        self.assertIsNone(self.tc.up(B))

    def test_merge_leaves_other_devices_alone(self):
        self.post({"shapes": [{"ip": A, "mbit": 4}]})
        self.post({"merge": True, "shapes": [{"ip": B, "direction": "down", "mbit": 9}]})
        self.assertEqual(self.tc.down(A)[0], 4000)
        self.assertEqual(self.tc.up(A)[0], 4000)
        self.assertEqual(self.tc.down(B)[0], 9000)

    def test_changing_one_side_never_touches_the_other_sides_filter(self):
        self.post({"shapes": [{"ip": A, "mbit": 4}]})
        self.post({"merge": True, "shapes": [{"ip": A, "direction": "up", "mbit": 1}]})
        self.assertEqual(self.tc.filter_lines_in_last_batch(), [])
        self.post({"merge": True, "shapes": [{"ip": A, "direction": "up"}]})
        self.assertTrue(all(tc.DEV_UP in line for line in self.tc.filter_lines_in_last_batch()))

    def test_a_reused_slot_carries_nothing_from_its_last_device(self):
        self.post({"shapes": [{"ip": A, "mbit": 4, "latencyMs": 100}]})
        self.post({"shapes": []})
        self.post({"shapes": [{"ip": B, "direction": "up", "mbit": 2}]})
        [view] = self.shaper.list()
        self.assertEqual(view["slot"], 1)
        self.assertIsNone(self.tc.down(A))
        self.assertIsNone(self.tc.down(B))
        self.assertEqual(self.tc.rates[(tc.DEV_DOWN, "1:1")], tc.UNCAPPED_KBIT)
        self.assertEqual(self.tc.netem[(tc.DEV_DOWN, "1:1")], "limit 1000")

    def test_a_rebuild_restores_each_side_under_merge(self):
        self.post({"shapes": [{"ip": A, "direction": "down", "mbit": 6}, {"ip": A, "direction": "up", "mbit": 2}]})
        self.tc.filters.clear()  # the tree was rebuilt behind the shaper's back
        self.ifindex = 2
        r = self.post({"merge": True, "shapes": [{"ip": B, "mbit": 3}]})
        self.assertIn("Shaping tree was missing and has been rebuilt", r["warnings"])
        self.assertEqual(self.tc.down(A)[0], 6000)
        self.assertEqual(self.tc.up(A)[0], 2000)
        self.assertEqual(self.tc.down(B)[0], 3000)

    def test_a_rebuild_without_merge_reports_the_lost_shapes_cleared(self):
        self.post({"shapes": [{"ip": A, "mbit": 6}]})
        self.tc.filters.clear()
        self.ifindex = 2
        r = self.post({"shapes": [{"ip": B, "mbit": 3}]})
        self.assertEqual(r["cleared"], [A])
        self.assertIsNone(self.tc.down(A))

    def test_a_recreated_bridge_gets_its_hooks_back(self):
        self.shaper.ifaces = ["br10", "br20"]
        self.shaper.hooked_index = {"br10": 1, "br20": 1}
        hooked = []
        with mock.patch.object(tc, "read_ifindex", lambda name: 7 if name == "br20" else 1), \
                mock.patch.object(tc, "attach_hooks", hooked.append):
            r = self.post({"shapes": [{"ip": A, "mbit": 1}]})
        self.assertEqual(hooked, ["br20"])
        self.assertEqual(self.shaper.hooked_index["br20"], 7)
        self.assertIn("Re-attached shaping hooks to br20", r["warnings"])

    def test_the_thirty_third_device_is_dropped_with_a_warning(self):
        ips = [f"192.0.2.{n}" for n in range(1, tc.SLOTS + 2)]
        r = self.post({"shapes": [{"ip": ip, "mbit": 1} for ip in ips]})
        self.assertEqual(len(r["applied"]), tc.SLOTS)
        self.assertEqual(r["warnings"], [f"No free slot for {ips[-1]}; {tc.SLOTS} shapes is the maximum"])
        self.assertIsNone(self.tc.down(ips[-1]))

    def test_a_device_keeps_its_slot_while_others_come_and_go(self):
        self.post({"shapes": [{"ip": A, "mbit": 1}, {"ip": B, "mbit": 2}]})
        slot_b = self.shaper.slot_of_ip[B]
        self.post({"shapes": [{"ip": B, "mbit": 3}]})
        self.assertEqual(self.shaper.slot_of_ip[B], slot_b)

    def test_benign_tc_misses_are_not_errors(self):
        self.tc.stderr = "RTNETLINK answers: No such file or directory\nWe have an error talking to the kernel\n"
        r = self.post({"shapes": [{"ip": A, "mbit": 1}]})
        self.assertEqual(r["warnings"], [])
        self.assertEqual([a["ip"] for a in r["applied"]], [A])

    def refuse_once(self, stderr):
        """The next batch reports `stderr`; a rebuild leaves a fresh kernel that reports nothing."""
        self.tc.stderr = stderr
        p = mock.patch.object(tc, "build_baseline", lambda ifaces: setattr(self, "tc", FakeTc()))
        p.start()
        self.addCleanup(p.stop)

    def test_a_refused_batch_changes_nothing_and_fails(self):
        self.post({"shapes": [{"ip": A, "mbit": 6}]})
        self.refuse_once("RTNETLINK answers: No such file or directory\nError: Exclusivity flag on, cannot modify.\n")
        with self.assertRaisesRegex(shaper_mod.ShapeError,
                                    r"^tc refused the change, so nothing was changed: "
                                    r"Error: Exclusivity flag on, cannot modify\.$"):
            self.post({"merge": True, "shapes": [{"ip": B, "mbit": 1}, {"ip": A}]})
        # What was in force before is back, in the kernel and in the state; B was never shaped.
        self.assertEqual([a["ip"] for a in self.shaper.list()], [A])
        self.assertEqual(self.tc.down(A)[0], 6000)
        self.assertIsNone(self.tc.down(B))
        self.assertEqual(self.shaper.load_state(), {A: self.shaper.sides_of(self.shaper.active[A])})

    def test_a_refused_batch_whose_put_back_fails_leaves_nothing_shaped_and_says_so(self):
        self.post({"shapes": [{"ip": A, "mbit": 6}]})
        self.tc.stderr = "Error: no memory\n"
        with mock.patch.object(tc, "build_baseline", lambda ifaces: self.tc.filters.clear()):
            with self.assertRaisesRegex(shaper_mod.ShapeError,
                                        f"Error: no memory; putting back the shapes before it failed too, "
                                        f"so these are now unshaped: {A}$"):
                self.post({"merge": True, "shapes": [{"ip": B, "mbit": 1}]})
        self.assertEqual(self.shaper.list(), [])
        self.assertEqual(self.tc.filters, {})
        self.assertEqual(self.shaper.load_state(), {})

    def test_ip_off_the_shaped_networks_warns(self):
        r = self.post({"shapes": [{"ip": "203.0.113.5", "direction": "up", "mbit": 1}]})
        self.assertTrue(any("not on a shaped network (br10 192.0.2.0/24)" in w for w in r["warnings"]))

    def test_with_no_bridge_present_every_ip_warns(self):
        self.shaper.subnets = {}
        r = self.post({"shapes": [{"ip": A, "mbit": 1}]})
        self.assertTrue(any("none present" in w for w in r["warnings"]))

    def test_clear_and_reset_empty_the_active_set(self):
        self.post({"shapes": [{"ip": A, "mbit": 1}, {"ip": B, "mbit": 1}]})
        self.assertEqual(self.shaper.clear()["cleared"], [A, B])
        self.post({"shapes": [{"ip": A, "mbit": 1}]})
        self.shaper.reset()
        self.assertEqual(self.shaper.list(), [])
        with open(self.state) as f:
            self.assertEqual(json.load(f), {"shapes": []})

    def test_interfaces_reports_each_bridge(self):
        self.shaper.ifaces = ["br10", "br20", "br30"]
        self.shaper.labels = {"br10": "test-a", "br20": None, "br30": "test-c"}
        with mock.patch.object(tc, "present_ifaces", lambda ifaces: ["br10", "br20"]), \
                mock.patch.object(tc, "unhooked_ifaces", lambda ifaces: ["br20"]):
            self.assertEqual(self.shaper.interfaces(), [
                {"name": "br10", "ssid": "test-a", "subnet": "192.0.2.0/24", "present": True, "hooked": True},
                {"name": "br20", "ssid": None, "subnet": None, "present": True, "hooked": False},
                {"name": "br30", "ssid": "test-c", "subnet": None, "present": False, "hooked": False},
            ])

    def test_intact_needs_the_tree_and_every_hook(self):
        self.assertTrue(self.shaper.intact())
        with mock.patch.object(tc, "unhooked_ifaces", lambda ifaces: ["br10"]):
            self.assertFalse(self.shaper.intact())
        with mock.patch.object(tc, "ifb_tree_intact", lambda: False):
            self.assertFalse(self.shaper.intact())


class StateTest(ShaperTestCase):
    def restart(self):
        """What the service does on a restart: the old tree is gone, then serve loads and restores."""
        fresh = Shaper(self.ifaces, {}, self.state)
        saved = fresh.load_state()
        self.tc = FakeTc()
        fresh.init()
        self.shaper = fresh
        return fresh.restore(saved) if saved else 0

    def test_a_restart_relatches_every_side(self):
        self.post({"shapes": [
            {"ip": A, "direction": "down", "mbit": 6, "latencyMs": 30},
            {"ip": A, "direction": "up", "mbit": 2, "lossPct": 1},
            {"ip": B, "direction": "up", "jitterMs": 5, "latencyMs": 10},
        ]})
        before = sorted(self.shaper.list(), key=lambda v: v["ip"])
        self.assertEqual(self.restart(), 2)
        after = sorted(self.shaper.list(), key=lambda v: v["ip"])

        def strip(views):
            return [{k: v for k, v in x.items() if k != "appliedAtMs"} for x in views]
        self.assertEqual(strip(after), strip(before))
        self.assertEqual(self.tc.down(A), (6000, "delay 30ms limit 90"))
        self.assertEqual(self.tc.up(A), (2000, "loss 1% limit 32"))
        self.assertIsNone(self.tc.down(B))
        self.assertTrue(self.tc.up(B)[1].startswith("delay 10ms 5ms "))

    def test_a_restart_after_clearing_restores_nothing(self):
        self.post({"shapes": [{"ip": A, "mbit": 6}]})
        self.post({"shapes": []})
        self.assertEqual(self.restart(), 0)
        self.assertEqual(self.tc.filters, {})

    def test_restore_logs_tc_errors(self):
        self.post({"shapes": [{"ip": A, "mbit": 6}]})
        saved = self.shaper.load_state()
        self.tc.stderr = "Error: something real\n"
        self.assertEqual(self.shaper.restore(saved), 1)
        self.assertIn("restore: Error: something real", self.logs)

    def write_state(self, text):
        os.makedirs(os.path.dirname(self.state), exist_ok=True)
        with open(self.state, "w") as f:
            f.write(text)

    def test_unreadable_state_is_ignored(self):
        for text in ('{"shapes": [{"ip": "nope", "down": {"rateKbit": 1, "delayMs": 0, "jitterMs": 0, "lossPct": 0}}]}',
                     "not json", '{"shapes": 3}', '{"other": []}',
                     '{"shapes": [{"ip": "192.0.2.1", "up": {"rateKbit": 1}}]}',
                     '{"shapes": [{"ip": "192.0.2.1", "up": {"rateKbit": 1, "delayMs": -1, "jitterMs": 0, "lossPct": 0}}]}'):
            self.write_state(text)
            self.assertEqual(self.shaper.load_state(), {}, text)
        self.assertTrue(any(line.startswith("ignoring unreadable") for line in self.logs))
        self.assertTrue(any(line.startswith("ignoring malformed") for line in self.logs))

    def test_missing_state_is_empty_and_an_unshaped_entry_is_skipped(self):
        self.assertTrue(os.path.exists(self.state))
        os.remove(self.state)
        self.assertEqual(self.shaper.load_state(), {})
        self.write_state('{"shapes": [{"ip": "192.0.2.1", "down": null, "up": null}]}')
        self.assertEqual(self.shaper.load_state(), {})

    def test_an_unreadable_state_directory_is_logged(self):
        os.remove(self.state)
        os.makedirs(self.state)  # a directory where the file should be
        self.assertEqual(self.shaper.load_state(), {})
        self.assertTrue(any(line.startswith("ignoring unreadable") for line in self.logs))

    def test_a_failed_save_is_logged_and_shaping_goes_on(self):
        blocker = os.path.join(self.dir.name, "file")
        open(blocker, "w").close()
        self.shaper.state_path = os.path.join(blocker, "shapes.json")
        r = self.post({"shapes": [{"ip": A, "mbit": 1}]})
        self.assertEqual(len(r["applied"]), 1)
        self.assertTrue(any(line.startswith("could not save shaping state") for line in self.logs))


class ReconcileTest(ShaperTestCase):
    def test_an_intact_tree_with_hooks_does_nothing(self):
        batches = len(self.tc.batches)
        self.shaper.reconcile_once()
        self.assertEqual(len(self.tc.batches), batches)

    def test_lost_hooks_are_reattached(self):
        hooked = []
        with mock.patch.object(tc, "unhooked_ifaces", lambda ifaces: ["br10"]), \
                mock.patch.object(tc, "attach_hooks", hooked.append), \
                mock.patch.object(tc, "read_ifindex", lambda name: 9):
            self.shaper.reconcile_once()
        self.assertEqual(hooked, ["br10"])
        self.assertEqual(self.shaper.hooked_index["br10"], 9)
        self.assertIn("reconciler: re-attached shaping hooks to br10", self.logs)

    def test_a_missing_tree_is_rebuilt_and_its_shapes_reapplied(self):
        self.post({"shapes": [{"ip": A, "direction": "down", "mbit": 6}]})
        self.tc = FakeTc()
        with mock.patch.object(tc, "ifb_tree_intact", lambda: False):
            self.shaper.reconcile_once()
        self.assertEqual(self.tc.down(A)[0], 6000)
        self.assertEqual([a["ip"] for a in self.shaper.list()], [A])
        self.assertIn("reconciler: reapplied 1 shape(s)", self.logs)

    def test_a_reapply_that_fails_leaves_the_set_empty(self):
        self.post({"shapes": [{"ip": A, "mbit": 6}]})
        self.tc = FakeTc()
        self.tc.stderr = "Error: no memory\n"
        with mock.patch.object(tc, "ifb_tree_intact", lambda: False):
            self.shaper.reconcile_once()
        self.assertEqual(self.shaper.list(), [])

    def test_a_missing_tree_with_nothing_shaped_is_only_rebuilt(self):
        with mock.patch.object(tc, "ifb_tree_intact", lambda: False):
            self.shaper.reconcile_once()
        self.assertIn("reconciler: shaping tree missing, rebuilding", self.logs)
        self.assertNotIn("reconciler: reapplied 0 shape(s)", self.logs)

    def test_the_loop_survives_a_failed_round_and_stops_on_request(self):
        stop = threading.Event()
        rounds = []

        def once():
            rounds.append(1)
            if len(rounds) == 2:
                stop.set()
            raise RuntimeError("tc vanished")

        self.shaper.reconcile_once = once
        self.shaper.reconcile_forever(interval=0, stop=stop)
        self.assertEqual(len(rounds), 2)
        self.assertEqual(self.logs.count("reconciler failed: tc vanished"), 2)


class LogTest(unittest.TestCase):
    def test_log_prints_a_line(self):
        with mock.patch("builtins.print") as printed:
            shaper_mod.log("hello")
        printed.assert_called_once_with("hello", flush=True)


if __name__ == "__main__":
    unittest.main()
