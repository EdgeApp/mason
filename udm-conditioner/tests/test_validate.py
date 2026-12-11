"""The request cleaners, their error paths, and COND_IFACES parsing."""
import unittest

from mason_udm_conditioner import tc
from mason_udm_conditioner.validate import (as_direction, as_history_limit, as_ifaces, as_ip, as_non_negative,
                                            as_saved_side, as_shape, as_shape_request)
from tests.fake_tc import A


class ShapeRequestTest(unittest.TestCase):
    def test_unknown_shape_field_is_rejected(self):
        with self.assertRaisesRegex(ValueError, r'Unknown field "latency" in shapes\[1\]'):
            as_shape_request({"shapes": [{"ip": A}, {"ip": A, "latency": 50}]})

    def test_unknown_request_field_is_rejected(self):
        with self.assertRaisesRegex(ValueError, r'Unknown field "merged"'):
            as_shape_request({"merged": True, "shapes": []})

    def test_bad_direction_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "direction"):
            as_shape_request({"shapes": [{"ip": A, "direction": "upload"}]})

    def test_null_direction_means_both(self):
        [s], _ = as_shape_request({"shapes": [{"ip": A, "direction": None, "mbit": 1}]})
        self.assertEqual(s["direction"], "both")

    def test_the_body_must_carry_a_shapes_array(self):
        for body in (None, [], "x", {}, {"shapes": {}}, {"shapes": None}):
            with self.assertRaisesRegex(ValueError, r'\{"shapes": \[\.\.\.\]\}'):
                as_shape_request(body)

    def test_merge_must_be_a_boolean(self):
        with self.assertRaisesRegex(ValueError, "merge to be a boolean"):
            as_shape_request({"shapes": [], "merge": "yes"})
        self.assertEqual(as_shape_request({"shapes": []}), ([], False))
        self.assertEqual(as_shape_request({"shapes": [], "merge": True}), ([], True))

    def test_each_shape_must_be_an_object(self):
        with self.assertRaisesRegex(ValueError, "each shape to be an object"):
            as_shape_request({"shapes": ["192.0.2.1"]})

    def test_an_entry_with_no_conditioning_clears(self):
        self.assertEqual(as_shape({"ip": A}), {"ip": A, "direction": "both", "params": None})
        self.assertIsNone(as_shape({"ip": A, "mbit": 0, "latencyMs": 0, "jitterMs": 0, "lossPct": 0})["params"])

    def test_values_become_tc_parameters(self):
        s = as_shape({"ip": A, "mbit": 1.5, "latencyMs": 20, "jitterMs": 3, "lossPct": 0.5, "direction": "up"})
        self.assertEqual(s, {"ip": A, "direction": "up",
                             "params": {"rateKbit": 1500, "delayMs": 20, "jitterMs": 3, "lossPct": 0.5}})
        self.assertEqual(as_shape({"ip": A, "latencyMs": 5})["params"]["rateKbit"], tc.UNCAPPED_KBIT)


class FieldTest(unittest.TestCase):
    def test_ip(self):
        self.assertEqual(as_ip("10.0.0.255"), "10.0.0.255")
        with self.assertRaisesRegex(ValueError, r"Expected an IPv4 address, got null"):
            as_ip(None)
        with self.assertRaisesRegex(ValueError, r"Expected an IPv4 address, got 7"):
            as_ip(7)
        for bad in ("10.0.0", "::1", "a.b.c.d", "10.0.0.1/32", ""):
            with self.assertRaisesRegex(ValueError, f'got "{bad}"'):
                as_ip(bad)
        with self.assertRaisesRegex(ValueError, 'Invalid IPv4 address "10.0.0.256"'):
            as_ip("10.0.0.256")

    def test_non_negative(self):
        self.assertEqual(as_non_negative(0, "x"), 0)
        self.assertEqual(as_non_negative(2.5, "x"), 2.5)
        for bad in (True, "1", None, [1]):
            with self.assertRaisesRegex(ValueError, "Expected a number for x"):
                as_non_negative(bad, "x")
        for bad in (-1, float("nan"), float("inf"), float("-inf")):
            with self.assertRaisesRegex(ValueError, "Expected a number >= 0 for x"):
                as_non_negative(bad, "x")

    def test_each_numeric_field_is_checked(self):
        for field in ("mbit", "latencyMs", "jitterMs", "lossPct"):
            with self.assertRaisesRegex(ValueError, f"for {field}"):
                as_shape({"ip": A, field: -1})

    def test_direction(self):
        self.assertEqual(as_direction(None), "both")
        for d in ("both", "up", "down"):
            self.assertEqual(as_direction(d), d)
        with self.assertRaises(ValueError):
            as_direction("sideways")

    def test_saved_side(self):
        self.assertIsNone(as_saved_side(None))
        self.assertIsNone(as_saved_side({}))
        self.assertEqual(as_saved_side({"rateKbit": "8", "delayMs": 1, "jitterMs": 0, "lossPct": 0}),
                         {"rateKbit": 8, "delayMs": 1, "jitterMs": 0, "lossPct": 0})
        with self.assertRaises(KeyError):
            as_saved_side({"rateKbit": 8})

    def test_history_limit(self):
        self.assertEqual(as_history_limit(None, 50, 500), 50)
        self.assertEqual(as_history_limit("abc", 50, 500), 50)
        self.assertEqual(as_history_limit("0", 50, 500), 1)
        self.assertEqual(as_history_limit("9999", 50, 500), 500)
        self.assertEqual(as_history_limit("7", 50, 500), 7)


class IfacesTest(unittest.TestCase):
    def test_bridges_and_labels(self):
        self.assertEqual(as_ifaces("br5:spjr-test1, br6:spjr-test2"),
                         (["br5", "br6"], {"br5": "spjr-test1", "br6": "spjr-test2"}))
        self.assertEqual(as_ifaces("br5 br6:"), (["br5", "br6"], {"br5": None, "br6": None}))
        self.assertEqual(as_ifaces("br5:a,br5:b"), (["br5"], {"br5": "b"}))

    def test_none_is_refused(self):
        for spec in (None, "", " , "):
            with self.assertRaisesRegex(ValueError, "Set COND_IFACES"):
                as_ifaces(spec)

    def test_br0_is_refused(self):
        with self.assertRaisesRegex(ValueError, "Refusing to shape br0"):
            as_ifaces("br5,br0:lan")

    def test_a_label_needs_a_bridge(self):
        with self.assertRaisesRegex(ValueError, 'bridge name before ":"'):
            as_ifaces(":test-a")


if __name__ == "__main__":
    unittest.main()
