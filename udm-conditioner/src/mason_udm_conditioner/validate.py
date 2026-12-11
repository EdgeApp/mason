"""Request cleaners. Each raises ValueError, which the API answers with 400."""
import json
import re

from .tc import mbit_to_kbit

IPV4 = re.compile(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$")
SHAPE_FIELDS = ("ip", "latencyMs", "jitterMs", "mbit", "lossPct", "direction")
REQUEST_FIELDS = ("shapes", "merge")
DIRECTIONS = ("both", "up", "down")


def as_ip(raw):
    if not isinstance(raw, str):
        raise ValueError(f"Expected an IPv4 address, got {json.dumps(raw)}")
    m = IPV4.match(raw)
    if not m:
        raise ValueError(f'Expected an IPv4 address, got "{raw}"')
    if any(int(o) > 255 for o in m.groups()):
        raise ValueError(f'Invalid IPv4 address "{raw}"')
    return raw


def as_non_negative(raw, field):
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(f"Expected a number for {field}, got {json.dumps(raw)}")
    if raw != raw or raw in (float("inf"), float("-inf")) or raw < 0:
        raise ValueError(f"Expected a number >= 0 for {field}, got {raw}")
    return raw


def as_direction(raw):
    """Which side of a device's link an entry sets: from the device, toward it, or both.

    A device's link carries what it sends and what it receives, and each side is shaped on its
    own. `up` or `down` sets that side and, with merge, leaves the other as it was. Different
    upload and download values take two entries, in one request or two.
    """
    if raw is None:
        return "both"
    if raw not in DIRECTIONS:
        raise ValueError('Expected direction to be "both", "up" or "down"')
    return raw


def reject_unknown(raw, allowed, where):
    """A misspelled field would otherwise be silently read as its default - zero, which clears."""
    unknown = [k for k in raw if k not in allowed]
    if unknown:
        raise ValueError(f"Unknown field {json.dumps(unknown[0])} in {where}; expected {', '.join(allowed)}")


def as_shape(raw, index=0):
    if not isinstance(raw, dict):
        raise ValueError("Expected each shape to be an object")
    reject_unknown(raw, SHAPE_FIELDS, f"shapes[{index}]")
    mbit = as_non_negative(raw.get("mbit", 0), "mbit")  # 0 or omitted = uncapped
    params = {
        "rateKbit": mbit_to_kbit(mbit),
        "delayMs": as_non_negative(raw.get("latencyMs", 0), "latencyMs"),
        "jitterMs": as_non_negative(raw.get("jitterMs", 0), "jitterMs"),
        "lossPct": as_non_negative(raw.get("lossPct", 0), "lossPct"),
    }
    unshaped = mbit <= 0 and params["delayMs"] <= 0 and params["jitterMs"] <= 0 and params["lossPct"] <= 0
    # params None means "this side is unshaped": the entry clears the sides it names.
    return {"ip": as_ip(raw.get("ip")), "direction": as_direction(raw.get("direction", "both")),
            "params": None if unshaped else params}


def as_shape_request(raw):
    if not isinstance(raw, dict) or not isinstance(raw.get("shapes"), list):
        raise ValueError('Expected a body of the form {"shapes": [...]}')
    reject_unknown(raw, REQUEST_FIELDS, "the request")
    merge = raw.get("merge", False)
    if not isinstance(merge, bool):
        raise ValueError("Expected merge to be a boolean")
    return [as_shape(s, i) for i, s in enumerate(raw["shapes"])], merge


def as_saved_side(raw):
    """One side of a saved shape, as Shaper.save wrote it, or None for an unshaped side."""
    if not raw:
        return None
    return {
        "rateKbit": int(raw["rateKbit"]),
        "delayMs": as_non_negative(raw["delayMs"], "delayMs"),
        "jitterMs": as_non_negative(raw["jitterMs"], "jitterMs"),
        "lossPct": as_non_negative(raw["lossPct"], "lossPct"),
    }


def as_ifaces(spec):
    """Parse COND_IFACES, "br10:test-a,br20:test-b", into ([bridge, …], {bridge: label or None}).

    These are bridges on the gateway, each optionally labelled with the name clients see. The
    main LAN's br0 is refused.
    """
    ifaces, labels = [], {}
    for part in re.split(r"[\s,]+", (spec or "").strip()):
        if part:
            name, _, label = part.partition(":")
            if not name:
                raise ValueError(f'Expected a bridge name before ":" in "{part}"')
            if name not in labels:
                ifaces.append(name)
            labels[name] = label or None
    if not ifaces:
        raise ValueError("Set COND_IFACES to the test VLAN bridges, for example br10:test-a,br20:test-b.")
    if "br0" in labels:
        raise ValueError("Refusing to shape br0: that is the main LAN. Shape only the test VLANs' bridges.")
    return ifaces, labels


def as_history_limit(raw, default, maximum):
    """GET /v1/history's ?limit=, clamped to 1..maximum; anything unparsable is the default."""
    try:
        return max(1, min(maximum, int(raw)))
    except (TypeError, ValueError):
        return default
