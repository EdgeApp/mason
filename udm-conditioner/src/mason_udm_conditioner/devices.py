"""GET /v1/devices: clients on the shaped networks, from the neighbour table and DHCP leases."""
import ipaddress
import re

from . import tc

DEFAULT_LEASES = "/run/dnsmasq.lease"
NEIGH = re.compile(r"^(\S+)\s+lladdr\s+(\S+)\s+(\S+)")


def read_leases(path):
    """dnsmasq's lease file as mac -> {ip, hostname}. A missing or unreadable file is empty.

    A client can appear more than once, and a later line may lack the name, so an earlier
    hostname is kept.
    """
    leases = {}
    try:
        with open(path) as f:
            for line in f:
                fields = line.split()
                if len(fields) >= 4:
                    mac = fields[1].lower()
                    prior = leases.get(mac, {}).get("hostname")
                    leases[mac] = {"ip": fields[2], "hostname": (None if fields[3] == "*" else fields[3]) or prior}
    except OSError:
        pass
    return leases


def devices(ifaces, labels=None, leases_path=DEFAULT_LEASES):
    """Clients on the shaped networks: the gateway's neighbour table joined with DHCP leases.

    The gateway routes for these networks, so it already knows every active client's address
    without sweeping. `ipSource` is `arp` for a live neighbour entry and `lease` for a lease with
    no live entry.
    """
    labels = labels or {}
    leases = read_leases(leases_path)
    nets = tc.iface_subnets(ifaces)
    out, seen = [], set()
    for iface in tc.present_ifaces(ifaces):
        _, neigh, _ = tc.run(["ip", "-4", "neigh", "show", "dev", iface])
        for line in neigh.splitlines():
            m = NEIGH.match(line.strip())
            if not m:
                continue
            ip, mac, state = m.group(1), m.group(2).lower(), m.group(3)
            seen.add(mac)
            out.append({"mac": mac, "ip": ip, "ipSource": "arp", "state": state, "iface": iface,
                        "ssid": labels.get(iface), "hostname": leases.get(mac, {}).get("hostname")})
    for mac, lease in leases.items():
        if mac in seen:
            continue
        try:
            ip = ipaddress.ip_address(lease["ip"])
        except ValueError:
            continue
        for iface, net in nets.items():
            if ip in net:
                out.append({"mac": mac, "ip": lease["ip"], "ipSource": "lease", "state": None, "iface": iface,
                            "ssid": labels.get(iface), "hostname": lease["hostname"]})
    return out
