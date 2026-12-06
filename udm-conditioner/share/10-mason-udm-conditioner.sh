#!/bin/sh
# Mason UDM conditioner's on_boot.d hook: unifi-common's on-boot runner runs it at every boot.
# Should a UniFi OS update remove the unit, restore puts it back from the kept release and
# starts the service, offline. On a normal boot it finds both in place and does nothing.
exec /persistent/mason-udm-conditioner/current/bin/mason-udm-conditioner restore
