"""The Shaper: slot assignment, set/clear/reset, the reconcile loop, and state save and restore."""
import ipaddress
import json
import os
import threading
import time

from . import tc
from .validate import as_ip, as_saved_side

# The active shapes, rewritten on every change so a restart of the service puts them back: the
# stop tears every hook and IFB down, and other agents' devices must not come back unshaped. /run
# is a tmpfs, so a reboot still starts clean.
DEFAULT_STATE = "/run/mason-udm-conditioner/shapes.json"


def log(msg):
    print(msg, flush=True)


class ShapeError(Exception):
    """tc refused a change: the shapes in force before it were put back, and the API answers 500."""


def side_view(params):
    if not params:
        return None
    return {"latencyMs": params["delayMs"], "jitterMs": params["jitterMs"],
            "mbit": None if params["rateKbit"] >= tc.UNCAPPED_KBIT else params["rateKbit"] / 1000,
            "lossPct": params["lossPct"]}


def applied_view(a):
    """One device's shaping, per side. A side that is null passes unshaped."""
    delay = sum(a[side]["delayMs"] for side, _dev in tc.SIDES if a[side])
    return {"ip": a["ip"], "slot": a["slot"], "down": side_view(a["down"]), "up": side_view(a["up"]),
            "expectedRttDeltaMs": delay}


class Shaper:
    """Owns the live shaping state. Every mutation holds one lock, so concurrent API calls can
    never interleave halfway through a tc batch."""

    def __init__(self, ifaces, labels=None, state_path=DEFAULT_STATE):
        self.ifaces = list(ifaces)
        self.labels = dict(labels or {})
        self.state_path = state_path
        self.lock = threading.Lock()
        self.active = {}  # ip -> {slot, ip, down, up, appliedAtMs}; a side is its params or None
        self.slot_of_ip = {}
        self.subnets = {}  # iface -> network, refreshed by the reconciler
        # Kernel indexes of the IFB pair and of each bridge as it was when hooked. UniFi recreates
        # a VLAN's bridge when its network is saved, which gives it a new index, so comparing
        # indexes detects a lost hook without launching tc.
        self.ifb_index = None
        self.hooked_index = {}

    def record_indexes(self):
        self.ifb_index = (tc.read_ifindex(tc.DEV_DOWN), tc.read_ifindex(tc.DEV_UP))
        self.hooked_index = {i: tc.read_ifindex(i) for i in tc.present_ifaces(self.ifaces)}
        self.subnets = tc.iface_subnets(self.ifaces)

    def rebuild(self):
        tc.build_baseline(self.ifaces)
        self.active, self.slot_of_ip = {}, {}
        self.record_indexes()
        self.save()

    def init(self):
        with self.lock:
            self.rebuild()

    @staticmethod
    def sides_of(a):
        return {"down": a["down"], "up": a["up"]}

    def assign_slots(self, desired):
        """One slot per IP, kept while the IP stays shaped. `desired` maps ip -> sides."""
        warnings, plans = [], []
        used = {self.slot_of_ip[ip] for ip in desired if ip in self.slot_of_ip}
        for ip, sides in desired.items():
            slot = self.slot_of_ip.get(ip)
            if slot is None:
                slot = next((c for c in range(1, tc.SLOTS + 1) if c not in used), None)
            if slot is None:
                warnings.append(f"No free slot for {ip}; {tc.SLOTS} shapes is the maximum")
                continue
            used.add(slot)
            plans.append({"slot": slot, "ip": ip, "down": sides["down"], "up": sides["up"]})
        return plans, warnings

    def previous_filters(self):
        return {a["slot"]: {side: a["ip"] if a[side] else None for side, _dev in tc.SIDES}
                for a in self.active.values()}

    def commit(self, plans):
        now_ms = int(time.time() * 1000)
        self.active = {p["ip"]: {**p, "appliedAtMs": now_ms} for p in plans}
        self.slot_of_ip = {p["ip"]: p["slot"] for p in plans}
        self.save()

    def save(self):
        """Write the active shapes to the state file. A failure is logged, never fatal: shaping
        is live either way, and only a later restart would lose it."""
        try:
            os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
            tmp = f"{self.state_path}.tmp"
            with open(tmp, "w") as f:
                json.dump({"shapes": [{"ip": ip, **self.sides_of(a)} for ip, a in self.active.items()]}, f)
            os.replace(tmp, self.state_path)
        except OSError as e:
            log(f"could not save shaping state to {self.state_path}: {e}")

    def load_state(self):
        """The shapes the state file recorded, as ip -> sides, or {} when there is none or it is
        unreadable."""
        try:
            with open(self.state_path) as f:
                raw = json.load(f)
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as e:
            log(f"ignoring unreadable shaping state {self.state_path}: {e}")
            return {}
        saved = {}
        try:
            for entry in raw["shapes"]:
                sides = {side: as_saved_side(entry.get(side)) for side, _dev in tc.SIDES}
                if sides["down"] or sides["up"]:
                    saved[as_ip(entry["ip"])] = sides
        except (KeyError, TypeError, ValueError) as e:
            log(f"ignoring malformed shaping state {self.state_path}: {e}")
            return {}
        return saved

    def restore(self, saved):
        """Reapply shapes from load_state(), as ip -> sides. Returns how many were applied."""
        with self.lock:
            plans, warnings = self.assign_slots(saved)
            _, err = tc.tc_batch(tc.build_batch(plans, self.previous_filters()))
            warnings += tc.real_errors(err)
            self.commit(plans)
            for w in warnings:
                log(f"restore: {w}")
            return len(plans)

    def quick_repair(self, warnings):
        """Per-call integrity check using kernel indexes only. Caller holds the lock.

        Returns the sides that were active before a rebuild, as ip -> sides, so the caller can
        restore them; anything subtler than a recreated device is left to the reconciler's full
        check.
        """
        if (tc.read_ifindex(tc.DEV_DOWN), tc.read_ifindex(tc.DEV_UP)) != self.ifb_index or None in self.ifb_index:
            warnings.append("Shaping tree was missing and has been rebuilt")
            previous = {ip: self.sides_of(a) for ip, a in self.active.items()}
            self.rebuild()
            return previous
        for iface in self.ifaces:
            index = tc.read_ifindex(iface)
            if index is not None and index != self.hooked_index.get(iface):
                tc.attach_hooks(iface)
                self.hooked_index[iface] = index
                self.subnets = tc.iface_subnets(self.ifaces)
                warnings.append(f"Re-attached shaping hooks to {iface}")
        return {}

    def set_shapes(self, shapes, merge=False):
        """Declarative by default: the entries become the complete active set. With merge, only
        the sides the entries name are touched. Entries apply in order, each setting the sides its
        direction names; an entry with no conditioning clears those sides. An IP with neither side
        shaped is cleared."""
        with self.lock:
            started = time.perf_counter()
            warnings = []
            restored = self.quick_repair(warnings)
            before = set(self.active) | set(restored)
            previous = {ip: dict(sides) for ip, sides in restored.items()}
            previous.update({ip: self.sides_of(a) for ip, a in self.active.items()})

            # With merge, everything already in force stays - including shapes that a rebuild just
            # wiped and quick_repair handed back. Without it, the request is the whole set.
            desired = {}
            if merge:
                desired = {ip: dict(sides) for ip, sides in restored.items()}
                desired.update({ip: self.sides_of(a) for ip, a in self.active.items()})
            for s in shapes:
                sides = desired.setdefault(s["ip"], {"down": None, "up": None})
                for side in tc.sides_for(s["direction"]):
                    sides[side] = s["params"]
            desired = {ip: sides for ip, sides in desired.items() if sides["down"] or sides["up"]}
            cleared = [ip for ip in before if ip not in desired]

            for ip in desired:
                if not any(ipaddress.ip_address(ip) in n for n in self.subnets.values()):
                    where = ", ".join(f"{i} {n}" for i, n in self.subnets.items()) or "none present"
                    warnings.append(f"{ip} is not on a shaped network ({where}); its traffic never reaches the shaper")

            plans, slot_warnings = self.assign_slots(desired)
            warnings += slot_warnings
            batch = tc.build_batch(plans, self.previous_filters())
            tc_ms, err = tc.tc_batch(batch)
            errors = tc.real_errors(err)
            if errors:
                self.roll_back(previous, errors)

            self.commit(plans)
            return {"applied": list(self.active.values()), "cleared": sorted(cleared),
                    "applyDurationMs": (time.perf_counter() - started) * 1000,
                    "tcDurationMs": tc_ms, "commands": batch, "warnings": warnings}

    def roll_back(self, previous, errors):
        """tc refused part of a batch, so the kernel holds some of it: rebuild the tree and put
        back `previous` (ip -> sides), the shapes in force before it. Caller holds the lock. Always
        raises ShapeError, naming any IP that could not be put back and is now unshaped."""
        refused = "; ".join(errors)
        log(f"tc refused a shaping change, rebuilding and putting back {len(previous)} shape(s): {refused}")
        self.rebuild()
        lost = []
        if previous:
            plans, _ = self.assign_slots(previous)
            _, err = tc.tc_batch(tc.build_batch(plans, {}))
            if tc.real_errors(err):
                self.rebuild()
                plans = []
            self.commit(plans)
            lost = sorted(set(previous) - {p["ip"] for p in plans})
        message = f"tc refused the change, so nothing was changed: {refused}"
        if lost:
            message += f"; putting back the shapes before it failed too, so these are now unshaped: {', '.join(lost)}"
            log(message)
        raise ShapeError(message)

    def clear(self):
        return self.set_shapes([], False)

    def reset(self):
        with self.lock:
            tc.teardown_baseline(self.ifaces)
            self.rebuild()

    def list(self):
        return [{**applied_view(a), "appliedAtMs": a["appliedAtMs"]} for a in self.active.values()]

    def interfaces(self):
        present = set(tc.present_ifaces(self.ifaces))
        unhooked = set(tc.unhooked_ifaces(self.ifaces))
        nets = tc.iface_subnets(self.ifaces)
        return [{"name": i, "ssid": self.labels.get(i), "subnet": str(nets[i]) if i in nets else None,
                 "present": i in present, "hooked": i in present and i not in unhooked} for i in self.ifaces]

    def intact(self):
        return tc.ifb_tree_intact() and not tc.unhooked_ifaces(self.ifaces)

    def reconcile_once(self):
        """The full check, with tc: it also catches hooks removed from a bridge that kept its
        index. Rebuilds a missing tree and reapplies the shapes that were in force."""
        with self.lock:
            self.subnets = tc.iface_subnets(self.ifaces)
            if tc.ifb_tree_intact():
                for iface in tc.unhooked_ifaces(self.ifaces):
                    tc.attach_hooks(iface)
                    self.hooked_index[iface] = tc.read_ifindex(iface)
                    log(f"reconciler: re-attached shaping hooks to {iface}")
                return
            log("reconciler: shaping tree missing, rebuilding")
            previous = {ip: self.sides_of(a) for ip, a in self.active.items()}
            self.rebuild()
            if previous:
                plans, _ = self.assign_slots(previous)
                _, err = tc.tc_batch(tc.build_batch(plans, {}))
                if not tc.real_errors(err):
                    self.commit(plans)
                log(f"reconciler: reapplied {len(plans)} shape(s)")

    def reconcile_forever(self, interval=5, stop=None):
        """Keep the apparatus whole while UniFi reprovisions around it, every `interval` seconds
        until `stop` (a threading.Event) is set."""
        stop = stop or threading.Event()
        while not stop.wait(interval):
            try:
                self.reconcile_once()
            except Exception as e:  # keep reconciling whatever happened this round
                log(f"reconciler failed: {e}")
