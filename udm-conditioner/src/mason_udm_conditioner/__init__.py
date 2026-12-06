"""Mason UDM conditioner: per-device network shaping on a UniFi Dream Machine.

The gateway routes traffic between VLANs in software, so a device on a test VLAN talking to
anything on another network passes through the kernel here, where tc can condition it. Traffic
within one VLAN is switched in hardware and never arrives, which is why devices under test live on
their own VLANs.

Only the Python standard library is used: the UDM ships Python 3 but no Node and no pip.
"""

# Mason's version; the release build stamps it from package.json.
VERSION = "2.0.0"
