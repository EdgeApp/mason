"""tc plumbing: the IFB tree and bridge hooks, slot arithmetic and batch building.

The kernel has no cls_flower and no cls_matchall, so the catch-all hooks use cls_basic with no
match, and the per-device filters use u32 `match ip dst|src`. Not u32 for the hooks: u32 filters on
one clsact's ingress and egress share their hash tables on this kernel, so each direction's hook
shows up under the other.
"""
import ipaddress
import os
import re
import subprocess
import time

MTU = 1500
SLOTS = 32
DEV_DOWN = "ifb-cond-dn"
DEV_UP = "ifb-cond-up"
UNCAPPED_KBIT = 10_000_000
TARGET_BUFFER_SEC = 0.15
# Slot N's per-device filter sits alone at prio FILTER_PRIO_BASE + N, so it can be removed by
# priority. u32 has no equivalent of flower's stable per-filter handle to replace in place.
FILTER_PRIO_BASE = 10
MODULES = ["sch_netem", "sch_htb", "ifb", "act_mirred", "cls_u32", "cls_basic", "sch_ingress"]
# tc -force keeps going past these, which are expected when clearing a slot that has no filter.
# This tc reports one such delete as three lines: the error, "We have an error talking to the
# kernel" and "Command failed -:N". A real failure still surfaces through its own first line.
BENIGN_TC_ERRORS = re.compile(
    r"Cannot find|No such file|not found|RTNETLINK answers: Invalid argument|error talking to the kernel|Command failed",
    re.I)
SYS_NET = "/sys/class/net"

# Each slot has a class on both IFBs. Downstream carries traffic toward the device, upstream
# traffic from it, and each side of a slot is shaped independently.
SIDES = (("down", DEV_DOWN), ("up", DEV_UP))


def run(args, stdin=None):
    p = subprocess.run(args, input=stdin, capture_output=True, text=True)
    return p.returncode, p.stdout, p.stderr


def quiet(args):
    """Run a command whose failure is expected when the object does not exist."""
    run(args)


def must(args):
    rc, out, err = run(args)
    if rc != 0:
        raise RuntimeError(f"{' '.join(args)}: {err.strip() or out.strip()}")
    return out


def tc_batch(lines):
    """Apply a batch of tc commands in one invocation. Returns (durationMs, stderr)."""
    if not lines:
        return 0.0, ""
    started = time.perf_counter()
    _, _, err = run(["tc", "-force", "-batch", "-"], stdin="\n".join(lines) + "\n")
    return (time.perf_counter() - started) * 1000, err


def real_errors(err):
    """The lines of a batch's stderr that are not the benign misses BENIGN_TC_ERRORS names."""
    return [line for line in err.strip().splitlines() if line and not BENIGN_TC_ERRORS.search(line)]


def class_id(slot):
    return f"1:{slot}"


def netem_handle(slot):
    return f"{100 + slot}:"


def filter_prio(slot):
    return FILTER_PRIO_BASE + slot


def mbit_to_kbit(mbit):
    """Megabits (fractional allowed) to whole kbit, which is what tc consumes."""
    return UNCAPPED_KBIT if mbit <= 0 else max(1, round(mbit * 1000))


def burst_bytes(rate_kbit):
    """HTB burst: about 1 ms of the configured rate, floored at one MTU plus headroom."""
    return max(MTU + 100, -(-(rate_kbit * 1000) // 8 // 1000))


def quantum_bytes(rate_kbit):
    """HTB quantum, set explicitly rather than left to r2q, which warns past 200000."""
    per_sec = rate_kbit * 1000 / 8
    return int(min(200000, max(MTU, -(-per_sec // 10))))


def netem_limit(rate_kbit, delay_ms, jitter_ms):
    """netem queue depth in packets: the delay line plus a queue sized for a target latency.

    Too small and a low rate with high delay tail-drops everything, so the link looks broken
    rather than slow. Too large and the queue becomes seconds of bufferbloat, so TCP's loss
    signal arrives far too late and throughput oscillates.
    """
    bytes_per_sec = rate_kbit * 1000 / 8
    delay_line = bytes_per_sec * ((delay_ms + jitter_ms) / 1000) / MTU
    queue = bytes_per_sec * TARGET_BUFFER_SEC / MTU
    return int(min(200000, max(32, -(-(delay_line + queue) // 1))))


def fmt(n):
    return str(int(n)) if float(n).is_integer() else str(n)


def netem_args(p):
    parts = []
    if p["delayMs"] > 0 or p["jitterMs"] > 0:
        parts.append(f"delay {fmt(p['delayMs'])}ms")
        if p["jitterMs"] > 0:
            parts.append(f"{fmt(p['jitterMs'])}ms")
    if p["lossPct"] > 0:
        parts.append(f"loss {fmt(p['lossPct'])}%")
    parts.append(f"limit {netem_limit(p['rateKbit'], p['delayMs'], p['jitterMs'])}")
    return " ".join(parts)


def uncapped_slot_lines(dev, slot):
    b = burst_bytes(UNCAPPED_KBIT)
    return [
        f"class change dev {dev} parent 1: classid {class_id(slot)} htb rate {UNCAPPED_KBIT}kbit "
        f"ceil {UNCAPPED_KBIT}kbit burst {b}b cburst {b}b quantum {quantum_bytes(UNCAPPED_KBIT)}",
        f"qdisc change dev {dev} parent {class_id(slot)} handle {netem_handle(slot)} netem limit 1000",
    ]


def sides_for(direction):
    """The sides a request entry sets."""
    return {"both": ("down", "up"), "down": ("down",), "up": ("up",)}[direction]


def filter_lines(dev, slot, ip):
    """Point one IFB's per-device filter for a slot at `ip`, or remove it when `ip` is None.

    A side with no shape has no filter, so that traffic is classified into the default and passes
    unshaped - rather than being matched into a slot that is merely uncapped.
    """
    prio = filter_prio(slot)
    lines = [f"filter delete dev {dev} parent 1: prio {prio}"]
    if ip is not None:
        match = f"dst {ip}/32" if dev == DEV_DOWN else f"src {ip}/32"
        lines.append(f"filter add dev {dev} parent 1: protocol ip prio {prio} u32 match ip {match} flowid {class_id(slot)}")
    return lines


def side_lines(dev, slot, params):
    b = burst_bytes(params["rateKbit"])
    return [
        f"class change dev {dev} parent 1: classid {class_id(slot)} htb rate {params['rateKbit']}kbit "
        f"ceil {params['rateKbit']}kbit burst {b}b cburst {b}b quantum {quantum_bytes(params['rateKbit'])}",
        f"qdisc change dev {dev} parent {class_id(slot)} handle {netem_handle(slot)} netem {netem_args(params)}",
    ]


def build_batch(plans, previous):
    """tc batch moving the live configuration to `plans`.

    `previous` maps each slot in use to the IP its filter on each side points at:
    {slot: {"down": ip or None, "up": ip or None}}. A side whose filter is unchanged keeps it, so
    reapplying a shape never interrupts classification. Slots no longer wanted lose their filters
    and are reset.
    """
    lines = []
    wanted = {p["slot"] for p in plans}
    for p in plans:
        slot = p["slot"]
        for side, dev in SIDES:
            params = p[side]
            # A side left unshaped keeps no cap, so a reused slot cannot carry the previous rate.
            lines += side_lines(dev, slot, params) if params else uncapped_slot_lines(dev, slot)
            target = p["ip"] if params else None
            if previous.get(slot, {}).get(side) != target:
                lines += filter_lines(dev, slot, target)
    for slot in previous:
        if slot in wanted:
            continue
        for _side, dev in SIDES:
            lines += filter_lines(dev, slot, None)
            lines += uncapped_slot_lines(dev, slot)
    return lines


# --- baseline: IFB tree and hooks -------------------------------------------------------------

def read_ifindex(name):
    """A netdev's kernel index, or None if it does not exist. A plain file read, so it costs
    microseconds - cheap enough to check on every call."""
    try:
        with open(os.path.join(SYS_NET, name, "ifindex")) as f:
            return int(f.read())
    except (OSError, ValueError):
        return None


def present_ifaces(ifaces):
    return [i for i in ifaces if os.path.exists(os.path.join(SYS_NET, i))]


def attach_hooks(iface):
    """Funnel one bridge's routed traffic through the IFB pair.

    clsact is a filter attachment point, not a root qdisc, so nothing UniFi puts on the bridge is
    displaced. Egress on the bridge is traffic toward its devices; ingress is traffic from them.
    Every bridge feeds the same pair, so a device's shaping is found by IP alone.
    """
    quiet(["tc", "qdisc", "del", "dev", iface, "clsact"])
    must(["tc", "qdisc", "add", "dev", iface, "clsact"])
    for hook, dev in (("egress", DEV_DOWN), ("ingress", DEV_UP)):
        must(["tc", "filter", "add", "dev", iface, hook, "protocol", "all", "prio", "1",
              "basic", "action", "mirred", "egress", "redirect", "dev", dev])


def build_ifb_tree():
    for dev in (DEV_DOWN, DEV_UP):
        must(["ip", "link", "add", dev, "type", "ifb"])
        must(["ip", "link", "set", dev, "txqueuelen", "2000"])
        must(["ip", "link", "set", dev, "up"])
    b = burst_bytes(UNCAPPED_KBIT)
    q = quantum_bytes(UNCAPPED_KBIT)
    lines = []
    for dev in (DEV_DOWN, DEV_UP):
        lines.append(f"qdisc add dev {dev} root handle 1: htb default 9999")
        # burst/cburst must be explicit: given a rate and no burst, HTB derives a zero-depth
        # bucket and throttles hard no matter how high the rate is.
        lines.append(f"class add dev {dev} parent 1: classid 1:9999 htb rate {UNCAPPED_KBIT}kbit "
                     f"ceil {UNCAPPED_KBIT}kbit burst {b}b cburst {b}b quantum {q}")
        for slot in range(1, SLOTS + 1):
            lines.append(f"class add dev {dev} parent 1: classid {class_id(slot)} htb rate {UNCAPPED_KBIT}kbit "
                         f"ceil {UNCAPPED_KBIT}kbit burst {b}b cburst {b}b quantum {q}")
            lines.append(f"qdisc add dev {dev} parent {class_id(slot)} handle {netem_handle(slot)} netem limit 1000")
    _, err = tc_batch(lines)
    if re.search(r"Error|Cannot", err, re.I):
        raise RuntimeError(f"Failed to build shaping tree: {err.strip()}")


def teardown_baseline(ifaces):
    """Remove every hook and both IFBs, leaving the gateway as the conditioner found it."""
    for iface in present_ifaces(ifaces):
        quiet(["tc", "qdisc", "del", "dev", iface, "clsact"])
    for dev in (DEV_DOWN, DEV_UP):
        quiet(["ip", "link", "del", dev])


def build_baseline(ifaces):
    for m in MODULES:
        quiet(["modprobe", m])
    teardown_baseline(ifaces)
    build_ifb_tree()
    for iface in present_ifaces(ifaces):
        attach_hooks(iface)


def ifb_tree_intact():
    for dev in (DEV_DOWN, DEV_UP):
        rc, out, _ = run(["tc", "qdisc", "show", "dev", dev])
        if rc != 0 or "htb" not in out:
            return False
    return True


def unhooked_ifaces(ifaces):
    """Present bridges whose hooks are missing.

    UniFi recreates a VLAN's bridge when that network's settings are saved, which drops its hooks
    while the IFB tree and every active shape survive.
    """
    missing = []
    for iface in present_ifaces(ifaces):
        _, egress, _ = run(["tc", "filter", "show", "dev", iface, "egress"])
        _, ingress, _ = run(["tc", "filter", "show", "dev", iface, "ingress"])
        if DEV_DOWN not in egress or DEV_UP not in ingress:
            missing.append(iface)
    return missing


def iface_subnets(ifaces):
    """The IPv4 subnet of each present bridge, read live."""
    nets = {}
    for iface in present_ifaces(ifaces):
        _, out, _ = run(["ip", "-4", "-o", "addr", "show", "dev", iface])
        m = re.search(r"inet (\S+)", out)
        if m:
            nets[iface] = ipaddress.ip_interface(m.group(1)).network
    return nets


def class_stats():
    """Raw `tc -s class show` output for both IFBs."""
    _, down, _ = run(["tc", "-s", "class", "show", "dev", DEV_DOWN])
    _, up, _ = run(["tc", "-s", "class", "show", "dev", DEV_UP])
    return {"down": down, "up": up}
