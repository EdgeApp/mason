"""devices() against fixture neighbour and dnsmasq lease files."""
import os
import unittest
from unittest import mock

from mason_udm_conditioner import tc
from mason_udm_conditioner.devices import devices, read_leases
from tests.fake_tc import FakeRun

FIXTURES = os.path.join(os.path.dirname(__file__), "fixtures")
LEASES = os.path.join(FIXTURES, "dnsmasq.lease")


def fixture(name):
    with open(os.path.join(FIXTURES, name)) as f:
        return f.read()


class DevicesTest(unittest.TestCase):
    def setUp(self):
        self.run = FakeRun({
            "ip -4 neigh show dev br5": (0, fixture("neigh-br5.txt"), ""),
            "ip -4 neigh show dev br6": (0, fixture("neigh-br6.txt"), ""),
            "ip -4 -o addr show dev br5": (0, "9: br5 inet 10.10.5.1/24 brd 10.10.5.255 scope global br5\n", ""),
            "ip -4 -o addr show dev br6": (0, "10: br6 inet 10.10.6.1/24 brd 10.10.6.255 scope global br6\n", ""),
        })
        for p in (mock.patch.object(tc, "run", self.run),
                  mock.patch.object(tc, "present_ifaces", lambda ifaces: [i for i in ifaces if i in ("br5", "br6")])):
            p.start()
            self.addCleanup(p.stop)

    def test_neighbours_and_leases_join(self):
        found = devices(["br5", "br6", "br7"], {"br5": "test-a", "br6": None}, LEASES)
        by_mac = {d["mac"]: d for d in found}
        # A live neighbour is arp, named from its lease even when a later lease line lacks the name.
        self.assertEqual(by_mac["aa:bb:cc:00:00:01"], {
            "mac": "aa:bb:cc:00:00:01", "ip": "10.10.5.10", "ipSource": "arp", "state": "REACHABLE",
            "iface": "br5", "ssid": "test-a", "hostname": "Pixel-8"})
        self.assertEqual(by_mac["aa:bb:cc:00:00:02"]["state"], "STALE")
        self.assertIsNone(by_mac["aa:bb:cc:00:00:02"]["hostname"])
        # A lease with no live neighbour is lease, on the bridge whose subnet holds it.
        self.assertEqual(by_mac["aa:bb:cc:00:00:03"], {
            "mac": "aa:bb:cc:00:00:03", "ip": "10.10.6.20", "ipSource": "lease", "state": None,
            "iface": "br6", "ssid": None, "hostname": "iPhone-13-Pro"})
        self.assertEqual(by_mac["aa:bb:cc:00:00:05"]["ipSource"], "arp")
        # Off the shaped networks, unparsable, FAILED neighbours without lladdr: not listed.
        self.assertNotIn("aa:bb:cc:00:00:04", by_mac)
        self.assertNotIn("aa:bb:cc:00:00:06", by_mac)
        self.assertEqual(len(found), 4)
        self.assertEqual(sorted(d["ipSource"] for d in found), ["arp", "arp", "arp", "lease"])

    def test_a_missing_lease_file_leaves_neighbours_only(self):
        found = devices(["br5", "br6"], None, os.path.join(FIXTURES, "absent.lease"))
        self.assertEqual(sorted(d["mac"] for d in found), ["aa:bb:cc:00:00:01", "aa:bb:cc:00:00:02", "aa:bb:cc:00:00:05"])
        self.assertTrue(all(d["ssid"] is None and d["hostname"] is None for d in found))

    def test_read_leases(self):
        leases = read_leases(LEASES)
        self.assertEqual(leases["aa:bb:cc:00:00:01"], {"ip": "10.10.5.10", "hostname": "Pixel-8"})
        self.assertEqual(leases["aa:bb:cc:00:00:04"], {"ip": "192.168.1.50", "hostname": None})
        self.assertNotIn("short", leases)
        self.assertEqual(read_leases(os.path.join(FIXTURES, "absent.lease")), {})


if __name__ == "__main__":
    unittest.main()
