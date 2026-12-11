# Mason UDM conditioner

Per-device network shaping on a UniFi Dream Machine Pro: a bandwidth cap, added latency, jitter and
loss for any device on the gateway's test VLANs, selected by IP address, through an HTTPS API fast
enough to drive from a test loop. It runs on the gateway itself, with the gateway's own `python3`
and only the Python standard library, since the UDM ships Python 3 but no Node and no pip.

It serves one Mason master, which pairs with it using the `masonudm1:` key that
`mason-udm-conditioner pairing-key` prints, over HTTPS pinned to this gateway's certificate. After that every request must be HMAC-signed by the master, or by a node the
master allows; unsigned calls are refused. See [docs/API.md](docs/API.md) for the API, the pairing
exchange and the signing scheme.

## Why test VLANs

The gateway can shape only traffic its CPU sees. Devices on the same VLAN are switched in hardware,
so their traffic never reaches it. Giving devices under test their own VLANs fixes that: traffic
between a test VLAN and any other network is routed, so it passes through the gateway's kernel,
where `tc` can condition it. Bonjour discovery still works across the networks through the UDM's
mDNS proxy.

## How it shapes

- A `clsact` hook on each test VLAN's bridge (for example `br5`, `br6`) with catch-all `basic`
  filters that redirect egress (toward the devices) to `ifb-cond-dn` and ingress (from them) to
  `ifb-cond-up`. The main LAN's `br0` is never touched, and the service refuses to start if told
  to shape it.
- All queueing is on the IFB pair: 32 pre-built HTB classes, each with its own netem child. A
  shape change is a class change, a qdisc change and a per-device `u32` filter, batched into a
  single `tc` invocation of about 5 ms. A device that stays on its slot keeps its filter.
- Each device has two sides, download and upload, shaped independently.
- The UDM's kernel has no `cls_flower` and no `cls_matchall`. The hooks use `basic` rather than
  `u32` because `u32` filters on one `clsact`'s ingress and egress share their hash tables there,
  so each direction's hook is listed under the other and a missing one cannot be told apart.
- UniFi recreates a VLAN's bridge when that network is saved, which drops its hooks. Each call
  compares kernel interface indexes (a file read, no `tc`) and re-attaches a recreated bridge; a
  full check with `tc` runs every 5 s and rebuilds a missing tree with the shapes that were on it.
- Stopping the service removes its hooks and IFB devices, leaving the gateway as it found it. The
  active shapes are saved in `/run/mason-udm-conditioner/shapes.json` and reapplied when it starts
  again, so a restart or an upgrade does not unshape devices other agents are testing. A reboot
  clears `/run` and starts with nothing shaped.

## Installing

Every Mason release carries `mason-udm-conditioner-<version>-any.tar.gz`, checked against the
release's `SHA256SUMS.udm`. As root on the gateway:

```sh
curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh | bash -s -- udm-conditioner --ifaces br5:test1,br6:test2
```

Mason's installer unpacks the release into `/persistent/mason-udm-conditioner/releases/<version>`
and runs its `mason-udm-conditioner setup` with the words after the role. Setup:

- takes `--ifaces <bridge[:label],…>` (required on the first install; `br0` is refused),
  `--port` (10443) and `--new-key`;
- compiles every module with the gateway's `python3`, then points `current` at the release, so
  a failed setup leaves the running release in place;
- migrates a 1.x install: it reads `COND_IFACES` from `/etc/systemd/system/udm-conditioner.service`
  when `--ifaces` is not given, stops, disables and removes that unit, and leaves
  `/persistent/udm-conditioner` alone;
- makes the certificate once, writes `env` and the unit, and restarts the service;
- installs the boot hook when `/data/on_boot.d` exists (below);
- prints the address, the port, the version and the pairing key, or the master it is paired to.

Running the command again upgrades in place, keeping the certificate, the pairing, `env` and the
active shapes. `… | bash -s -- uninstall udm-conditioner` runs `mason-udm-conditioner uninstall`:
the service, the unit and the hook go, and `/persistent/mason-udm-conditioner` stays.

**After a UniFi OS update.** Nothing needs re-running: the service comes back by itself. An update
replaces the read-only root and, at its first boot, removes part of the root overlay's writable
layer (on UniFi OS 6.0 the initramfs lists `/usr`, `/lib`, files under `/var` and a set of `/etc`
paths; `/etc/systemd/system` is not among them), so the unit and its enable link stay. The `/data`
and `/persistent` partitions are untouched, and only a factory reset clears `/persistent`. A Debian
package would not do: an update clears `/usr`, `/lib` and dpkg's status, and UniFi OS reinstalls
only its own apps.

Should a later UniFi OS remove the unit after all, the boot hook covers it where it can: when
unifi-common's on-boot runner (formerly unifios-utilities' on-boot-script) is installed, setup
copies `share/10-mason-udm-conditioner.sh` to `/data/on_boot.d/`, which that runner runs at every
boot. The hook runs `mason-udm-conditioner restore`, which works offline from the kept `current`
release: it writes the unit when it is missing or differs, runs `daemon-reload` and `enable`, and
starts the service unless it is active. It never touches the certificate, the pairing, `env` or the
releases. On a normal boot it finds everything in place and does nothing. Without the runner, re-run
the install command if an update ever removes the service.

## On the gateway

Everything lives under `/persistent/mason-udm-conditioner`, which survives reboots and firmware
updates:

| Path | Contents |
| --- | --- |
| `releases/<version>/` | a release: `bin/mason-udm-conditioner`, `lib/mason_udm_conditioner/`, `share/`, and `release/` with the tarball, `SHA256SUMS.udm` and `install.sh` |
| `current` | symlink to the running release |
| `cert.pem`, `key.pem` | the self-signed TLS certificate |
| `state/pairing.json` (0600) | `{secret, createdAt}` while unpaired |
| `state/paired.json` (0600) | `{masterId, rootKey, pairedAt, allowedKeys}` once paired |
| `env` | `COND_IFACES` and `COND_PORT`, read by the unit |
| `/data/on_boot.d/10-mason-udm-conditioner.sh` | the boot hook, when `/data/on_boot.d` exists |

The unit, `share/mason-udm-conditioner.service`, runs
`/persistent/mason-udm-conditioner/current/bin/mason-udm-conditioner serve`, and its `ExecStopPost`
runs the same launcher's `--teardown`. The launcher runs `python3 -m mason_udm_conditioner` with only
its own release's `lib/` on `PYTHONPATH`.

```sh
journalctl -u mason-udm-conditioner --no-pager | grep shape-call   # who shaped what
systemctl restart mason-udm-conditioner                             # shapes are kept
```

### Commands

```
mason-udm-conditioner [serve]      build the tree, restore saved shapes, serve the API
mason-udm-conditioner pairing-key  print the key to paste into Mason, or the master it is paired to
mason-udm-conditioner --new-key    forget the master and print a new pairing key
mason-udm-conditioner --teardown   remove the hooks and IFB devices
mason-udm-conditioner setup [--ifaces …] [--port n] [--new-key]   install this release as the service
mason-udm-conditioner restore      what the boot hook runs: put the unit back if it is gone, start the service
mason-udm-conditioner uninstall    remove the service, the unit and the boot hook; keep /persistent
mason-udm-conditioner --version
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `COND_IFACES` | required | Bridges to shape, each with an optional label: `br5:test-a,br6:test-b`. Never `br0` |
| `COND_PORT` | `10443` | HTTPS port |
| `COND_HOST` | `0.0.0.0` | Listen address |
| `COND_CERT`, `COND_KEY` | `/persistent/mason-udm-conditioner/cert.pem`, `key.pem` | TLS certificate and key |
| `COND_STATE` | `/run/mason-udm-conditioner/shapes.json` | Saved shapes |
| `COND_STATE_DIR` | `/persistent/mason-udm-conditioner/state` | Pairing state |
| `COND_LEASES` | `/run/dnsmasq.lease` | dnsmasq's lease file, for `GET /v1/devices` |

## Layout

```
bin/mason-udm-conditioner          sh launcher
share/mason-udm-conditioner.service systemd unit
share/10-mason-udm-conditioner.sh   on_boot.d hook: runs restore
src/mason_udm_conditioner/
  __main__.py   command line: serve, pairing-key, --new-key, --teardown, setup, restore, uninstall
  setup.py      gateway setup, 1.x migration, the boot hook, restore and uninstall
  tc.py         tc plumbing, the IFB tree and hooks, slot arithmetic, batch building
  shaper.py     Shaper: slots, set/clear/reset, the reconcile loop, state save and restore
  validate.py   request cleaners and COND_IFACES parsing
  devices.py    neighbour table and dnsmasq leases joined, for GET /v1/devices
  auth.py       pairing key, HKDF, the pairing exchange, request signatures, nonce cache
  store.py      0600 JSON files under the state directory
  api.py        the signature gate, routes, history and the TLS server
tests/          unittest suite against a fake tc; no gateway needed
  vectors.json  signing and HKDF vectors, also checked by Mason's src/conditioner tests
```

## Tests

From the repository root:

```sh
make udm-test    # the suite
make udm-cover   # the suite under coverage.py with branch coverage, failing under 90%
```
