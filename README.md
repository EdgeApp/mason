# Mason

Mason builds, signs and distributes apps. A cluster has three kinds of node,
each the same `mason` program:

- the **master** holds the only database: projects, people, keys, settings,
  runs, build numbers and the Apple and GitHub credentials. It dials every
  other node over an authenticated WebSocket link and decides what runs where.
- **workers** run Masonfile stages. They keep no configuration of their own;
  the master tells each one which tools its node type needs. Each keeps a
  copy of the master's API keys (digests only) for its test-device
  listener, which it honours for the cluster's offline grace (72 hours by
  default) while the master is away.
- the **host** serves the catalog, installs, device registration and sign-in
  from a replicated cache, and keeps serving builds while the master is away.
  It holds no secrets. The master serves the same Install apps and Devices
  pages to people signed in on it, getting their data and files from the
  host over its link.

The Masonfile reference, with every option and the stage API, is
[docs/masonfile.md](docs/masonfile.md). The master's HTTP API is
[docs/api.md](docs/api.md). Moving a maestro-d client to Mason 2.0 is
[docs/migrating-to-mason.md](docs/migrating-to-mason.md).

Nodes link only to the master. Workers report their stages and logs over
their link, and the files a stage publishes, saves or fetches travel over it
too, so a worker needs no route to the host. The host has its own link to the
master, over which it receives the master's replicated data and the files
stages publish, and forwards its pages' requests for live run updates.

## Installing

A release needs no Node.js or npm. It has two programs. `masond` is the
service: it runs a node (`master`, `worker` or `host`), installs it as a
service, sets it up, imports, updates and reports its state. `mason` is the
command line: it signs in to a master or host (`mason login`), manages the
cluster (`mason nodes`, `mason projects`, `mason runs`, `mason keys`,
`mason cluster check`, `mason backup`, …), downloads builds, and runs
Maestro flows on this computer's devices (`mason test`). `mason` hands the
service's commands to `masond`, so `mason status` runs `masond status`.
One command on each computer installs both and starts its role as a service:

```sh
curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh | bash -s -- master
curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh | bash -s -- worker
curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh | bash -s -- host
masond status       # role, state, version, fingerprint, web address
```

A new master is also a worker, as a standalone Jenkins is: it alone runs
setup and builds, and more workers add capacity. A host is needed to serve
installs and published builds. The master can also make its host and its
workers itself on a cloud account (the Cloud and Nodes pages), installing
this same release on them.

- It asks for your password once (or run it as `… | sudo bash -s -- master`).
  The service runs as the account that ran the command, with its data in
  that account's `~/.mason`. Run as root with no other account, Linux uses a
  `mason` system user instead; on macOS the service needs a logged-in account
  for Xcode and keychains.
- Words after the role go to `masond <role> --install`: `master --worker` (adds
  a worker to a master made by an earlier release, which runs none without
  it), `master --port 9400`, `host --port 8443 --link-port 9420`.
  The defaults are 9300 for the master, 9200 for the host's web, 9320 for a
  worker's web (`masond worker --port`), 9310 for links and 9330 for the
  device engines' cluster mesh (`--mesh-port`).
- `--version <x.y.z>` installs another release; without a role it installs only
  the programs, and `sudo masond <role> --install` starts it later.
- `… | bash -s -- uninstall worker` stops the service and removes the programs
  (`/opt/mason`, `/usr/local/bin/mason` and `/usr/local/bin/masond`); the data
  directory is kept.
- The install directory (`/opt/mason`, or `~/.mason/app` with `--user`) holds
  each release in `<version>/`, the `current` link, and the Node.js runtime
  the releases run in `node/<node version>/`, named by each release's
  `node-version` file. Releases that ship the same Node share that one
  runtime, so its path stays the same across Mason updates and macOS keeps
  its Local Network approval for it, which it ties to the program's path. A
  release whose Node of that version is a different build keeps and runs its
  own `node/`. A release installed by an installer from before this layout
  moves its runtime there the first time `masond` starts as an account that
  can write the install directory (root, for `/opt/mason`).
- `… | bash -s -- --cli` installs only `mason`, from the release's CLI archive
  (checked against `SHA256SUMS.cli`), in `/opt/mason-cli`, or `~/.mason/cli`
  and `~/.local/bin/mason` with `--user`. It takes no role, and `mason update`
  updates it to the latest release (or `--version <x.y.z>`), never to an older
  one, keeping the release that ran before. `… | bash -s -- --cli uninstall`
  removes it; an uninstall removes only the links into its own install.
- `… | bash -s -- udm-conditioner --ifaces br5:test1,br6:test2`, run on a
  UniFi Dream Machine Pro, installs Mason's UDM conditioner (per-device
  network shaping on the gateway's test VLANs; see
  [udm-conditioner/README.md](udm-conditioner/README.md)) from the release's
  `mason-udm-conditioner-<version>-any.tar.gz`, checked against
  `SHA256SUMS.udm`. It holds no Python: the gateway's `python3` runs it. It
  lives in `/persistent/mason-udm-conditioner`, migrates a 1.x
  `udm-conditioner`, and ends by printing a `masonudm1:` pairing key. Running
  it again upgrades in place, keeping the certificate, the pairing and the
  active shapes. The service survives a UniFi OS update by itself: an update
  keeps `/etc/systemd/system` and `/persistent`. When the gateway has
  `/data/on_boot.d` (unifi-common's on-boot runner), it also installs a hook
  there that puts the service back at boot should an update ever remove it;
  without one, re-run the command if that happens.
  `… | bash -s -- uninstall udm-conditioner` removes the service and the hook
  and keeps `/persistent/mason-udm-conditioner`.

### A worker on the master's computer

A new master runs a worker inside its own process: the master whose first
start (or a `masond setup` before it) creates its database records that it
does, and runs that worker on every start without a flag. It is typed
`on-prem` and labelled `builder` and `setup` when its node row is first made,
and an administrator changes its type and labels like any node's (the Nodes
page, `PUT /api/v2/nodes/:fingerprint`, `mason nodes set`). A master made by
an earlier release runs one only with `master --worker`, whose row is made with
`setup` alone. It is the simplest, but its stages run as the master's account, which can read the
master's database and every secret in it. A worker that runs only trusted
work (signing, say) on the same computer is better installed under an account
of its own. The installer's own `--user` means "no sudo" and does not apply
here, so this takes two steps: the one-line install of the master puts the
programs in place, then

```sh
sudo useradd --system --create-home --home-dir /home/mason-node --shell /usr/sbin/nologin mason-node
sudo masond worker --install --user mason-node --listen 127.0.0.1 --link-port 9310 --mesh-port 9331
```

installs the worker as that account, with its data in `/home/mason-node/.mason`,
listening on loopback so only the master on that computer reaches it, with a
mesh port of its own, since the master's engine already holds 9330. Pair it
with the address `127.0.0.1:9310` and the pairing key the install prints (it is
also in the worker's first log lines). Without `--user`, `sudo masond worker
--install` installs for the account that ran `sudo`, and reuses that account's
`~/.mason`, which on the master's computer is the master's own: the worker
then refuses to start because the directory is in use.

Every node also runs a device engine, `mason-engine`, whose home is
`MASON_DAEMON_HOME`, else `~/.mason/daemon`, and one home holds one engine.
Two nodes of one account on one computer (a master and a host, each with its
own `--data`) need a `MASON_DAEMON_HOME` each in the environment they start
with. Otherwise the second node's engine fails at every start, its test
devices answer 503, and `masond status` shows `failed (… last exit
code=HUB_RUNNING a hub is already running in <home>: give each masond node
on this computer its own MASON_DAEMON_HOME …)`. Nodes under accounts of
their own, as above, have homes of their own. Each node on one computer also
needs its own `--mesh-port` (a host beside the master: `--mesh-port 9331`),
since two engines cannot share one; otherwise the second's `masond status`
shows `Mesh: not joined: mesh listener …:9330: address already in use;
give each masond node on this computer its own --mesh-port`. A service
installed by a release without the mesh carries no `--mesh-port`: install the
second node's service again with one.

### Macs and Proxmox nodes as VM hosts

A worker on an Apple silicon Mac, the master's own `--worker` included, and
a worker installed on a Proxmox VE node can host VMs: pool machines and test
machines that cost nothing and count toward no budget. The Cloud page
has a card with **Add a pool** for each one.

- **A Mac** runs its VMs with [Tart](https://tart.run), as the worker's
  user. Where Tart is missing, the sheet's **Install Tart** installs it from
  Homebrew (and Homebrew first, below). Each VM runs behind softnet, on its
  own subnet: it reaches the internet and the Mac, never another VM. The
  helper installs a pinned softnet release, checked by its SHA-256,
  set-user-ID root in `/Library/Application Support/Mason/softnet`, and
  until it is there the Mac offers no pool and shows **Install Tart**. An
  image is pulled the first time a
  machine needs it. A pool's vCPUs may add up to the Mac's cores, and its
  memory to what macOS (4 GB), Mason (1 GB) and the VMs already running
  leave. A Mac runs at most two macOS VMs at once, Apple's licence. A macOS
  test machine is reached as root with an SSH key, root's password locked.
- **A Proxmox node** runs a worker that hosts VMs and runs no stages:

  ```sh
  curl -fsSL https://github.com/EdgeApp/mason/releases/latest/download/install.sh | bash -s -- worker --vm-host
  ```

  run as root on the node, then pair it like any worker. The sheet's
  **Set up Proxmox** asks for the VM storage and bridge, and makes on the
  cluster: the user `mason@pve`; the pool `mason`; the node's API token
  `mason@pve!<node>`, privilege-separated, whose secret stays in the
  worker's data directory; `PVEVMAdmin` on `/pool/mason`,
  `PVEDatastoreUser` on the VM storage and on `mason-snippets`, and
  `PVESDNUser` on the bridge, each for the user and the token; and the
  `mason-snippets` storage (snippets only) at `/var/lib/mason-snippets`,
  root's own and 0700, since Proxmox reads each VM's snippet as root: the
  worker writes them through the helper. Running it again changes only
  what is missing, and moves a `mason-snippets` storage at an earlier path. Mason changes no VM outside
  the `mason` pool and never the cluster's firewall. **Add template**
  downloads a distribution's cloud image (Ubuntu 24.04 or Debian 13),
  checks it against the distribution's sums, and makes a template of it in
  the pool. A pool's machines are linked clones of a template, each with
  its own cloud-init snippet. Its vCPUs and memory may be what the node's
  other VMs leave, and its storage what the VM storage has free.

A pool's machine that sits idle past its TTL is stopped and kept as the
next one's starting point, so its caches survive; each clone of it gets a
machine ID of its own. Each machine's screen is
shared with `mason pools vnc <pool> <machine>` (the **Screen sharing**
button on its row shows the command). It listens on 127.0.0.1, prints the
`vnc://` address that opens Screen Sharing, and carries the connection
through the master and the host, so neither needs to be reachable.
Test machines on a VM host cost $0, so `mason machine create` resolves to
one whenever it offers the platform. A request for `publicIp` or
`addressPair` goes to a Proxmox node only when it has public addresses
(below), and otherwise to a cloud.

#### Public addresses on a Proxmox node

A Proxmox node can give its VMs the additional IPv4 addresses its provider
routes to it, each to a virtual MAC of its own: Hetzner's single additional
IPs, each with a separate MAC requested in Robot (IPs → the address →
virtual MAC). A VM with one is reachable from the internet at it, and its
traffic leaves from it. The node is prepared once, as root, in this order:

1. **Bridge the public interface.** The interface that holds the main
   address and the default route becomes the port of a bridge that holds
   them instead, sending with the interface's own MAC, the one the provider
   knows. Keep a copy of `/etc/network/interfaces` and arm a revert first,
   so a mistake that cuts the node off undoes itself:

   ```sh
   cp -a /etc/network/interfaces /root/interfaces.pre-vmbr0
   systemd-run --unit=mason-vmbr0-revert --on-active=10min /bin/sh -c \
     'cp -a /root/interfaces.pre-vmbr0 /etc/network/interfaces && ifreload -a && pvesh set /cluster/sdn'
   ```

   Then move the interface's addresses, gateway and IPv6 stanza to the
   bridge (here the interface is `enp5s0`):

   ```
   iface enp5s0 inet manual

   auto vmbr0
   iface vmbr0 inet static
       address 198.51.100.143/26
       gateway 198.51.100.129
       bridge-ports enp5s0
       bridge-stp off
       bridge-fd 0
       hwaddress <enp5s0's MAC>
   ```

   A NAT or firewall rule that names the interface is changed to name
   `vmbr0` (one in the shared `cluster.fw` is copied into the node's own
   `host.fw` instead). Run `ifreload -a`, and `pvesh set /cluster/sdn` when
   an SDN subnet's SNAT follows the default route. From a new SSH session,
   check that the node answers on its address and port 8006 and reaches
   the internet, then `systemctl stop mason-vmbr0-revert.timer`. Otherwise
   the timer restores the old file within 10 minutes.
2. **Keep private VMs on a private bridge.** VMs without a public address
   would send with MACs the provider does not know, so Set up Proxmox's
   bridge must be another one: a bridge or SDN vnet behind the node's NAT.
   Mason refuses to add an address while the setup bridge is the public
   one, and to choose the public bridge while the node has addresses.
3. **Turn on the datacenter firewall.** Its IP and MAC filters are what
   keep each VM to its own address and MAC. Turning it on applies its
   default input policy, DROP, to every node of the cluster, so first add
   accept rules (Datacenter → Firewall) for TCP 9310 from the Mason master
   and for SSH and 8006 from where you manage the nodes. Then turn it on
   (Datacenter → Firewall → Options), leaving `ebtables` on. Mason refuses
   to add an address while either is off, and makes, restores or starts no
   VM with an address then.
4. **Add each address with its MAC.** In **Add a pool** on the node's card on the Cloud page, the
   Public addresses section takes an address and its virtual MAC (**Add
   address**) and lists who holds each; `PUT
   /api/v2/cloud/vm-hosts/<fingerprint>/wan/<ip>` with `{"mac": "…"}` does
   the same. Each address must lie in the public bridge's own subnet (for
   example, the main address's /26), since a VM takes that prefix and gateway; a
   node on a /32 with a point-to-point gateway, or an address from another
   subnet, is refused. Nothing on the node's network changes, then or when an
   address moves from one VM to another.

Then `mason machine create ubuntu@24.04 --public-ip --ttl 30m` makes a VM
with any free address at $0; a pool saved with **Public address** gives
each of its machines one, behind a DigitalOcean pool machine's inbound
rules plus ICMP; and an A record in a DigitalOcean account's domain that
points at one of the addresses is imported with `mason address import`, so
`--address-pair-name <name>` makes the VM with that address. An address
stays with its VM until the VM is destroyed, then goes back to the node's
free list. See [docs/api.md](docs/api.md#public-addresses).

Nodes need no device configuration of their own. Which test devices a node
shares, their names and limits, and the cluster's engine settings live on
the master (`PUT /api/v2/nodes/<fingerprint>/devices`, see
[docs/api.md](docs/api.md#node-device-configuration)), which pushes each node
its configuration; a node shares nothing until a manager adds a device. An
upgraded node keeps the devices its maestro-d hub shared: its first start of
this release reads the hub's `--share-device`, `--share-tv`, per-device
`--lease-max` and `config.json` devices (a node of an earlier Mason 2.0,
which shared every local device, keeps sharing them), and the master takes
them as that node's configuration. Others stay unshared until a manager
adds them.

A host on a public server can leave TLS to a terminator on the same machine,
such as Caddy with `builds.example.test { reverse_proxy 127.0.0.1:9200 }`:
its web port then serves plain HTTP on loopback, while the link stays on Mason's
own TLS for the master to reach:

```sh
sudo masond host --install --listen 127.0.0.1 --port 9200 --web-plain --link-listen 0.0.0.0 --link-port 9310
```

A worker behind a terminator also names the origin browsers reach it at, which
its master puts in device tickets: `--web-origin https://worker.example.test`.
A worker refuses `--web-plain` without it, since its session cookie needs HTTPS.

On first start the master prints a six-digit setup code. Create the first
administrator in the browser at the master's address, or from its terminal:

```sh
masond setup --username ada --password-stdin --api-key-out ~/.mason/admin.key
```

`masond update` installs a newer release on a node and restarts its services,
then asks the root helper (`mason-helper`, or `app.mason.helper` on macOS) to
restart into it once the requests it is serving are done; a helper that does
not answer is restarted by its service manager as root, and the update says
when it could not be. It keeps the new release and the one that ran before
it, and removes older releases and failed installs from the install directory
(`/opt/mason`, or `~/.mason/app` for a user install), and the Node runtimes in
its `node/` that no remaining release names and no process runs. Worker updates the
master pushes do the same: the helper answers the push, restarts the worker,
and restarts itself once no other request is in progress, taking no new one
meanwhile.

Root runs the helper only from files that root alone can change: the release,
its Node runtime, and every directory and link on the way to them. `sudo masond
worker --install` makes the files of an install in `/opt/mason` root's when it
can. Otherwise it installs the worker without the helper, removes a helper
installed before, and says which file is in the way and what to do. Without the
helper the worker runs builds with what the computer already has. It installs
no Xcode, simulator runtime, Homebrew, Tart, Docker or system package, changes
no system setting, sets up no Proxmox, and an install outside its user's home
takes no release from the master, whose `mason cluster check` says what to run.

A macOS VM of a pool has Mason in `/opt/mason`, installed as root by its first
boot, and the helper; its worker runs as the image's account, with its data in
`~/.mason`. A VM made from an older snapshot, which has Mason in that account's
home, is moved there as it starts.

A worker upgraded from Mason 2.17 or earlier has files that belong to another
account until they are installed once more by this release. Its new helper does
that as it starts, or the master sends the release a second time. Where neither
can, `mason cluster check` and the worker's log name the command to run, such as
`sudo mason update`, and the helper goes on serving meanwhile.

## Pairing nodes

A new worker or host prints a pairing key when it first starts. Pair it from
the master's Nodes page (**Add node**), or from the master's computer. A
worker paired with `mason nodes add` or **Add node** is typed `on-prem` and
labelled `builder` and `setup` unless it is given others:

```sh
mason nodes add --address 192.168.1.20:9310 --key mason1:…
mason nodes set second --type mac-xcode --label setup --label apple-signing --slots 2
mason settings set host --file host.json     # {"origin": "https://builds.example.test"}
```

### A UDM conditioner

A UniFi Dream Machine Pro that shapes the test phones' Wi-Fi traffic is paired
the same way. `install.sh udm-conditioner` (Installing, above) ends by printing
a `masonudm1:` key; paste it into **Admin → Nodes → Pair a node**, which shows
the install command to run on the gateway first, or run:

```sh
mason nodes add --address 10.10.7.1:10443 --key masonudm1:…
mason conditioners list
```

The master pairs it over HTTPS pinned to the key's certificate and keeps the
root key both sides derived; the gateway then answers only signed requests,
except an unsigned `GET /v1/health`. It appears on the Nodes page as a UDM
conditioner with its version, interfaces and devices shaped, where it is
renamed or removed (`mason conditioners rename|remove`; removal is refused
while devices use it). A shared phone's **Traffic shaping** in the Test
devices page's Nodes tab can then be **UDM conditioner**: `mason device <id>
setTrafficShape --latencyMs 100` (or the REST and JavaScript equivalents)
shapes exactly that phone's Wi-Fi address, and releasing the lease clears it
(docs/api.md, Node device configuration). Each node shapes with its own key
derived from the conditioner's, which it gets in its configuration push.

A stage runs on a node that matches its `on` selector: the node's type, OS and
architecture, and every label the selector names. A node's name, type, labels
and slots are set on the Nodes page (each node's **Edit**), with
`PUT /api/v2/nodes/:fingerprint`, or with `mason nodes set`; each replaces the
node's labels with the ones it is given. A worker may also be paired with its
type and labels.

A run's setup, which executes the branch's Masonfile, runs only on nodes
labelled `setup`. A paired worker, a pool on a VM host and a new master's own
worker carry that label (with `builder`) until an administrator removes it;
a pool on a cloud account and a permanent cloud node carry only `builder`
(typed `cloud`), so their machines are not started for a setup. A node dedicated to some stages
takes a type and a label of its own and no `setup`: it then never runs a
setup, and takes a stage only when the stage's selector matches it, by its
type or label, or by OS and architecture alone. Stages that should stay off
it select by type. A signing node that holds an Android keystore, for example:

```sh
mason nodes set jack3 --name android-signer --type android-signer --label android-signing --slots 1
```

with the signing stage `on: { labels: ['android-signing'] }` and
`checkout: false`, so the node gets the stashed packages and the Masonfile
but none of the repository (see [docs/masonfile.md](docs/masonfile.md)).
A secret reaches only the node running a stage that declares it, so a
keystore only the signing stage declares reaches only the signing node.

Node types (`mason settings set nodeTypes`) list the software every node of
that type keeps: Xcode versions, Node, Java, the Android SDK packages (their
licences accepted by an administrator per type) and Homebrew or apt packages.
On a macOS node whose type lists `brew` packages, or where Install Tart
runs, and that has no Homebrew, the node's privileged helper installs
Homebrew in `/opt/homebrew`, owned by the worker's user, with no password
asked: Command Line Tools first when missing, then Homebrew's latest release
and `brew update`. A Homebrew already there is left as it is.
Each node's page lists what still needs a person, such as a macOS permission.

`mason cluster check` reports every node: linked or not, its Mason version
against the master's, a worker's last inventory and quarantine, and the
host's cache revision lag, outbox depth and refused messages. It exits
non-zero until everything is green. A worker or host the master is upgrading
shows as updating to that release for up to 20 minutes, which nobody needs to
act on; after that, or when the upgrade failed, the check says why.

The master upgrades every worker and host of the cluster to its current
release (`mason releases current`), within one major version. A node of
another version keeps working until then: it stays linked, and its devices
stay in use. Workers are sent the release when they are idle. A host is asked
over its link to update: it writes the request in its data directory, and the
updater that `--install` set up installs that release and restarts the host.
No SSH is involved. The updater downloads the release from GitHub, so a host
needs it published there, where a worker does not: one that only the master has
(`mason releases add`) reaches no host. This covers a host installed by hand and
one the master made on a cloud provider alike; the Nodes page shows a cloud host
as **updating** until it links again on the release, or the reason it could not.
A host installed by hand that is not back within 20 minutes, or that refuses, is
asked again an hour later.

- On Linux the updater is a root unit, `mason-host-update.path`. On macOS it
  is a launchd job of each account's host, `app.mason.host-update-<user ID>`:
  the user's own (`~/Library/LaunchAgents`) when Mason is installed in the
  user's home (`install.sh --user`), else root's (`/Library/LaunchDaemons`).
- Root runs an updater only from files that root alone can change. When it
  installs a service, `masond … --install` makes the files of an install in
  `/opt/mason` root's, where Mason 2.17 or earlier left them to another
  account. For an install root cannot trust (in another user's home, on Linux
  in any home, or in a directory others can write), it installs the service
  without an updater and says so: install Mason with `install.sh` as root in
  `/opt/mason`, then the service from there. Where only the install directory
  or one above it is not root's, it gives the command that makes it root's.
- A Mason that runs from a source checkout gets no updater, and refuses an
  update from the master: update it with git.
- A host's updater, a worker's push and `sudo mason update` can run at the same
  time on one computer: each unpacks into a directory of its own and puts the
  whole release in place at once. A worker that is sent an older release than
  the one another node has installed there meanwhile restarts into that one.
- An install with no copy of `install.sh`, which `mason update` needs, says so
  with the command that installs the release again. A release that a master
  pushed to a worker of Mason 2.17 or earlier had none; this one brings its own.
- A host on Mason 2.17 or earlier that shares its computer with a worker is
  asked only while that worker is idle, making, changing or removing a VM
  included, and the worker takes no new stage or VM work until the host is
  back; the check says `waits to update until <worker> is
  idle`. After three updates in a row that did not come back, it is asked once
  a day.
- **Before you upgrade the master**, look for Linux hosts on Mason 2.17 or
  earlier whose computer also runs a master, or a worker of another master.
  Their updater restarts every Mason service on the computer, and this master
  cannot see whether the other one is busy, so a running stage would be cut
  off. Upgrade such a host by hand first, when nothing runs there: `sudo mason
  update`. From this release on, an updater restarts its own host alone.
- A macOS host installed by Mason 2.17 or earlier has no updater, and two
  commands on it give it one: `sudo mason update`, which its message in
  `mason cluster check` names (`Run sudo mason update on it once, or recreate
  it`), and then the host's `--install` command with the options it was
  installed with, such as `sudo masond host --install --user ada --data
  /Users/ada/.mason --port 9200`. If the second is not run, the host stays on
  that release, and when the next one is out the check shows the whole command,
  with the host's own options. It keeps the host's data and pairing, and adds
  the updater. A host run in a terminal has no updater either, and its message
  gives the command.

## Signing in

People sign in to the master's pages, and to the host's, with a username and
password, or with a sign-in provider such as Google (Settings → **Sign-in**).
The host offers the enabled providers at its own address. The master offers
them once its public address is set in the same card (the `master` setting,
`{"origin": "https://mason-admin.example.com:9300"}`); register both callback
URLs the card shows with the provider. A master on an internal network needs
a name in a public domain that resolves to its private address, and a
certificate the browsers trust; only the browser visits the provider's sign-in
pages and the callback, and the master calls the provider's token endpoint.
A provider signs someone in when it confirms an email address that a person
on the People page has.

The same certificate is what lets a browser show the master's cloud budget
warnings as pop-ups of the operating system, which managers and administrators
turn on under **Pop-up notifications** in Your account. Give it to the master
with `--web-cert <file> --web-key <file>`. Clicking past the browser's warning
is not enough.

Someone added on the People page without a provider can be sent an
invitation link instead (**Invite**, or **Make an invitation link** when
adding them). Mason sends no email: copy the link to them. It opens on the
host, valid for a week and once, and lets them choose a username and a
password that then sign them in on the host and the master.
An administrator can instead set a person's username and password on the
People page (**Set password**, or the Add form), and tell them; setting it
ends the person's sessions.

## The pages

The master and the host serve the same web app, a React single-page app
(`src/web/`) that reads everything through the JSON API and `/live`. Every
page address on either node answers the app's shell; the server draws no
page itself. The app is dark by default; the account menu's **Appearance**
switches it to Light or to Match system, and the choice is kept in that
browser.

Every signed-in page has the same navigation, showing each person what
their role reaches: **Projects & apps** (`/projects`) and **Artifacts** for
developers and up; **Install apps** and **Devices** for everyone; and, on
the master only, **Nodes**, **Cloud**, **People**, **Groups**, **Settings**
and **Backups** for managers and administrators. On a desktop it is a
sidebar, on a tablet a rail, and on a phone a tab bar with **More**. The
master opens on Projects & apps for developers and up; a tester's home is
Install apps on both nodes, and to a tester `/projects` and everything
under it do not exist (404). A master with no host yet says on Install apps
and Devices that installs come from a host. The top bar's account menu
holds **Your account**, Appearance and **Sign out**; its bell lists the
approvals waiting for the viewer and, for managers, the master's notices.
⌘K (or the search capsule) searches projects, app IDs, runs by number,
commits and branches.

Above each page's title, its breadcrumbs say where it is. The first is
**Mason Master** on the master and **Mason Host** on the host, and opens
that node's home; the last is the page itself. A project's pages go
Projects › the project › Runs and builds (or Masonfile, or Secrets), and a
run's page Projects › the project › Runs and builds › Run N. An app ID's
pages go Projects › the project › the app ID › Runs and builds (or Build
numbers). Install apps goes Install apps › the app › the branch, and
Artifacts › the project › Run N; Devices, Your account and the master's
Nodes, Cloud, People, Groups › a group, Settings and Backups are one level
each, as the navigation lists them.

Each app ID of a project has its own pages on both nodes, for developers
and up: `/projects/<project>/apps/<app ID>` is its **Runs and builds**, the
runs whose workflow publishes that app ID (from a stage or a post stage)
and only the branches that have one, with `?branch=` as on the project; and
`…/build-numbers` is its **Build numbers**: the sequence it takes its
numbers from (its own key, or a shared one, saying which app IDs it is
shared with), else the default scheme (`N`, across branches). On the master
a manager can set where that sequence stands there; the host shows it read
only. An app ID the project does not have answers 404 under the project.
⌘K search opens an app ID's page for developers and up, and a tester's
Install apps page for testers.

While the host cannot reach its master, its pages say so and keep showing
what it holds; what needs the master is disabled with the reason.

### Registering iOS test devices

**Devices** offers a temporary Profile Service download (**Install
Registration Profile**). On the master a registration started there returns
to the master once the device is registered, and needs the master's public
address (its `master` setting): without one, Devices and iOS installs link
to the host. In Safari on an iPhone or iPad, download the profile, then open
Settings → Profile Downloaded → Install. The device sends a signed
UDID/model/OS response to Mason. The registration is saved to the signed-in
person's account. Model names default to `iPhone13 of mark@example` and can
be edited. Desktop visitors can scan a QR code to open the flow on their
phone.

Registration does not install an app signing certificate, root CA, or MDM
payload. The profile is unsigned; Apple's profile-installation warning is
expected. Only UDID, PRODUCT and VERSION are requested. Device callbacks verify
CMS signatures against Apple's roots (`src/devices/apple-roots.pem`, public
certificates from Apple's PKI website) and an expiring one-use account/session
challenge. Apple's built-in device identity certificate dates are ignored as
specified by its Profile Service documentation; the signature, chain and device
issuer are verified. New registrations never implicitly grant tester access.

The host serves registration and sends each device to the master through its
outbox. The master registers the device with Apple through its App Store
Connect key, replaces the development and ad hoc profiles of every iOS app ID
with the full list of enabled iPhones, iPads, iPods, Apple Watches and Vision
Pros (the new profile is made before the old one is deleted; Apple TVs, which
Apple refuses on iOS profiles, are left out), and queues builds of the
automatic branches of each project with an app for the device; no worker and
no Apple credential outside the master is involved. **Prepare for this
device** queues a new build of that package's exact branch and commit.

Mason verifies and records device membership and expiry from each IPA's
embedded Apple-signed ad hoc profile, including the app identifier.
Installation grants are bound to the selected account-owned device and checked
again at manifest/artifact download. Unregistered, incompatible and expired
profiles are never presented as ready. Android and desktop downloads keep their
existing behavior.

Apple's annual device allowance still applies. Removing an account association
does not disable the device at Apple, recover a device slot, or revoke downloaded
apps. Use the Apple developer account to manage that separate device lifecycle.
See `NOTICE` at the repository root for Zealot and DeviceKit attribution.

## Projects

A project is a GitHub repository with a Masonfile, the app IDs it owns, its
secrets and its branch rules. Add one with **Add project** on the master's
dashboard: the master reads the repository with its own GitHub credentials,
reads the Masonfile on the default branch to list the app IDs it publishes,
records the ones the project owns (with their Apple team), saves the branch
rules and creates the GitHub webhook. From the terminal:

```sh
mason projects set phones --file project.json
mason projects get phones
```

Branch rules are globs, first match wins: `automatic` builds every new
commit, `request` builds only when someone asks. Each poll looks at every
automatic branch and decides at most 20 changed ones per project: exact
rules first, then the Masonfile's literal push branches, then the
longest-waiting (see [Triggers](docs/masonfile.md#triggers)). Deleted
branches stop polling; forks never build. `*` matches within one path
segment and `**` across: to let the Masonfile's push triggers choose among
every branch, the rule is `**` → automatic, since `*` misses branches like
`paul/x`.

A project's secrets are named values and files, each limited to build
configs, on the project's **Secrets** tab: administrators and managers add,
edit, replace and delete them there and see the audit, and developers see
their names and configs. Each change is to one variant, made on the tab or
through `/api/v2/projects/<slug>/secrets` (a file up to 5 MiB), and is pushed
in an encrypted backup before it is saved, so changing secrets needs backups
configured. Every other change is backed up within 30 minutes by default
(the `backup` setting's `debounceSeconds`): a settings change schedules it,
and the master checks every half hour for anything else that changed (runs,
builds). A backup is many small encrypted files: it pushes only those whose
contents changed, and nothing when none did. A restore does not bring back
sign-in sessions, the kept copies of runs' Masonfiles (the master's own pages
read them from the repository again; a host shows none for runs from before
the restore) or what most workers last reported (they report again when they
connect). Every view and change is audited. A host forwards an API
request of at most 512 KB, a file of about 380 KiB once in base64, so send a
larger file to the master directly.

## Pipelines

A pipeline Masonfile declares workflows of stages, each with the node it
runs on, the tools it needs, the secrets it may read and the app IDs it
publishes. `setup` runs on a worker with no secrets; the master checks the
graph it returns and schedules the stages. Requests come from the dashboard,
`POST /api/v2/runs`, pushes and schedules:

```sh
mason api POST /api/v2/runs --file run.json   # {"project": "phones", "branch": "main", "params": {"seat": "1"}}
mason runs list --project phones
```

Each run's page draws its stages as a graph, follows the selected stage's
steps and log live, and offers approve, cancel, restart-from-a-stage and
request-run. Apple signing, TestFlight and notarization use the master's App
Store Connect key; a stage receives only the signing material it needs for its
own duration.

## Pulling builds

Scripts download published builds with an API key, from the host or the
master, with `mason` signed in to it (`mason login`) or with curl:

```sh
mason builds list --project phones --target host
mason builds download 41 --target host
curl -sS -H "Authorization: Bearer $KEY" "$HOST/api/v2/builds?project=phones&latest=1"
curl -sS -L -OJ -H "Authorization: Bearer $KEY" "$HOST/api/v2/builds/41/download"
```

The host answers from its own copy of the builds and its storage, so it
keeps serving while the master is offline, up to the cluster's offline grace
window; the master relays the same requests to the host. A download is the
file with its SHA-256 in `ETag` and `Repr-Digest`, or a five-minute signed
link when the build is stored in a Space. Developers and up see every app's
builds, testers their groups' apps, and a scoped key only its projects. See
[Builds](docs/api.md#14-builds) in docs/api.md.

## Migrating from the standalone server and builder

The master imports the existing distribution and builder databases before
its first setup and the host imports the distribution's build files:

```sh
masond import --distribution distribution.sqlite --builder builder.sqlite
masond host import --distribution distribution.sqlite --storage /srv/mason/storage
```

Where a build-number sequence should continue from numbers issued elsewhere,
set its last number on the project's page (or `POST /api/v2/build-numbers/seed`).

Existing sessions, devices, keys and builds carry over; upload keys do not,
since the cluster has no Zealot upload API (`masond import` reports how many it
skipped). Builds are published only by pipeline stages, through `ctx.publish`.
Script-format Masonfiles keep running but cannot publish; a project moves to
a pipeline Masonfile when it is ready.

The standalone distribution server (`mason serve --config`), its upload
and admin keys (`mason keys create|list|revoke --config`, `mason keys
import`) and the standalone builder (`mason builder …`) are retired: the
cluster replaces them. The maintenance commands that read the old
distribution database stay: `masond migrate|prune|status|accounts --config
<file>`, `admin-grant`, `admin-revoke`, `rewrite-teamstation-subjects` and
`devices-inspect --config <file>` (which backfills device metadata from
retained IPAs).

Clients of standalone maestro-d (scripts, agents, JavaScript callers and
end-to-end runners) move to Mason 2.0 as
[docs/migrating-to-mason.md](docs/migrating-to-mason.md) says: the
`mason` spelling of each command, signing in to a target, the renamed
variables and files, the JavaScript client and what Mason 2.0 removed.

## Licence

Mason is licensed under the Apache License, Version 2.0: see `LICENSE`. The
third-party works it includes, and their licences, are listed in `NOTICE`.

## The engine

`engine/` holds Mason's device engine: maestro-d (maestro-runner plus its
daemon and hub), imported with `git subtree` and its history kept. It is
its own Go module, `github.com/devicelab-dev/maestro-runner`, which the
root `go.work` uses, so `go` commands work from the root or from `engine/`.
Later 3.4.x fixes come in from maestro-d with a subtree pull:

```sh
git subtree pull --prefix=engine https://github.com/EdgeApp/maestro-d.git maestro-d-v<VERSION>
git rev-parse 'HEAD^2' > engine/.maestro-d-import
git commit -m 'Record the maestro-d import' engine/.maestro-d-import
```

After the pull, write the pulled maestro-d commit, the merge's second parent,
to `engine/.maestro-d-import`, in the merge commit itself or in the commit
right after it. When the pull stops on conflicts, write
`git rev-parse MERGE_HEAD` there before committing the resolution, so the
record lands in the merge commit. `make engine-cover` measures the lines changed since the merge
whose second parent is the recorded commit, and fails, naming the file, when
the file is missing or no merge matches.

The tree under `engine/` is already maestro-d 4.0, whose daemon is split
into `pkg/hubd` and `pkg/cli/hubcmd` with two binaries, so such a pull
merges a 3.4.x fix into the 4.0 layout: it conflicts across `pkg/daemon`
and `pkg/cli`, and each conflict is resolved toward the 4.0 layout, with the
fix moved to where 4.0 keeps that code.

maestro-d's own workflows (`engine/.github/`) and `engine/.goreleaser.yml`
are deleted here, since GitHub runs only the root's workflows and the root
`.goreleaser.yml` replaces it. When a pull edits one of them, keep the
deletion.

The root `Makefile` drives the engine:

| Target                    | What it does                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make engine-build`       | `maestro-d`, `maestro-d-hub`, `mason-engine` and `mason`, and `mason-usb-reenumerate` on a Mac, in `dist/engine/bin`, the drivers in `dist/engine/drivers`; nothing in `~/.maestro-d` |
| `make engine-gen-check`   | checks the generated command tables are current                                                                                                                                       |
| `make engine-vet`         | `go vet`                                                                                                                                                                              |
| `make engine-lint-groups` | The same linter over groups of packages, to fill its cache; run it before `engine-lint` on a machine that never linted                                                                |
| `make engine-lint`        | golangci-lint v1.64.8 (`LINT_GOOS=linux` lints the Linux build)                                                                                                                       |
| `make engine-test`        | the Go suite, with the race detector; the browser driver's tests run in two halves, `make engine-test-cdp-half HALF=0` and `HALF=1`, after `make engine-test-but-cdp`                 |
| `make engine-cover`       | coverage of the lines changed since the import recorded in `engine/.maestro-d-import`; fails below 90%                                                                                |
| `make engine-import-test` | tests the import lookup behind `engine-cover` on fixture histories                                                                                                                    |
| `make engine-make-test`   | checks (dry runs) that `make` and `make build` in `engine/` write nothing outside the checkout                                                                                        |
| `make engine-snapshot`    | goreleaser's snapshot build for Linux, macOS and Windows into `dist/goreleaser`; nothing is published                                                                                 |
| `make engine-check`       | gen-check, vet, lint, test, import-test and make-test                                                                                                                                 |

The binaries report the engine's version, `Version` in
`engine/pkg/version`.

Mason's CI runs the engine's checks on every push: the `engine` job runs
gen-check, the build, vet, lint, the Go suite but for the browser driver and
the JavaScript library's tests on Linux, `engine-cdp` the browser driver's
tests in two halves side by side, `engine-windows` the Windows file-lock tests, and
`engine-release-build` the snapshot build.
