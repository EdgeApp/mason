# Moving a maestro-d client to Mason 2.0

This guide is for the owner of anything that drives devices through
maestro-d 3.4.x or its 4.0 branch: a shell script, an agent skill, a
JavaScript caller or an end-to-end test runner. It says what to change to
run the same work through Mason 2.0. It was written before the 2.0.0
release: the packages it names are published with 2.0.0, and section 2
says how to install them from a checkout until then.

## 1. What stays the same

Mason's device engine is maestro-runner with maestro-d's daemon, inside
Mason (`engine/`). So the things a test is made of do not change:

- Maestro YAML flows, run whole.
- The one-shot commands (`tapOn`, `launchApp`, `assertVisible`, …) and
  their fields, on the command line, over REST and from JavaScript.
- Leases (`lease`, `renew`, `release`), reservations (`reserve`, `claim`),
  traffic shaping (`setTrafficShape`, `resetTrafficShape`), streaming and
  screenshots.

What changes is the name of the program, where it finds devices that are
not on this computer, how it signs in, and the names of its files and
environment variables.

## 2. Install

```sh
npm install -D @edge.app/mason
```

`@edge.app/mason` holds the `mason` command, the JavaScript client and its
types, and the Go `mason` binary for macOS on Apple silicon (`darwin-arm64`)
and Linux x86_64 (`linux-x64`). Nothing is compiled or downloaded at install
time. Run the command with `npx --no-install mason …` (plain `npx mason`
fetches an unrelated public package named `mason` when this one is not
installed), and import the client with
`import { Mason } from '@edge.app/mason'`.

On any other platform the package installs, and the client still connects
to a remote target, but `mason` itself is not bundled: build it from a Mason
checkout (`cd engine && go build -o mason ./cmd/mason`) and set
`MASON_CLI_BIN` to it, or put it on `PATH`. `MASON_CLI_BIN`, when set, wins
on every platform.

The command and event types are in `@edge.app/mason-types/testing`.
maestro-d's npm package and `~/.maestro-d/bin` are not used.

## 3. Sign in and choose a target

maestro-d reached a hub with an address and a client token
(`MAESTRO_D_HUB`, `MAESTRO_D_TOKEN`, `--target-hub`, `--hub`). In Mason the
devices of every node in a cluster are reached through a **target**: a
master or host's address, its certificate pin and an API key, stored under a
name.

```sh
mason login https://mason.example.com --name docs
mason targets list
mason targets default docs
mason devices --target docs
mason devices --target docs/node-a
```

`mason login <origin> [--name <target>] [--pin <pin>]` signs in with a
device code: it prints a code and the page to approve it on, and stores the
origin, pin and the personal key the master makes in `~/.mason/config.json`
(`MASON_CONFIG` names another file). `mason targets list` shows the
targets and `mason targets default <name>` makes one the default. Every
testing command (`devices`, `device <id>`, `lease`, `screenshot`, `test`, …)
takes `--target <name>`, or `--target <name>/<node>` for one node's devices,
on every call: without it the command runs on this computer, whatever
`MASON_TARGET` or the default says. `MASON_TARGET` and the default reach
the remote commands that go over HTTPS (`machine`, `ssh`, `scp`, `storage`,
`address`, `snapshot`, `keys`, `nodes`, `cluster mesh`, `cloud`,
`runs list`, `builds`, `test --build`, …). The commands that run on a
node's control socket (`mason backup`, `mason cluster check`,
`mason runs cleanup`, `mason apple`, `mason releases`, `mason recover`,
`mason host trust-root`) refuse it and exit 2: run them where the node
runs, with `--data <dir>` when its data is not in `~/.mason`. The masond
commands `mason` passes on, such as `status`, and `mason api` never read
it. A key from a file works too: `--key-file <file>` and `--pin <pin>`
beside a named target (`--target <name> --key-file <file>`) replace its key
and pin; only the remote commands take an address, with `--url` (and
`--pin`), or `MASON_URL` with `MASON_PIN`, the key from `--key-file` or
`MASON_API_KEY` either way. `MASON_PIN` goes only with `MASON_URL`: beside
`--url` it is ignored, so give `--pin`.

The key needs `testDevices.read` and `testDevices.lease` for devices,
`testDevices.cloud` for Device Farm, `testMachines.lease` for test machines
and address pairs, and `testStorage.use` for test Spaces (see
[Authentication](api.md#1-authentication)). An administrator makes a key for
a runner with just those permissions:

```sh
mason keys create --role manager --name e2e-runner --permissions testDevices.read,testDevices.lease,testDevices.cloud,testMachines.lease,testStorage.use --out runner.key --target docs
```

`mason login <origin> --default builds` makes the new target the remote
commands' default. The keys for testing and for builds may be different
keys on different clusters: a target is one cluster's address, pin and key,
so the testing commands' `--target` and the remote commands' default can
name different targets.

## 4. Command map

Every maestro-d command and its `mason` spelling. The one-shots and the
commands that act on one device follow `device <id>`, the device management
commands follow `devices`, and the daemon's own commands follow `daemon`.

| maestro-d | mason |
| --- | --- |
| `maestro-d tapOn Login` (any one-shot) | `mason device <id> tapOn Login` |
| `maestro-d run`, `get`, `set`, `eval`, `commands`, `hierarchy`, `uninstall`, `installApp`, `shell` | `mason device <id> run`, … (the same word after `device <id>`) |
| `maestro-d device list`, `catalog`, `create`, `delete`, `start`, `stop` | `mason devices list`, … |
| `maestro-d serve`, `start`, `stop`, `status`, `ps`, `attach`, `detach`, `gc` | `mason daemon serve`, … |
| `maestro-d lease`, `reserve`, `claim`, `renew`, `release`, `stream`, `screenshot`, `install`, `pack`, `doctor`, `lint` | `mason lease`, … (the same word) |
| `maestro-d test flow.yaml` | `mason test flow.yaml`; `--target <name>` runs it through Mason; `--build <run id\|branch>` installs a build first |
| `maestro-d devices` | `mason devices` (the local listing; `--target <name>` lists a cluster's) |
| `maestro-d version` | `mason version` (Mason's version line, not maestro-d's) |
| `maestro-d-hub start`, `maestro-d hub service install` | None: every masond node shares its devices in the cluster mesh; see `mason devices list --target <name>` and `mason cluster mesh` |
| `maestro-d devicefarm account`, `apps`, `upload`, `sessions` | None: Device Farm is an `aws` account on the master; see `mason cloud devicefarm` and `mason lease --location cloud` |
| `maestro-d wda version`, `update` | None: `mason` has no `wda` command; the engine uses the WebDriverAgent it bundles, and a masond node signs it with the master's Apple team |

`mason` does not answer to `hub`, `wda` or a one-shot such as `tapOn`
straight after it: a one-shot follows `device <id>`, and each exits 2 with
`unknown command`.

A session that used maestro-d's commands against a hub, on Mason:

```sh
mason lease --target docs --device mock-1@node-a --ttl 5m --holder my-tests
mason device mock-1@node-a launchApp com.example.app --target docs
mason device mock-1@node-a tapOn Login --target docs
mason screenshot shot.png --device mock-1@node-a --target docs
mason renew --device mock-1@node-a --ttl 10m --target docs
mason release --device mock-1@node-a --target docs
```

A device's id through a target is `<device>@<mesh name>`: the device's own
id and the mesh name of the node it is attached to, as
`mason devices --target docs` lists it. A lease taken with an API key is
held by `key:<key id>`; `--holder` labels it. A flow runs the same way:

```sh
mason test flow.yaml --device mock-1@node-a --target docs
mason test flow.yaml --build main --device mock-1@node-a --target docs
```

## 5. The local daemon

The local daemon (devices on this computer, no target) keeps working as it
did, under new names:

| maestro-d | Mason |
| --- | --- |
| `~/.maestro-d` (`MAESTRO_D_HOME`) | `~/.mason/daemon` (`MASON_DAEMON_HOME`) |
| `MAESTRO_D` (the daemon's name) | `MASON_DAEMON` |
| `MAESTRO_DEVICE` | `MASON_DEVICE` |
| `MAESTRO_D_BIN` | `MASON_CLI_BIN` |

`mason` and `@edge.app/mason` no longer read the old names. A client
that keeps `MAESTRO_D_HOME` set gets `~/.mason/daemon` with no warning, so
set the new name and remove the old one: the old one is never read, so
keeping it beside the new one only hides which value is in use. The
client's lease file and the local computer device's file move with the
home: `<home>/leases.json` and `<home>/computer.json`.

```sh
MASON_DAEMON=my-tests mason daemon start
MASON_DAEMON=my-tests mason daemon status
mason daemon ps
MASON_DAEMON=my-tests mason daemon stop
```

On a masond node, the computer device's credentials come from the
master, where **Settings → Screens and AI keys** sets them, not from a
local file.

## 6. The JavaScript client

- `import { MaestroD } from 'maestro-d'` → `import { Mason } from '@edge.app/mason'`
- `MaestroD.connect(…)` → `Mason.connect(…)`
- `MaestroDevice` → `MasonDevice`
- `MaestroError` → `MasonError`
- `isMaestroError` → `isMasonError`
- maestro-d's `hubBinary` has no counterpart: the client runs no hub.
- The command types come from `@edge.app/mason-types/testing`.

Every method keeps its name and options. Connecting to the local daemon,
attaching a device, and driving it:

```js
import { Mason } from '@edge.app/mason'

const mason = await Mason.connect({ name: 'my-tests' })
const device = await mason.attach({ device: '<udid>', appId: 'com.example.app' })
await device.launchApp()
await device.tapOn('Login')
const png = await device.screenshot()
await device.detach()
await mason.shutdown()
```

The hub options keep their names: `Mason.connect({ hub, token, ca })`
reaches a maestro-d 3.4.x hub, and still reads `MAESTRO_D_HUB`,
`MAESTRO_D_TOKEN` and `MAESTRO_D_CA` when they are not given. `hub: false`
ignores `MAESTRO_D_HUB` and, with no `url`, opens this machine's named
daemon; `connect` still dials a `url` it is given.

The client reaches a Mason target: give it the target's
`/api/v2/test-devices` URL, an API key as `token`, and the node's
certificate pin, which `masond status` prints on that node:

```js
import { Mason } from '@edge.app/mason'

const mason = await Mason.connect({
  url: 'https://mason.example.com/api/v2/test-devices',
  token: process.env.MASON_API_KEY,
  pin: 'sha256//…',
})
const devices = await mason.devices()
const device = await mason.lease({ device: devices[0].id })
const leases = await mason.leases()
await device.tapOn('Login')
await device.release()
await mason.close()
```

A url with a path is a target: every call goes to that path plus what
follows the client's `/v1/` (`/v1/devices` is sent as
`/api/v2/test-devices/devices`), as to a hub: no working directory is sent,
files are uploaded and outputs fetched back. A url with no path keeps
`/v1/`. `hub: true` beside such a url is accepted and changes nothing.
The pin is checked on every connection before any request is sent; a
mismatch rejects `DAEMON_UNAVAILABLE`. A pin needs an `https://` url and
does not go with `ca`. `Mason.attach({ url, token, pin, device })`
connects to the target and attaches the device in one call.

The key needs `testDevices.read` to list devices and leases, and
`testDevices.lease` to lease and drive a device (section 3).

What the client has that maestro-d's does not is in
[Only in `@edge.app/mason`](../engine/docs/daemon/js.md#only-in-edgeappmason).

## 7. REST

A hub's `/v1/<path>` with a client bearer token becomes
`/api/v2/test-devices/<path>` on any node of the cluster (master, host or
worker), with an API key as the bearer and the node's certificate pin
trusted. The node forwards the request to its engine's `/v1/<path>`, so the
paths after the prefix, the bodies and the lease header
(`X-Maestro-Lease`) are unchanged (see
[Test devices](api.md#18-test-devices)). A node whose certificate is its
own rather than one a public CA signed (the default) needs its pin, which
`masond status` prints on that node; curl takes it with
`--insecure --pinnedpubkey` (see [Conventions](api.md#conventions)):

```sh
curl -sS --insecure --pinnedpubkey 'sha256//…' -H "Authorization: Bearer $KEY" https://mason.example.com/api/v2/test-devices/devices
```

The standalone viewer on a hub's port is replaced by the viewer on the Test
devices page, `/test-devices`.

## 8. Clients loaded from a checkout

Some runners load the JavaScript client from a checkout instead of npm,
through `MAESTRO_D_CLIENT_ROOT` or a client-root setting of their own.

**Mason's own web end-to-end tests** (`src/master/browser.test.ts`,
`uiAcceptance.test.ts`, `screens.test.ts`, `safari.test.ts` and
`src/web/theme/bridge.test.ts`) load maestro-d's client and call
`MaestroD.connect`. Until cut-over, point the root at Mason's in-tree copy
of it, `engine/npm/maestro-d`, and run one compiled test from the
repository root:

```sh
npm run build
make engine-build
(cd engine/npm/maestro-d && npm ci && npm run build)
rm -rf /tmp/web-e2e && mkdir -m 700 /tmp/web-e2e
MASON_WEB_E2E=1 MAESTRO_D_CLIENT_ROOT=$PWD/engine/npm/maestro-d MAESTRO_D_BIN=$PWD/dist/engine/bin/maestro-d MAESTRO_D=web-e2e MAESTRO_D_HOME=/tmp/web-e2e/daemon MASON_BROWSER_BIN=<Chrome> MASON_TEST_ROOT=/tmp/web-e2e MASON_ARTIFACTS=/tmp/web-e2e/artifacts npx mocha --require=./lib/test/fixtureRoots.test.js --timeout 600000 lib/master/browser.test.js
```

`MASON_BROWSER_BIN` is this computer's Chrome: `/usr/bin/google-chrome` on
Linux, `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on a
Mac (quote it, for the spaces). A path that does not exist fails the attach
with a spawn error that does not name the variable.
`MASON_TEST_ROOT` must be a directory only its owner can enter (mode 700):
the test's master refuses a data directory others can reach. Pointing the root at `npm/mason` fails: that package exports `Mason`,
not `MaestroD`. At cut-over the tests load `Mason` from `npm/mason` and
the variable goes.

**The engine's end-to-end scripts** (`engine/e2e/*.e2e.ts`) take the same
root, and default to `npm/maestro-d` under `engine/`. They run the
`maestro-d` binary from a maestro-d home, which only the engine Makefile's
`install-home` target fills: in `engine/`, `make` and `make build` compile
into `engine/` and write nothing outside it, so a script that ran
`make build` to install now runs `make install-home`, with
`INSTALL_DIR=<dir>` for a scratch home (else `$MAESTRO_D_HOME`, else
`~/.maestro-d`). From the repository root, `make engine-build` stages the
same binaries in `dist/engine/bin` instead and installs nothing.

**An e2e runner that loads the client from a checkout** (a client-root
setting pointing at a maestro-d checkout's `npm/maestro-d`, a hub address
and a hub token) moves like this:

- The client root becomes a dependency on `@edge.app/mason`
  (section 2).
- The hub address becomes a target, and the hub token a Mason API key with
  `testDevices.read` and `testDevices.lease` (section 3).
- Capability matching reads each device's capabilities as the master's node
  configuration sets them, plus the features a physical phone or tablet has
  by its kind (`microphone` and `push` on an iPhone or iPad, `microphone` on
  an Android device) unless its `capabilities` name them in
  `withoutFeatures`. An `installApp.allowHosts` list in a hub's `config.json`
  becomes the cluster's install hosts (`installAppHosts`).
- Downloading a Mason build and installing it becomes
  `mason test --build <run id|branch>`, or `GET /api/v2/builds/:id/download`
  then `mason install`.
- The runner's device calls go through the JavaScript client with the
  target's `url` (`https://<origin>/api/v2/test-devices`), the API key as
  `token`, and the node's `pin` (section 6).

## 9. Moving test infrastructure onto Mason

A runner that manages its own DigitalOcean stack droplets, a pool of
reserved IPs with A records, and a Space and Spaces key per stack can hand
each of them to Mason. The master buys and reaps them in its own cloud
accounts, under one budget, and the runner keeps only an API key:

| Runner today | Mason 2.0 |
| --- | --- |
| Creates and destroys stack droplets with its own DigitalOcean token | `mason machine create ubuntu@'>=24.04' --ttl 4h --min-cores 4 --init stack.sh`, `mason machine destroy <id>`; the master's reaper destroys a machine whose time is up: its TTL, or its pool's hours (8 unless set), or 30 minutes idle (unless set). A run that waits with nothing passing over SSH says so with `mason machine keep <id>` every few minutes |
| SSH with its own keys, or an ssh2 library client | `mason ssh <id> -- <command>`, `mason scp`, `mason ssh-config`; a library client uses `mason ssh --proxy <id>` as its socket |
| A pool of reserved IPs, each with a permanent A record | An administrator imports the pairs once (`mason address candidates`, `mason address import <name>…`); a stack claims one at create (`--address-pair`, `--address-pair-name <name>`) or later (`mason machine address claim <id> [<name>]`); `mason machine address release <id>` gives it back, and destroy releases it |
| Freezes a stack and thaws it later | `mason machine snapshot <id> --name <name>`, `mason machine restore <id> <s>`, `mason machine create --from-snapshot <s> --ttl <duration>` |
| A Space and a scoped Spaces key per stack | `mason storage create --region <r> --ttl <hours> --out <file>` (the key's secret is returned once), `mason storage delete <name>` |
| Its own spend tracking | One `cloud.monthlyBudget` for pools, machines, snapshots, Spaces and Device Farm, checked one create at a time, with `mason machine spend`; `mason address spend` reports the pairs' dollars beside it, not counted in it |
| Stack droplets that run a device worker | A machine that runs a masond worker joins the cluster mesh through the master's relay: `mason nodes add --address machine:<id>:<port> --key <pairing key>` (section 11) |

A stack's life, with a pair `pair-1.example.com` an administrator has
imported:

```sh
mason address list --target docs
mason storage create --region nyc3 --ttl 4 --out space.json --target docs
mason machine create ubuntu@'>=24.04' --ttl 4h --address-pair --address-pair-name pair-1.example.com --init stack.sh --target docs
mason machine list --target docs
mason ssh <id> --target docs -- hostname
mason scp stack.sh <id>:/tmp/stack.sh --target docs
mason machine snapshot <id> --name frozen --ttl 48h --target docs
mason machine restore <id> frozen --target docs
mason machine create --from-snapshot frozen --ttl 4h --address-pair --target docs
mason machine destroy <id> --target docs
mason storage delete <space> --target docs
```

The init script runs once as the machine comes up, with the claimed pair in
`MASON_ADDRESS_NAME` (`pair-1.example.com`) and `MASON_ADDRESS_IP`
(`203.0.113.10`). `mason ssh-config` prints an OpenSSH block, so plain
`ssh` and `scp` reach the machines too.

Every create that costs money reads the one budget first. A machine, a
snapshot or a Space over a spent budget is refused with 409
`The monthly cloud budget of $<n> is spent. It resets on <YYYY-MM-DD> at
00:00 UTC; an administrator can raise it in Settings, under Cloud
budget`, or 503 `The monthly cloud budget cannot be checked: <why>` when a part of it
cannot be read, and a Device Farm lease with the same sentence. Creates are checked one at a time, and a machine's create holds its
first hour at its size's price for two minutes while it is made, so of
several stacks created at once only those the budget covers are made.

Importing the pairs is an administrator's job, done once. Mason never
creates or deletes a reserved IP or a DNS record: it imports pairs that
already exist (a reserved IP with an A record in a domain of one of its
cloud accounts), and `mason address remove` only forgets one.

```sh
mason address candidates --target docs
mason address import pair-1.example.com pair-2.example.com --target docs
mason address spend --target docs
```

The runner's key needs `testMachines.lease` and `testStorage.use`;
importing pairs needs `testMachines.manage`. A Masonfile stage's socket
(`MASON_SOCKET`) comes after 2.0, so a runner reaches the master over HTTPS
with its key. See [Test machines and the SSH relay](api.md#20-test-machines-and-the-ssh-relay),
[Address pairs](api.md#21-address-pairs),
[Snapshots of test machines](api.md#22-snapshots-of-test-machines),
[Test storage](api.md#19-test-storage) and the cloud budget under
[Settings](api.md#12-settings).

## 10. What Mason 2.0 removed or changed

| Area and change | What a maestro-d 3.4.x client notices | What replaces it |
| --- | --- | --- |
| Engine and hub: the program | There is no `maestro-d` or `maestro-d-hub` program in Mason | `mason` (section 4) |
| Engine and hub: `hub` | `hub` is unknown to `mason` (exit 2) | Every masond node shares its devices; `mason devices list --target <name>` |
| Engine and hub: `wda` | `wda` is unknown to `mason`; `wda version` and `wda update` have no replacement command | The WebDriverAgent the engine bundles |
| Engine and hub: a flat one-shot | A one-shot straight after `mason` is unknown (exit 2) | `mason device <id> tapOn Login` |
| Engine and hub: `version` | `mason version` prints Mason's version, not maestro-d's | Nothing to change but a parser of that line |
| Engine and hub: environment | `MAESTRO_D_HOME`, `MAESTRO_D`, `MAESTRO_DEVICE` and `MAESTRO_D_BIN` are no longer read | `MASON_DAEMON_HOME`, `MASON_DAEMON`, `MASON_DEVICE`, `MASON_CLI_BIN` (section 5) |
| Engine and hub: building from a checkout | `make` and `make build` in `engine/` compile into `engine/` and no longer install into `~/.maestro-d` | `make install-home` in `engine/` (section 8) |
| Engine and hub: client token | The engine inside masond has no client TCP listener, no client token and no page on 9400 | A target and an API key (section 3) |
| Engine and hub: hub address | `--target-hub` and `MAESTRO_D_HUB` are not `mason` options | `--target <name>` on every testing command |
| Mesh: discovery | No mDNS, no `--peer`, no shared peer token; `mason-engine serve` refuses `--peer`, `--peer-token-file` and `--no-mdns` | Peers come from the master over mutual TLS against the cluster CA; `mason cluster mesh` shows them |
| Mesh: device ids | A device through a target is `<device>@<mesh name>` | `mason nodes mesh-name` renames a member; `masond <role> --mesh-port` (default 9330) |
| Mesh: versions | Members link whatever their Mason versions; a node on 2.17 or earlier refuses a member of another major version or more than one minor version away | None: the master upgrades its workers and hosts. A host without an updater is named, with the command to run on it, by `mason cluster check` |
| Dashboard: the page | The dashboard at `https://<host>:9400/` is gone, with the hub's flag and environment variable that set its port | The Test devices page at `/test-devices` on the master and the host |
| Device configuration: sharing | A hub's `config.json` (shared devices, names, capabilities, shaping, lease limits, `installApp.allowHosts`) is not read; `/v1/config/devices` answers 404 | Test devices → Nodes on the master (`GET`, `PUT` and `DELETE /api/v2/nodes/<fingerprint>/devices`, `testDevices.manage`); an upgraded node seeds its configuration from its old hub's sharing once, without its shaping calls: pair a UDM conditioner and pick it for the device instead |
| Device configuration: signing | masond takes no `--share-local` and no `MAESTRO_TEAM_ID` | WebDriverAgent is signed with the master's Apple team |
| Logs: device steps | Every device step is recorded, values with secret names reduced to their length, and kept 30 days | The Logs page `/logs` and the Test commands tab of the Test devices page (`/test-devices?tab=commands`, or a device row's Commands link; `/test-devices/commands` still answers); `/api/v2/logs/*` with `audit.read` |
| Logs: SSH sessions and resource events | Every SSH session through the master's relay is recorded with its bytes and forwards, and kept 30 days; test storage, address pair and snapshot changes are master system-log lines | `GET /api/v2/logs/ssh-sessions` and `GET /api/v2/logs/system` with `audit.read`; the `audit` table keeps its rows |
| Logs: OpenSearch | With OpenSearch connected (Settings → Logs), system logs, device commands and SSH sessions go there, and a node's `daemon.log` rotates at half of `tailMb` | The `logShipping` settings area |
| Device Farm: credentials | maestro-d's credentials file, the ambient AWS chain and `~/.aws` are not read | An `aws` cloud account on the master: `mason cloud accounts add --provider aws --name <n> --access-key-id <id> --key-stdin` |
| Device Farm: commands | `devicefarm` is not a `mason` command | `mason cloud devicefarm set --account <id>`, `mason cloud devicefarm set --off`, `mason cloud devicefarm limits <account id>`, `mason lease --location cloud`, `mason devices list --location cloud` |
| Device Farm: devices | Cloud devices are the master engine's, `df-<8 hex>@<master's mesh name>`, in `us-west-2` only; `testDevices.cloud` is a developer's by default; a session is priced under the session length its account had when it started | One `cloud.monthlyBudget` for Device Farm, pools, machines and storage |
| Machines and storage: new | Test machines, address pairs, snapshots and test Spaces are new; nothing is removed | `mason machine`, `mason ssh`, `mason address`, `mason snapshot`, `mason storage` |

## 11. What the cross-lane integration adds

The last integration of Mason 2.0's branches joins its parts together:

- **Test machines in the mesh.** A test machine that runs a masond worker
  joins the cluster mesh through the master's SSH relay, though no peer
  can dial it: pair it with
  `mason nodes add --address machine:<id>:<port> --key <pairing key>`
  (the port is its link port, 9310 when left out). Its devices are listed
  and leased at every node like any other node's. A lease does not keep the
  machine from going idle: a run that waits with one calls
  `mason machine keep <id>` every few minutes. Only its own mesh links
  pass through the master; a pair of nodes that can reach each other still
  links directly. Pairing a machine needs `nodes.change` and either the
  machine's lease or `testMachines.manage`. A worker no peer can dial that
  is not a test machine is not supported. See
  [Mesh links through the relay](api.md#mesh-links-through-the-relay).
- **SSH sessions in the logs.** Every session through the relay
  (`mason ssh`, `mason scp`, `--forward`, `--proxy`) is one record, with
  its bytes and forwards, on the Logs page and at
  `GET /api/v2/logs/ssh-sessions` (`audit.read`), for 30 days; with
  OpenSearch connected it goes there.
- **Resource events in the logs.** Test storage's, address pairs' and
  snapshots' changes, and a machine's restore, are also master system-log
  lines (`<action> <target> by <actor>`), read and shipped with the
  master's other lines. See
  [Audit and system logs](api.md#audit-and-system-logs).
- **One budget for every create.** The creates that cost money are checked
  against `cloud.monthlyBudget` one at a time, and a machine holds its
  first hour while it is made (section 9). The budget's answer and the
  Cloud page show each kind's share, and `pending` while a
  machine's first hour is held. See [Cloud budget](api.md#cloud-budget).
- **The Test commands tab.** The Test devices page on the master and the
  host has a Test commands tab (`/test-devices?tab=commands`, for
  `audit.read`) showing the device-command records, and each device row
  links to its own. See [Pages](api.md#pages).

## 12. What goes at cut-over

These happen with Mason 2.0's cut-over, not before:

- The frozen maestro-d trees in Mason's repository are deleted:
  `engine/cmd/maestro-d`, `engine/cmd/maestro-d-hub`,
  `engine/pkg/cli/hubcmd`, `engine/pkg/hub/mdns`, `engine/npm/maestro-d`
  and `engine/docs/daemon/`.
- The last maestro-d 4.x release ships with a deprecation notice that points
  here.
- The standalone maestro-d hubs are retired: their devices are shared by
  masond nodes.
- Mason's own web end-to-end tests load `Mason` from `npm/mason`, and
  `MAESTRO_D_CLIENT_ROOT` goes (section 8).
