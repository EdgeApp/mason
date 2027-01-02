# Hubs: a device mesh

A **hub** is a long-running maestro-d daemon that shares the devices on its
machine with clients on the network. Hubs on several machines link into one
**mesh**: a client connects to any hub, lists every device on every hub,
leases one, and drives it with the one-shot CLI, `run flow.yaml`, the
JavaScript library or REST. The hub the client talks to (the **entry hub**)
forwards each request to the hub that owns the device.

```
 client (CLI / JS / REST / run flow.yaml)
   │  HTTP(S), one request per Maestro command
   ▼
 hub "hub-b"  ──── WebSocket peer link (peer token) ────  hub "hub-a"
   │  owns pixel@hub-b                                       │  owns 99FA…@hub-a
   │  routes x@hub-a requests to hub-a ─────────────────────►│  runs the command on its own device
```

Every hub owns the devices attached to its machine — it alone drives them and
decides their leases — and is a gateway for everyone else's. There is no
central server and no replicated state: a network partition can make a
device unreachable, never leased twice.

Where things run: selector lookup, waits, retries, `runScript`/`evalScript`
and whole YAML flows run on the hub that owns the device; the client's own
JavaScript runs on the client and sends one command per round trip. Over a
100–300 ms link each command costs one client-to-entry round trip plus the
entry-to-owner hop; a bundled `run` costs a few round trips in all.

## Setup

```sh
# every machine: the same two secrets, in files only you can read
umask 077; printf '%s\n' "$CLIENT_TOKEN" > ~/.maestro-d/hub-token; printf '%s\n' "$PEER_TOKEN" > ~/.maestro-d/peer-token

# machine A: configure the device by its stable ID
maestro-d-hub devices add "$UDID" --description "Lab iPhone"
maestro-d-hub start --name hub-a --token-file ~/.maestro-d/hub-token --peer-token-file ~/.maestro-d/peer-token
# machine B, on the same LAN: finds hub-a with mDNS at launch
maestro-d-hub start --name hub-b --token-file ~/.maestro-d/hub-token --peer-token-file ~/.maestro-d/peer-token
# a machine on another network joins through --peer
maestro-d-hub start --name hub-c --no-mdns --peer hub-a.example.com:7433 \
  --token-file ~/.maestro-d/hub-token --peer-token-file ~/.maestro-d/peer-token

# on a hub host
maestro-d-hub status

# any client
export MAESTRO_D_TOKEN=$(cat ~/.maestro-d/hub-token)
maestro-d device list --target-hub=hub-b.local            # every hub's devices: <id>@<hub>
maestro-d lease --device "$UDID@hub-a" --target-hub=hub-b.local          # leasing is always explicit
maestro-d tapOn General --target-hub=hub-b.local --device "$UDID@hub-a"   # attaches and runs on hub-a
```

Every hub of a mesh uses the **same client token** (the owner checks the
token of every request it is forwarded) and the **same peer token**.

A machine runs one hub. Use `maestro-d-hub start`, `stop` and `status`
on the device host. The `maestro-d hub` command forwards to this binary
through 4.x. The client’s ordinary local daemon uses its own socket and
can run alongside the hub.

## `hub start`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--name NAME` | the short host name, lowercased | The hub's name: `[a-z0-9-]{1,32}`, unique in the mesh |
| `--listen ADDR` | `:7433` | The client and peer listener; binds every interface |
| `--advertise HOST:PORT` | the address each peer reaches this hub at | The address peers are told to dial (join propagation) |
| `--peer HOST[:PORT]` | none (repeatable) | Static peers; `https://` dials WSS |
| `--no-mdns` | off | Skip LAN discovery |
| `--token T` / `--token-file F` | required | The client bearer token. A hub always listens on TCP and every TCP caller is remote |
| `--peer-token P` / `--peer-token-file F` | required | The mesh's shared secret, sent on every peer link |
| `--tls-cert F --tls-key F` | none | Serve HTTPS and WSS |
| `--peer-ca F` | system roots | Trust root for peers' TLS |
| The computer (`mac`) | private | A local client can lease the computer through the hub socket. Adding its config entry sets its local description. |
| `--reservation-lead DURATION` | 24h | How far ahead a reservation (`POST /v1/reservations`) may start (`24h`, `90m`, or seconds); `hub status` reports it as `reservationLeadSec` |
| `--lease-max [DEVICE=]DURATION` | 8h | The longest lease window (`8h`, `90m`, or seconds): the whole hub's, or one device's by id or name (repeatable). A longer `ttlSec` is `USAGE` naming it. A cloud device's lease is at most 150 minutes, its provider's session |
| `--devicefarm` | off | Launch AWS Device Farm devices for the mesh's cloud leases ([Cloud devices](cloud.md#hub-mode-cloud-devices-for-every-client)), with this hub's AWS credentials: the standard chain, or the two flags below. At start the hub checks them with one account call and refuses to start when it fails |
| `--devicefarm-credentials-file F` | none | An AWS shared credentials file: a regular file, mode 0600 or stricter |
| `--devicefarm-profile P` | none | An AWS profile |
| `--devicefarm-project NAME\|ARN` | `maestro-d` | The Device Farm project the sessions and uploads go in |
| `--cloud-max-devices N` | 2 | How many cloud devices the hub holds at once, 0–20 (Device Farm allows 2 metered sessions per account by default). A cloud lease beyond it is `BUSY` |
| `--allow-remote-shell` | off | Let remote callers run `runShell` |
| `--pass-env NAME` | none (repeatable) | A variable of the hub's environment that sessions may import |
| `--config FILE` | `<home>/config.json` | The hub shares devices listed in `hubDevices`, including Apple TVs, and reloads changes while running. See [Device config](config.md). |
| `--foreground` | off | Run in the foreground, for launchd or another supervisor |

Token files must be mode 0600. A detached hub gets its tokens through its
environment, never its command line, and `daemon.json` records the start
arguments with tokens redacted.

`hub start` returns once the hub is ready: after its first dial to every
`--peer` has had its answer, or after 10 s. If every `--peer` refused it and
mDNS found no other hub, it exits with the refusal's code (below).

### Leases across a restart

`maestro-d-hub stop` preserves active local-device leases and future
reservations. The hub interrupts running commands, detaches drivers and
closes its peer links. A device booted for a live lease stays running.
Use `maestro-d-hub stop --end-leases` to end active leases and shut down
devices they booted. Future reservations survive either form.

A holder who reconnects during the original window keeps the same ID and
expiry. The hub marks the grant `awaitingAttach` until the next successful
attach. A leased JavaScript device and a targeted one-shot CLI command can
repeat the attach with their saved options and then retry the command once.
The CLI prints `re-attached <device> (the hub restarted)` on stderr. It
re-uploads a local app file if needed, so keep that file accessible at its
original path. A restored Android emulator follows the verified AVD even
when Android assigns a different serial.

The hub saves active leases and future reservations in
`<home>/hub/leases.json` (mode 0600). It acknowledges a change after the
new file is on disk. The first start with an old `scheduled-leases.json`
imports its reservations and renames it to `scheduled-leases.json.migrated`.
A file that cannot be parsed, or that names an unsupported version, is moved
to the first free name among `leases.json.bad`, `leases.json.bad.1`,
`leases.json.bad.2`, …, so an earlier copy is never overwritten, and the hub
starts with no leases. A file the hub cannot read (permissions, I/O) is left
in place, and `maestro-d-hub start` fails with its path and the cause.

After a crash the hub reads each window under its original lease ID. An
expired window is dropped. A reservation that started while the hub was
down becomes active and keeps its original expiry. Future reservations
keep their place even when the device is temporarily absent. Cloud sessions
belong to the running hub process and are excluded from this file.

Both `lease` and `reserve` accept `--description TEXT`. The description
appears alongside the holder in the device listing and follows the grant
when a reservation starts. The hub removes control characters and surrounding
space, then keeps up to 200 Unicode characters.

`hub status [--target-hub…] [--json]` (REST `GET /v1/hub`) prints the hub's
name, version and listener, and for each peer its address, link state
(`linked`, `down`, `stopped`, `connecting`, `refused`), direction, RTT and
how many devices it shares, and the cloud providers each hub launches
devices on (`cloud`).

### Device preparation (Mason's engine)

Mason's engine (`mason-engine serve`) prepares every physical phone it
shares before anyone can lease it, and reads the phone's Wi-Fi address,
which Mason's traffic shaping uses. A USB or network iPhone and an adb
Android phone that `config.json` lists are prepared; a phone plugged in but
not shared is never touched. Simulators, emulators, cloud devices, Apple
TVs, the computer device and mock devices are never prepared.
`maestro-d-hub` prepares nothing: its listings and leases are as before.

A phone is prepared when it appears (first connection, reconnection, hub
start) or becomes shared:

1. iOS: a maintenance session, the attach a lease's session uses (it
   installs the node's WebDriverAgent when absent, launches it and waits
   for `GET /status`, with no screen capture), owned by the hub and signed
   with the team `config.json`'s `engine.wda` names. A WebDriverAgent that
   does not answer makes the iPhone `failed`; the reason is the error's one
   useful line (xcodebuild's `error:` line, at most 200 characters), and
   the whole error goes to the engine's log. Without `engine.wda` (the
   master has no Apple team for test devices) the step is skipped: the
   iPhone is `ready` with no address and the reason `Choose an Apple team
   in Settings → Apple to read this iPhone's address`, and leases as
   before, the caller's `--team-id` signing at attach.
2. The address: on iOS, `ios.ip` from that `/status`, before the session
   ends; on Android, one `adb shell` (5 s at most) reading the interfaces
   `wlan0` to `wlan3`, since a phone's connection is not always on `wlan0`.
   The address is the one `cmd wifi status` gives the phone's primary link
   (Android 13 and later), else that of the first of the four with a default
   route. A phone's own hotspot has neither, and its address is never taken.
   Only when neither can be read is it `wlan0`'s. So a phone on Android 12
   or earlier needs a network that gives it a default route: on one without
   a gateway it has no address, with the reason `no Wi-Fi IPv4 address; join
   the test network`. The MAC is the same
   interface's, from sysfs, or from `cmd wifi status` where the shell may not
   read sysfs; `mac` is left out when neither shows that interface's. (On
   Android 12 or earlier without readable sysfs, a second link may be listed
   with the primary's MAC while the primary has no IPv4 address.) A phone
   whose address cannot be read (Wi-Fi off, an adb error, no `ios.ip`) is still `ready`, without an
   address and with the reason.

Each listing entry of a prepared phone carries `prep` and `address`:

```json
"prep": {"state": "ready", "reason": "no Wi-Fi IPv4 address; join the test network", "retryAt": "2026-12-06T10:05:00Z"},
"address": {"ipv4": "10.10.5.23", "mac": "02:00:00:aa:bb:cc", "source": "adb", "readAt": "2026-12-06T10:00:00Z"}
```

| `prep.state` | Leasable | |
| --- | --- | --- |
| `preparing` | No: 409 `device <id> is preparing (<step>; no lease holds it)` | `step` is `webdriveragent` or `address`, or `restart` while the phone restarts (409 `device <id> is restarting`) |
| `failed` | No: 409 `device <id> is not ready (no lease holds it): <reason>` | A phone that a restart did not bring back (`step` `restart`, `connection` or `unlock`, [below](#restarting-a-phone-by-hand)), retried every 5 minutes, or an iPhone whose WebDriverAgent did not work with the configured team (`step` `webdriveragent`); retried every 5 minutes, when it reconnects, and when masond's WebDriverAgent build for the node is done; a USB iPhone failing on its destination is re-enumerated (USB recovery, below) |
| `ready` | Yes | Without an `address`, the reason says why; the address is read again every 5 minutes |

An entry's `ready` is true only while `prep.state` is `ready`, in every
listing and answer: a connected phone that is preparing or failed is
`"ready": false` with its `state` (`connected`, `device`) as discovery found
it. A phone whose address is being read, or whose screen is being woken, is
`ready` and not `available`. A reservation for later takes a phone that is
preparing, or has failed, now.

An iPhone or iPad that discovery itself lists not ready, such as one that is
not paired with the Mac, is not leased by its id either: the lease is
`DEVICE_ERROR` `device <id> is not ready: <state>`, with `details.state`, or
`DEVICE_IN_USE` with the holder while a lease or reservation holds it. A
person has to see to it, so waiting does not help. Selectors pass it over.

`prep.since` (RFC 3339) is when the phone entered its state: for
`preparing` and `failed`, when it stopped being ready, which a retry that
fails again keeps; for `ready`, when it became ready. A state restored from
`prepared.json` at the engine's start has none.

Every `DEVICE_IN_USE` says what holds the device in `details.heldBy`, and
when it began in `details.since` where the engine knows:

| `heldBy` | Held by | `since` |
| --- | --- | --- |
| `lease` | A lease (`details.holder`, `startsAt`, `expiresAt`), or another lease's or session's attachment; a config removal's started grant | — |
| `reservation` | A reservation whose window the request overlaps; a config removal's grants when none has started | — |
| `release` | A lease that ended or expired and is still being released | — |
| `boot` | A boot for another lease | — |
| `daemon` | Another daemon's attachment (`details.owner`, `ownerPid`) | — |
| `preparation` | Preparation: `preparing` or `failed` (`details.prep`) | `prep.since` |
| `probe-hold` | A read of the phone's address | When the read took the phone |
| `usb-recovery` | A USB recovery (below) | When the recovery took the phone |
| `coredevice-reset` | The machine's CoreDevice reset (below; `details.coreDeviceReset`) | When the reset started, or the drain's `drainAt` |
| `restart` | A restart of the phone ([below](#restarting-a-phone-by-hand)), also for the holder of its lease | When the restart began |

Only `lease` and `reservation` are a holder's: the other refusals say "no
lease holds it" in their message, so a client tells a phone that is not
ready from one someone holds without reading the lease list. A Retry of a
phone in use answers as a lease of it would, and a Retry or an address
read while a preparation runs answers `is preparing` (`preparation`). A
selector's refusal, which is about several devices, carries
`details.candidates` instead.

A phone whose shaping calls need its address (`needsAddress`, a UDM
conditioner's) lists `trafficShaping` only while it is `ready` with an
address; otherwise `trafficShapingReason` gives the state or the reason
([network](network.md#where-the-call-is-made)).

A selector lease passes over a phone that is not `ready`. A reservation
whose start comes while its phone is `preparing` waits for it: while the
preparation waits behind another phone's for its platform's lane, then up
to 2 minutes from when it has the lane (or from the start, when that is
later), then ends unstarted; one whose phone is `failed` ends at once, unless
a retry of it still runs (Late answers, below), which it waits for the same
way, and
one on a machine that drains for a CoreDevice reset or runs one waits for
it (CoreDevice reset, below).

**Re-reads and probe holds.** Every 60 s the hub reads the address again of
each idle `ready` phone whose address is 30 minutes old, or that has none
and whose retry time has come, or that an attach found locked, say, since
its last read. The read runs under a probe hold: the phone is unavailable,
and a lease request that arrives meanwhile waits for the read (75 s at
most; a hold still on then, such as a read still queued behind another
phone's preparation, is refused 409 "try again") and is then granted, or
refused if the read found WebDriverAgent broken. A read gets 60 s from when
it starts, one phone per platform at a time; one that does not finish in it
counts as finding no address, so a slow session never fails a working
iPhone; one whose last answer was a failure, forgotten or not, is `failed`.
Its session goes on alone, and its answer counts when it comes (Late
answers, below). A read that
finds no address clears the old one, which could name another device by
now. A phone with a lease, an attach, an owner or a step in flight is never
read. When a released or expired lease ends on a phone whose address is
due, the teardown takes the hold and reads it after the detach, so the
phone is read before anyone can lease it again; the release's answer does
not wait. So it is, however the lease ended (a lease request whose own
attach failed too), for a phone whose last answer was a failure (below)
while it stayed `ready`; one that is `failed` and whose retry time has come
is `preparing` from the lease's end, so a reservation that starts then
waits for the result, unless a due CoreDevice reset that only this lease
kept waiting runs first and prepares it. An address that is only due is left to the idle
ticker at every other end, and everything is when the device was removed or
the hub stops, which cancels a read in flight.

**The last answer, also across a restart.** The hub keeps what each phone
last answered, a preparation, read, wake or attach that worked or that
failed for the phone's own state (its reason, whether it was its
destination, the address with its MAC and read time, and an Android phone's
addresses that the browser guard refuses), and writes it to
`prepared.json`, beside the hub's `leases.json`. It outlives the phone's
record, which goes when the phone is listed not ready for a moment or the
hub restarts. A phone in use as it is listed again, one whose lease the hub
restores at start (after a graceful stop or a crash) say, is not read; it
starts from its last answer. It keeps its last addresses, with the read time,
so traffic shaping goes on working in the lease and its end reads the
address again when it is due; a phone with no saved address is read once it
is idle. It is `failed` when its last answer was a failure, and is prepared
again once it is idle, else `ready`. Two rules hold in every such case. An
attach that works makes the phone `ready`, whatever had failed, and ends
its want of the CoreDevice reset. And a phone whose last answer was a
failure is not leased after a lease ends, or once it is listed again,
before a preparation, a read under a hold or an attach of it has worked.
A failure on its destination that is forgotten, since the phone was listed
not ready for more than 30 s, say, leaves it `failed` but wants no reset
again; one forgotten because the phone was no longer shared leaves it
`ready` and read once it is idle. The one answer that leaves an idle phone leasable is a failed wake: the
phone is read under a hold at the next idle tick, within a minute, and that
read decides.

**Late answers.** A maintenance session that passes its limit (60 s for a
read, 30 s for a wake, 3 minutes for a preparation) is not stopped: it ends
alone, and xcodebuild often says only then that it cannot find the phone
(about 62 s after the start). What the session then says counts. A driver
that did not start makes the phone `failed` after a read or a preparation:
on its destination, with the USB recovery and the wedge's count that
follow, or for another reason, prepared again at the next idle tick; after
a wake it counts as a failed wake. A session that worked makes the phone
`ready`. Whatever else a preparation that was cut fails with, such as a
WebDriverAgent build, becomes the reason of its `failed` phone. Any other
session that was cancelled, or that failed for anything but the
driver's start, says nothing, and a slow machine alone so takes no phone
out. One that has still not ended 5 minutes after its limit counts as a
driver that does not start, after a wake too; the time it spends building
WebDriverAgent, or waiting for another phone's build, is not counted. Until it ends, the idle ticker starts no other
session on that phone. The retry of an iPhone whose driver did not start,
for anything but its destination, has a read's 60 s too, so phones whose
start attempts go on for minutes do not hold up the others; its session
goes on to the 3 minutes alone, and a start that works by then makes the
phone `ready`. An answer is dropped when the phone's record has gone, or
while its USB recovery or the CoreDevice reset runs. The reset waits for the
answer of a session that still starts a driver, up to those 5 minutes.
A reservation whose start comes on a phone whose retry is due, for anything
but its destination, or still runs, waits up to 2 minutes for it.

**Reading an Android address now.** `POST /v1/devices/{id}/address` reads
an Android phone's Wi-Fi address and MAC again at once (the same `adb
shell`, no session), also during a lease, records it as any read does (a
read that finds none clears the old address) and answers the device.
masond's conditioner relay calls it at each `setTrafficShape`. Only the
admin socket may (403 on the front socket); an iPhone is 400 `device <id>'s
address is read again only on Android; an iPhone's is read while it is
idle`, since its read needs a WebDriverAgent session; a read already
running on the phone is 409: on a leased phone `device <id> is leased by
…` (`heldBy` `lease`, with `details.holder`), as any refusal of a leased
device; during a preparation `device <id> is preparing …`
(`preparation`); otherwise `device <id> is having its address read by
another request; try again` (`probe-hold`). A hub that prepares nothing
answers 404.

`MASON_ENGINE_ADDRESS_STALE_SEC` and `MASON_ENGINE_PREPARE_RETRY_SEC`
(whole seconds, at least 30) shorten the 30 minutes and the 5 minutes for
tests; masond passes them to its engine. They are unset in production.

**Preparing again.** `POST /v1/devices/{id}/prepare` runs preparation again
at once for an idle phone in any state, and answers the device. A phone
with a lease, attach, owner or preparation in flight is 409 `device <id>
is in use`, and one whose earlier session passed its limit and still runs
(**Late answers**) `device <id> is still starting WebDriverAgent (no lease holds
it); try again in a minute`; a device the hub does not prepare is 400 `device <id> is not
prepared`; during a USB recovery it is 409 `device <id> is re-enumerating
on USB`. On the admin socket it needs nothing more; on the front socket
the caller's principal needs `testDevices.manage` (403 otherwise). Like
every `{id}` route, `<id>@<node>` goes to the device's node. A hub that
prepares nothing (`maestro-d-hub`) answers the route 404 `no route for
POST …`. masond calls it for each shared iPhone that is `failed` or has no
address once a WebDriverAgent build for its node is done.

**Faking a destination failure (tests).** `POST
/v1/devices/{id}/prepare/fault` with `{"count": n}` (1 to 10) makes the
shared iPhone's next `n` preparations fail without starting WebDriverAgent,
with xcodebuild's `Unable to find a destination matching the provided
destination specifier (injected test fault)`, so the engine's handling of
that failure can be proven on a phone whose WebDriverAgent works. It
answers `{"ok": true, "device": "<id>", "faults": n}`; arming again
replaces the count, and `DELETE` on the same path clears what is left
(`"faults": 0`). Only a preparation spends a fault (when the phone appears,
Retry, the 5-minute retry), never a wake or an address read under a probe
hold; each spent fault logs `prepare <id>: injected destination fault (<n>
left)`. The count is kept in memory only, so an engine restart clears it.
Only the admin socket may (403 on the front socket and on a request a peer
forwards); a device that is not a shared physical iPhone is 400, an
unknown one 404, and a hub that prepares nothing answers 404.

With `{"count": n, "attach": true}` the same route arms the next `n`
attaches of a shared Apple device (an iPhone, iPad or Apple TV) instead:
each answers `DEVICE_ERROR` `attach <id>: WDA failed to start: xcodebuild:
error: Timed out waiting for all destinations matching the provided
destination specifier to become available (injected test fault)` with no
driver started, logs `prepare <id>: injected attach destination fault (<n>
left)`, and is handled as a real attach failure (CoreDevice reset, below).
A lease's attach and `POST /v1/devices/{id}/attach` both spend one. The
answer carries both counts, `{"ok": true, "device": "<id>", "faults": n,
"attachFaults": m}`, and `DELETE` clears both; for an attach, or a
`DELETE`, a device that is not a shared Apple device is 400.

**USB recovery.** A shared USB iPhone that a complete listing (`GET
/v1/devices` with no platform, the 60-second tick's own) still lists, idle
and `failed` because xcodebuild cannot use its destination (the whole
error contains `Unable to find a destination matching`, `Unable to find a
device matching` or `Timed out waiting for all destinations`, and no
ineligible destination's reason names a state re-enumerating cannot fix;
any other failure keeps the 5-minute retry), is re-enumerated on USB once that
failure is 10 seconds old: one such failure is enough. xcodebuild gives one error line for a phone
that is unpaired or not trusted, has Developer Mode off, is busy preparing
for development (after an iOS update, say), is locked, or runs an OS this
Xcode does not support; its real reason is in the log's `Ineligible
destinations` list, which the WebDriverAgent runner carries into the
error as `Ineligible destination: <reason>` lines. A reason that names
one of those states in Xcode's words (`is unpaired`, `not paired`, `does
not trust this Mac`, `is not trusted`, `Developer Mode disabled`, `enable
Developer Mode`, an operation such as `Preparing <name> for development`
or `Copying shared cache symbols` that the phone is busy with, `is
locked`, `must be unlocked`, `passcode protected`, `not supported by this
version of Xcode`, `deployment target`) keeps the 5-minute retry:
re-enumerating would not fix it, and would start a preparation for
development over. A phone CoreDevice has lost while usbmux lists it, the
state re-enumerating fixes, has reasons whose hints mention unlocking and
Developer Mode (`Browsing on the local area network for <name>. Ensure
the device is unlocked …`) or that say it is busy `Connecting to` or
`Waiting to reconnect to` it; those qualify. The engine runs `mason-usb-reenumerate`, the
program beside it, on the phone's USB serial (the UDID without hyphens): it
opens the one device, seizing it when a plain open fails, and calls
`USBDeviceReEnumerate`, so the phone leaves USB and attaches again. Its
exits: 0 re-enumerated after a plain open, 3 after a seize, 2 usage, 4 no
USB device with that serial, 5 the plugin or interface could not be
created, 6 both opens failed, 7 the re-enumeration failed. The engine then
waits, at most 15 s, for usbmux to list the phone over USB again (a new
DeviceID, or listed again after a listing that answered without it; a
listing that fails or does not answer is no drop), 1.5 s more, and
prepares it again at once. Throughout, the phone is under a recovery hold:
its listing shows it `preparing` (`webdriveragent`) with no address
whatever its record holds, the tick does not retry it, Retry and a lease
get 409 `device <id> is re-enumerating on USB (no lease holds it)`, a reservation by id is
taken (one that starts at once gets that 409), each answered so even
while usbmux does not list the phone, never `DEVICE_NOT_FOUND`, a
reservation whose start comes waits for the hold and then for the
restart's preparation (whether the listings still list the phone or not;
for a phone still unlisted as the hold ends, up to 30 s more for the
listing that lists it again and prepares it, and then the reservation
starts), and a reappearance is left to the recovery. One
phone is recovered at a time per worker, at least 30 s apart. A recovery first
waits, at most 1 minute, for the screen captures of iPhones that are starting
or being learned, and others wait until the phone is back ([the USB
gate](streaming.md#learning-a-phones-capture-device)). Attempt 2 may
run 5 minutes after attempt 1, attempt 3 15 minutes after attempt 2, and
each later one 30 minutes after the one before, each only after
preparation failed on the destination again (the 5-minute retry is
deferred past attempts 2 and 3 meanwhile, never past a later one). Once
the third has not made the phone ready its machine wants a CoreDevice
reset (below). The episode ends when the phone is ready, and attempts start
afresh only once it has been gone from the listings for more than 30 s. A phone still unlisted
when its recovery ends left during it, and is slow to come back: its
episode ends only after 10 minutes gone, so one that comes back later and
fails again goes on with its attempt count instead of starting at attempt
1. A phone that is
leased, attached, busy, owned by another daemon, preparing or being read is
left alone (one in use is looked at again 30 s later), and so is one usbmux
lists on the network only (5 minutes later; no re-enumeration reaches it,
so its destination failure wants a CoreDevice reset at once, below, until
an attempt finds it on USB again and counts) or whose screen capture is kept
running between leases, which re-enumerating would end and whose loss can
drop the Mac's other iPhones off usbmux. Only a phone below iOS 27 keeps
its capture that way: one on iOS 27 or later captures through its
CoreDevice display stream, never QuickTime, and keeps nothing once its
stream stops ([streaming](streaming.md#iphones-and-ipads)). Only the macOS ARM64 release
carries `mason-usb-reenumerate`; elsewhere the engine checks for it before
an attempt, logs once that recovery is not available on the host, counts no
attempt and prepares nothing, and the phone keeps the 5-minute retry.

The engine's log follows a recovery with `prepare <id>:` lines:
`re-enumerating USB after <reason> (attempt <n>)`, `USB re-enumerated
(plain open)` or `(seized)` (or `USB re-enumeration failed: <exit
meaning>`), `usbmux did not list it again within 15s` when it does not come
back, and `preparing again after USB re-enumeration`; a phone in use as the hold ends logs `in use after USB
re-enumeration; it is prepared again once it is idle` for a record a
reappearance made, or `…; its failed preparation is retried at <time>` for
its failed record; a phone passed over logs `USB recovery waits: the phone
is in use`, `USB recovery skipped: a screen capture is kept running for it`
or `USB recovery skipped: usbmux does not list it over USB` once per
episode, and `USB recovery is not available on this host (<why>)` once.

**CoreDevice reset.** When an iPhone's third USB recovery attempt has not
made it ready (a preparation after that attempt's hold failed on its
destination), its engine wants to restart CoreDeviceService, the per-user service behind
`devicectl` and Xcode's device connections that a wedged phone can leave
answering `Failed to allocate RSD device`. A failure on a state a restart
cannot fix (the phone locked or not trusted, Developer Mode off: the
states that keep the 5-minute retry) wants none, and ends a want the
phone had. The want lasts until every
iPhone that wants it is `ready` (by the 5-minute retry, a Retry, a later
USB attempt or a reset), is no longer shared (nothing would prepare it
after a reset), is listed not ready for more than 30 s (10 minutes when
that began during its recovery; a phone left untrusted, or rebooted and
not yet unlocked, needs a person, and only a later preparation that fails
on its destination wants the reset again), or its USB recovery episode
ends (gone from the listings for more than 30 s, or 10 minutes when it
left during its recovery); a phone listed not ready for a moment, or not
listed again as a USB attempt ends, keeps wanting it, with the want's
start, gap and drain time; a
host that cannot re-enumerate never wants one. The
60-second tick runs it, before its own retries, once it is due (when it
became wanted, or 30 minutes after the last reset began; the gap doubles
for each further reset, to 1 hour, 2 hours, then every 4 hours, until
every device a reset ran for has worked since, which a want that merely
ended does not show, or nothing has wanted one for a day after the last; it
is 30 minutes again then) and
every Apple device of the machine (each iPhone, iPad and Apple TV listed as
a device, shared or not, and one the latest listing missed that a lease,
boot or teardown holds and the last listing that showed it listed as one;
Android phones, browsers, simulators and emulators do not count) is idle: not leased, attached, busy, booting,
being torn down or owned by another daemon, with no preparation, read,
wake or USB recovery running on it, and no reservation of it starting
within 2 minutes. A screen capture kept between leases does not count:
nobody holds it, and the restart only makes the next stream dial again.
While the reset is due and about to run (the machine drains, or nothing
but the hub's own work keeps it busy), the tick does not retry an iPhone
that wants it every 5 minutes (the reset prepares it again), nor any other
failed iPhone once only the hub's own work is in the way, so the retries
of several such phones, one after another on the iOS lane, never keep it
off: the machine is idle again within one preparation. Nor does it read or
wake a `ready` member of a wedge (below), unless a lease, or anything else a
drain can end, still keeps the reset off: a wake that works then ends the
wedge and its drain. Before the reset is
due, and while a lease or anything else a drain can end keeps it off with
no drain, the 5-minute retry goes on: the phone may heal by it first.
The engine then runs `pkill -U <uid> -x CoreDeviceService` for its own
user's service, never another logged-in user's (launchd starts it again
on demand; pkill finding none is fine), waits up to 90 s for `xcrun devicectl list devices`
to answer, and prepares every idle iPhone of the machine again, the
healthy ones too, whether or not the restart worked: one after another,
those with a reservation first (the earliest start first), then the
others. An iPhone that
appears during the reset is left to it (`listed during the CoreDevice
reset; the reset prepares it`) and listed `preparing` (`webdriveragent`)
meanwhile, and one in use as it ends logs `in use as
the CoreDevice reset ended; its address is read once it is idle`; an
Android phone that appears then is prepared at once.

While the reset runs, a lease of any of the machine's Apple devices is 409
`device <id>: CoreDevice is being reset on this machine (no lease holds
it); try again in a minute`, a Retry of one of its iPhones is 409 the same (an Android phone's Retry runs), the tick prepares, reads and wakes
nothing, USB recovery waits, and a reservation's start waits for it; a
reservation then waits for the preparation that follows, while it waits
for the lane and then up to 2 minutes from the latest of the reset's end
and the preparation's turn on the lane (a reservation of an Android phone
is not moved by the reset). If no idle gap comes within 2 hours of the reset's
being due and what keeps it off is something a drain can end (a lease,
attach, boot, teardown, another daemon or a reservation; never the hub's
own preparations, reads, wakes or USB recoveries, which end by themselves),
the machine drains: a new lease of an Apple device of it, by id
or by selector, is 409 `device <id>: this machine is draining for a
CoreDevice reset for <iPhones>, whose USB recovery has not made it ready;
its Apple devices take no new lease until the reset has run (it waits for
<devices>, in use) or until <drainEndsAt>`, naming the `blockedBy`
devices when the engine knows them (a device a lease, reservation, boot,
teardown or another daemon holds is refused as held by it, `lease` with
its `holder` for one, so `coredevice-reset` always means no lease holds
it), and a
reservation whose start comes waits; running leases (and their renewals)
go on, and the reset runs once the last has ended, reservations
notwithstanding. The machine drains for at most 2 hours in all for each
reset that is due, whatever each drain was for: a drain that stops early
leaves the next one the rest. When a lease that keeps renewing (named in
`blockedBy`) has not let the reset run by then, the drain ends, nothing
drains the machine again until a reset has run or the want has ended, new leases are taken again, and the log says `the drain for the
CoreDevice reset for <iPhones> ends after 2h0m0s: <devices> stayed in use;
…`. A phone's episode drains the machine once: when the reset after a
drain has not made it ready, or the drain ended without it, the next reset
waits for an idle gap however long that takes. An engine's restart forgets
the want with the episodes.

A device a reset ran for counts as not healed until it works (a
preparation, read, wake or attach whose WebDriverAgent answers), a manager's
Retry clears its mark, it is no longer shared, it is listed as something
other than an Apple device, or it has been gone from the listings for more
than 10 minutes. A session cut at its time limit (a read or wake that hangs,
a preparation that does not finish) says nothing of the phone by that: it
ends no want, wedge or episode and forgets no failure, until its late answer
comes. Nor does a preparation on a
hub with no `engine.wda` team, which starts no WebDriverAgent: the phone is
`ready` and wants no reset, and its USB recovery attempts go on counting
until an attach works, so its next failure on its destination wants one
again if they are spent.

**A wedged CoreDevice.** The engine also notes, for each Apple device of
its machine, its latest destination failure: a preparation's, an address
read's under a probe hold (the read at the end of a lease, among others)
and a wake's session's. xcodebuild may take longer than a read's
or a wake's limit to say that the destination failed; its late answer counts
the same. When at least half of the machine's Apple
devices, rounded up and never fewer than 2, have failed on their
destination within 10 minutes, the machine's CoreDevice looks wedged and
the reset is wanted at once for those devices, with no USB attempt first.
The machine's devices are those in use on it: the shared ones the latest
listing lists ready, every iPhone with a record, and any whose failure is
still noted or that is marked (below), unplugged or not. An Apple TV that
is off or not paired with the Mac, a device that is not shared, and one
that was unplugged with no failure noted are not counted, since they cannot
fail, so the threshold stays one the others can reach: 2 of up to 4
devices, 3 of 5 or 6. A device that failed and was then unplugged goes on
counting, among the failures and among the devices, until a reset has run:
taking the failed phones away does not end the wedge or its drain. The
threshold is checked at each failure and at each complete listing, so a
healthy device going off can latch the wedge for the failures of the last
10 minutes. The log says `prepare: this machine's CoreDevice looks wedged:
<devices> failed on their destination within 10m0s; a CoreDevice reset is
wanted now, and the machine drains once it is due`. A device that fails on
its destination while the wedge is latched joins it. USB recovery, the
5-minute retry and the reads and wakes of the wedge's members wait for a
reset that is due and about to run, as above, since it prepares them again;
in the gap after a
reset that did not heal them, and once the drain is spent with a lease
still in the way, both go on. The machine drains as soon as the reset is
due (at once for a first reset, then after the gap and its doubling),
whatever keeps it busy, with no 2 hours' wait first, since its Apple
devices cannot be used anyway: a new lease of one is 409 `device <id>: this
machine is draining for a CoreDevice reset: this machine's CoreDevice looks
wedged (<devices>); its Apple devices take no new lease until the reset has
run …`, and the reset still runs only once they are idle. That drain counts
toward the same 2 hours: a wedge that ends and latches again before a reset
has run drains only for what is left. A failed wake does not make a phone
`failed`: it counts, and has the phone read at the next idle tick. Only one
whose session has not ended 5 minutes after its limit does. A device leaves the wedge, and its failure is
forgotten, when it works again (a preparation or a read that makes it
`ready`, a wake whose session works), fails for a reason a restart cannot
fix (locked, not trusted, Developer Mode off), in a wake too, is no longer
shared, is listed not ready for more than 30 s (10 minutes when that began
during its USB recovery), or is listed as something other than an Apple
device; once a reset has run, a device with no preparation record, and on a
hub with no `engine.wda` team every device, leaves it too, since nothing
tests it again. The wedge ends when fewer than the threshold of its devices
remain (`this machine's CoreDevice no longer looks wedged: …`), and its
drain ends with it: a device that still wants the reset then waits the
usual 2 hours before the machine drains for it. Devices that still fail
after a reset keep it latched, and so keep the want, its gap and the gap's
doubling. While it is latched `coreDeviceReset.wedge` lists its devices,
`devices` includes them, and `drainAt` is `dueAt` until the drain starts.

**Attach failures.** A lease's attach, or `POST /v1/devices/{id}/attach`,
that fails on an Apple device's destination counts toward the wedge as a
preparation's failure does, and takes the device out of the pool until the
reset, so a selector does not keep handing it out. The engine knows the
device as an Apple device from memory: nothing on the attach path lists
devices. An iPhone with a preparation record has the record made `failed`
(`webdriveragent`) on its destination, as a preparation's failure would:
its leases are refused as a failed iPhone's are (409 `DEVICE_IN_USE`,
`heldBy` `preparation`, `device <id> is not ready (no lease holds it):
<reason>`), and USB recovery and the 5-minute retry follow once it is idle.
While a lease still holds it, the one whose attach failed say, another
caller is refused as for any leased device (`leased by <holder>`, `heldBy`
`lease`), and so is one of a marked device (below). A reservation that
starts later holds nothing yet: the refusal gives the failure, whatever
window is asked for. The iPhone keeps its last known address, so the lease
that holds it can still forward ports to it. It stays `failed` when its
record is made again during the lease, after it was listed not ready for a
moment or the engine started again (its last answer, above). An attach of
it that works, under the same lease say, makes that record `ready` again at
once, whatever it had failed for (`prepare <id>: ready: an attach works
again; it keeps the address <IPv4>`, or `…; its address is read once it is
idle` when it has none): its USB recovery episode and its want of the reset
end. A device that is not shared is no part of the pool: its failed attach
counts nowhere and marks nothing. An Apple device with no record (an Apple
TV) is marked: it wants the reset (with the per-device due time and drain
above; it drains the machine once until it works again, however often it is
marked; its messages say `<id>, whose attach failed on its destination`),
is listed with `prep` `{"state": "failed", "step": "webdriveragent",
"reason": "<xcodebuild's reason>", "since": "<when>"}` and unavailable, and
a lease of it, by id or as a selector's candidate, is refused
`DEVICE_ERROR` `device <id>: WebDriverAgent could not start on its
destination at <when> (<reason>); it takes no lease until this machine's
CoreDevice reset has run`, with `details.prep` and
`details.coreDeviceReset`; a reservation whose start comes on it fails. The
log says `prepare <id>: an attach failed on its destination; it takes no
lease until this machine's CoreDevice reset has run or an attach of it
works`. A further failed attach of it updates the reason and nothing else.
A marked device listed not ready for more than 30 s (an Apple TV that is
off) keeps its mark but wants no reset until it is listed ready, or fails,
again. The mark ends when the reset has run (whether the restart worked or
not), when an attach of it works or fails for a reason a restart cannot
fix, when it is no longer shared, when a listing shows it as something
other than an Apple device, or on a Retry: `POST /v1/devices/{id}/prepare`
on a marked device clears its mark (`prepare <id>: its attach mark is
cleared by <caller>; the next attach decides`) and answers it with no
`prep`, leasable; it is refused as any Retry is while the device is in use
or a reset runs. An iPhone whose record was dropped (it was listed not
ready, or left USB, during its lease) is marked too; listed ready again, it
gets a record that takes the mark over: `failed` as above while it is in
use, else its preparation's result, whatever that is. An attach that fails
for a reason a restart cannot fix (xcodebuild says the device is locked,
not trusted or has Developer Mode off, as it starts WebDriverAgent or as it
builds it) marks nothing and ends all that an earlier destination failure
of the device left, since only a person can help: the noted failure, its
mark, its want of the reset and its USB recovery. An iPhone whose record
had failed stays `failed`, with that state as its reason
(`<name> is locked`), and is prepared again every 5 minutes once it is
idle; one that was `ready` is `failed` for the rest of its lease, and is
prepared as that lease ends, however it ends, before it is leased again. A
wake or a preparation that gives such a reason does the same, except that a
wake leaves the phone `ready` until the next idle tick has read it.

An attach whose WebDriverAgent does not start for any other reason (it does
not answer, say) marks no device and leaves an earlier failure, and so the
wedge, as it was. On a hub with an `engine.wda` team, whose signing every
session uses, it makes a `ready` iPhone `failed` with that reason: the phone
is listed `ready: false`, an attach that works under the same lease makes it
`ready` again, and it is prepared as the lease ends, before it is leased
again. An attach that fails for the caller's reasons (an app that does not
install, a WebDriverAgent build that fails) changes nothing. A lease
that ended during the attach, or an attach cancelled at any point, also
while the driver starts, says nothing of the device unless it had failed on
its destination. The attach itself still answers `DEVICE_ERROR` with
xcodebuild's reason.

**Network-only iPhones.** An iPhone usbmux lists on the network only,
whose preparation failed on its destination, wants the reset as soon as
its USB recovery finds it off USB, with no attempt counted; an attempt
that finds it on USB again counts as usual and ends that want, unless its
three attempts were already spent.

Every listed iPhone with an episode or under the reset carries
`prep.recovery`, and each refusal above carries the reset in
`details.coreDeviceReset`; the error stays `DEVICE_IN_USE`:

```json
"prep": {"state": "failed", "step": "webdriveragent", "reason": "…Timed out waiting for all destinations…", "retryAt": "2026-12-21T12:05:00Z",
  "recovery": {"usbAttempts": 3, "lastUsbAttemptAt": "2026-12-21T12:00:00Z", "nextUsbAttemptAt": "2026-12-21T12:30:00Z",
    "coreDeviceReset": {"state": "draining", "devices": ["00008120-…"], "wantedSince": "2026-12-21T12:00:00Z",
      "dueAt": "2026-12-21T12:00:00Z", "drainAt": "2026-12-21T14:00:00Z", "drainEndsAt": "2026-12-21T16:00:00Z",
      "blockedBy": ["00008110-…"]}}}
```

`coreDeviceReset.state` is `wanted`, `draining` or `resetting`; `dueAt`
is the earliest it may run, `drainAt` the earliest the machine drains,
if something a drain can end is in the way then (while draining, when it
began; absent once every device it is for has drained the machine, or its
2 hours are spent) and `drainEndsAt`, while draining, when the drain gives up;
`blockedBy` names the Apple devices in use (leased, attached, booting,
being torn down or another daemon's) that kept the last check from
running it; `wedge`, while the machine's CoreDevice looks wedged, the
devices that latched it or joined it; `lastResetAt` and `lastResetError` describe the last reset. A healthy
iPhone carries `recovery` only while the machine drains or resets; an
Apple TV, which has no `prep` unless its attach failed, is listed
unavailable then, and an Android
phone never carries the reset. The log follows
it with `prepare:` lines: `CoreDevice reset wanted for <iPhones>: 3 USB
recovery attempts have not made it ready; …`, `CoreDevice reset waits for
this machine's Apple devices to be idle: <why>` (once per wait),
`draining this machine for the CoreDevice reset for <iPhones>: …`,
`CoreDevice reset for <iPhones>[ after draining the machine]: restarting
CoreDeviceService`, `CoreDevice reset: devicectl answers again after <d>`
or `CoreDevice reset failed after <d>: <why>; …`, `preparing <n> iPhones
again after the CoreDevice reset`, and `CoreDevice reset no longer wanted:
every device that wanted it is ready, gone, no longer shared or listed not
ready, or had its attach mark cleared`.

**Mock devices.** `MAESTRO_D_MOCK_DEVICE_PROPS` may give a mock an
`address` (listed with `source` `mock`) and a fixed `prep`
(`{"state": "failed", "step": "webdriveragent", "reason": "…"}`), which the
lease gate applies as to a phone. A mock is never prepared or read. With
`"restart": "ok"` (or `failed`, `unsure`) a restart of it ends so at once;
without, it cannot be restarted.

### A phone that does not answer

A phone that is attached and cannot be used stays listed, `"ready": false`,
with its error in `state` and the error's kind in `fault`:

| `fault` | iPhone or iPad: `state` | Android phone: `state` |
| --- | --- | --- |
| `untrusted` | `connected (not paired — unlock the device and trust this computer)`: the Mac has no pair record for it | `unauthorized` |
| `unreachable` | `connected (not answering: <the error>)`: it refuses the connection to lockdown | `offline` |
| `other` | `connected (<the error>)` | any other that adb gives, such as `recovery` |

Such a phone cannot say who it is, so the engine lists it under the name,
model and OS version it had when it last worked. They are in
`restarts.json`, beside the hub's `leases.json`, so they outlive the phone's
preparation record and the engine. The file is written when one of them
changes, or when a phone leaves the listings or returns. A phone is
forgotten 90 days after it left, unless `config.json` lists it. A file that
cannot be read is set aside as `restarts.json.unreadable`, and each phone's
name is learnt again once it works. A phone never seen working has none.

An Android phone can also be listed as one that works while its shell hangs. So
each idle one is asked for a sign of life (`adb shell true`, at most 10 s) every
150 s, unless a preparation or reading has just reached it, and four at a time.

A shared phone counts as unreachable once it was found `unreachable` in three
complete listings in a row over 2 minutes, or gave no sign of life three times
in a row over 5 minutes. It is then `failed` at step `connection` with the error
as its reason, and has `"fault": "unreachable"`, also while adb calls it ready. It has no `retryAt`, as nothing
would answer a preparation: it is prepared as soon as it answers. An attach that
works ends it too. Such an iPhone is re-enumerated on USB like one that fails on
its destination, and neither wants a CoreDevice reset nor counts for a wedge.

### When Mason restarts a phone by itself

Last, and seldom: once the gentler recoveries of a `failed` phone are spent.

| Phone | Restarted |
| --- | --- |
| iPhone that fails on its destination | when a preparation fails so again after three USB re-enumerations and a CoreDevice reset |
| iPhone that is unreachable | 2 minutes after the third re-enumeration |
| iPhone that is on the network only | without the re-enumerations |
| iPhone on a computer that cannot re-enumerate | after 30 minutes, and three failed preparations unless it is unreachable |
| Android phone that is unreachable | 10 minutes after it became so; its adb connection is made anew (`adb reconnect`) once before |

Only a phone that is shared and idle, with no reservation in the next 15 minutes
and no screen capture kept running for it, and one at a time on a computer.
While half of a computer's Android phones, and at least two, are unreachable
together, or its CoreDevice is wedged, none is: that points to the computer.

Mason never restarts a phone that may then wait for a passcode: its last reading
must be `none`, with no lease or attach since. An iPhone is never read as `none`
([Passcodes](#passcodes)), so Mason restarts none for now. `"autoRestart": false`
in the device's `hubDevices` entry leaves every restart to a person.

The second restart comes 6 hours after the first at the earliest and the third
24 hours after the second, which `prep.recovery.restart.nextAt` says; there is
no fourth. The count starts over once the phone has been `ready` for an hour
without a break. It outlives the engine, and a restart by hand is not counted.

### Restarting a phone by hand

[`POST /v1/devices/{id}/restart`](rest.md#post-v1devicesidrestart) restarts a
physical iPhone, iPad or Android phone that the engine prepares, for the holder
of its lease or, when nobody has it, a caller with `testDevices.manage`.

- An iPhone is asked by `devicectl device reboot` and, when that cannot reach
  it, through its diagnostics relay; an Android phone by `adb reboot`. Each gets
  30 s, and all of them a minute.
- The engine then looks at usbmux's or adb's list once a second for that phone
  alone. A phone that has not left within 90 s is `failed` with `it took the
  command and did not restart`; one that is not back 5 minutes after the
  command, with what it lacked.
- Back, it is prepared next, ahead of every phone that waits for its platform's
  lane, and never beside the one that has it. After 4 minutes in that line the
  restart ends `unsure`, `it is back; its preparation still waits behind other
  phones`: an idle phone is prepared when its turn comes, and a leased one is
  its holder's again.

A phone may be back before its Wi-Fi. One that is `ready` without an `address`
within 10 minutes of the restart's start has it read again each minute, not
every 5 minutes.

Only a phone that was prepared again ends `ok`. An iPhone on a node with no
Apple team ends `ok` too, without `prepared` in `seen` and with the reason, as
nothing is prepared on it.

Measured with `e2e/phoneRestart.e2e.ts`, in seconds from the request:

| Phone | Left | Back | Over |
| --- | --- | --- | --- |
| iPhone 15 Plus, iOS 26.6, no Apple team | 8 to 9 | 26 to 38 | 26 to 38 |
| Galaxy S23, Android 17, over an SSH tunnel | 6 to 12 | 32 to 43 | 33 to 47 |

Meanwhile the phone is listed `"state": "restarting"`, `"ready": false`, with
`prep` `preparing` at step `restart`, also while nothing sees it, and nothing
else touches it: no lease of it is granted, no preparation, read, wake, USB
recovery or CoreDevice reset runs, and its absence ends nothing that the hub
follows of it. The holder keeps the lease, its end and its forwards. Its session
is closed first, and its commands are `DEVICE_IN_USE`, `heldBy` `restart`, until
the restart ends. A lease that ends meanwhile is released as ever. The phone can
be reserved, and a reservation whose start comes during the restart waits for
it.

`prep.recovery.restart` has the last restart: `lastAt`, `by` (`person` or
`mason`), `why`, `outcome` (absent while it runs), `seen`, and `count`, how many
Mason made by itself. It is kept in `restarts.json`. An engine that stops during a
restart leaves it `unsure`, `the engine stopped during it`, and the next one
prepares the phone as it does any other. Each restart and each refusal is a
record in the command log, kind `command`, name `restartDevice`, and the
engine's log has a `restart <id>: …` line for each step.

**A phone that needs a person.** `prep.needsHand` is `{"reason", "message",
"since"}` while only somebody can go on. With the reason `passcode`:

- An Android phone that waits for its first unlock since it booted lets nobody
  drive it. The engine asks a phone that is back whether it is unlocked, and
  gives it 30 s. One that is still locked is `failed` at step `unlock`, `waits for
  its first unlock`, and its restart `unsure`. Nothing prepares it until it
  says that it is unlocked, neither a Retry nor a new engine. It is asked every
  30 s, and is prepared at once then.
- A phone that left and did not come back to work, and that has or may have a
  passcode, `it may be waiting for its passcode`. Its next preparation that works
  clears that.

With the reason `unreachable`:

- A phone that Mason would restart now and may not: `it does not answer, and
  Mason does not restart it by itself (<why>)`. It goes once the phone is ready
  or Mason may restart it.
- A phone that no restart command reached, Mason's or a person's: `no restart
  command reaches it; force-restart it by hand`.

#### Passcodes

So that a phone is not restarted into a passcode that nobody is there to enter,
each phone's `passcode` is known beforehand: `set`, `none` or `unknown`. It is
read from a phone that is `ready` and idle, within about a minute of each lease
or attach of it, and once a day. An Android phone says it in `dumpsys
lock_settings`. An iPhone says only that it has one: without one it is
`unknown`. A reading that fails leaves the last one, and a restart asked for
before the next reading goes by the last one.

## Discovery and membership

- **mDNS once, at launch.** The hub advertises `_maestro-d._tcp` (TXT: name,
  API version, `tls=0|1`), browses for 3 s, and dials every hub it found plus
  every `--peer`. On macOS the browse goes through the system's mDNS
  (`dns-sd`), which owns UDP 5353; elsewhere it uses zeroconf. Of a hub's
  advertised addresses it dials the first that accepts a connection. It never searches the network again: a hub's restart is
  its next discovery. The log has one `mdns browse` line per launch.
- **Join propagation.** The first `hello` on every link carries the sender's
  linked peers, and the receiver dials the ones it is not linked to. One seed
  fills the mesh, and a hub behind NAT joins just by dialing out — a link,
  once open, carries requests both ways. Every machine may share one config
  naming the seed: on the seed, a `--peer` that reaches the hub itself is
  dropped (it logs `is this hub itself`), not refused.
- **Duplicates.** When two hubs dial each other at once, the link dialed by
  the lexically lower name survives.
- **Liveness.** A ping every 10 s; a link is down after 3 missed pongs (about
  30–40 s for a hub that hangs; at once for one that exits).
- **Reconnect.** The dialing side redials with backoff from 1 s up to 30 s,
  for the life of the process.
- **Refusals.** A wrong peer token is refused 401 (`USAGE`, exit 2); a hub
  named like the receiver, `HUB_NAME_TAKEN` (409, exit 5); another API
  version, `HUB_VERSION` (409, exit 5). For these the dialing hub logs the
  refusal and stops dialing that address. A name a live link from another
  process at another address holds is refused `HUB_NAME_TAKEN` too
  (`details.addr`), but that is usually the same hub restarted at a new
  address before its old link missed its pongs: the dialer keeps retrying
  with backoff and links once the old link is down. So does an answer
  without a hub's error envelope (a proxy's 404, 429 or 502).

## Device ids

On a hub every device id is `<localId>@<hub>` — `emulator-5554@hub-a`,
`99FA590E-…@hub-a` — and every lease id `<uuid>@<hub>`. Entries carry `hub`
and `localId`, plus `machine` (the owning host's name, `os.Hostname()`),
`addresses` (the owning hub's `--advertise` address, when set, then that
host's non-loopback IPs) and `maxSec` (the device's longest lease window),
all set by the owner and carried through the mesh: a client compares
`machine` and `addresses` with its own to find the devices attached to its
own machine, whichever hub it asked. Hub names are lowercase; a hub name a client sends, in a
suffix, a selector, a boot body or a catalog query, is read in any case. Inside a hub ids stay local: the registry, `devices.json`, the
attached map and `ps` use the local id, so a plain daemon on the same machine
still sees the hub's attachments. An unqualified id resolves to the local
device if there is one, else to the one mesh device with that local id;
several matches fail `USAGE`, listing them. If a linked hub does not answer
the lookup in time, or a known hub's link is down (not a clean `hub stop`),
and no hub lists the id, it fails `PEER_UNAVAILABLE` (exit 3, retryable)
naming that hub, since the id may be its device. A local id is remembered
for 30 s, and one that resolved to a peer for 10 s (while that peer stays
linked, and until a device is booted or created on this hub), so a run of
steps by bare id does not repeat the lookup for every step.

## Browser devices

A hub offers headless Chrome browsers as devices, as many of each
capability set as its `config.json`'s `browsers` block asks for
([config.md](config.md#browsers)), of the sets its browser probe supports
([rest.md](rest.md#host-browsers)):

| Set | Ids | `features` |
| --- | --- | --- |
| `generic` | `browser-generic-1`… | none: the GPU is off (`--disable-gpu`) |
| `gpu` | `browser-gpu-1`… | `gpu` |
| `videoDecode` | `browser-video-1`… | `gpu`, `videoDecode` |
| `hevc` | `browser-hevc-1`… | `gpu`, `videoDecode`, `hevc` |

- They are listed with platform `web`, kind `browser`, the probed browser
  as `model`, and exactly their set's `features`. They are shared: remote
  callers and the mesh see them, and any client leases one like a phone,
  by id or by selector.
- **Selecting by features.** `select.features` (`--feature`, repeatable)
  takes a browser that offers every one of them. Only browsers carry
  features, so naming any picks a browser; a selector that names no
  platform, kind, name or features never picks one. A selector that
  matches several takes the **least capable** free one: `{features:
  [gpu]}` takes a `gpu` browser before a `videoDecode` one, and never a
  Generic browser. Leases and reservations alike. The names are `gpu`,
  `videoDecode` and `hevc`, as spelled; any other is `USAGE` naming the
  field (`select.features`, or the CLI's `--feature`). A features
  selector with no platform lists only the web devices.
- **Waiting for a browser pool machine.** Through a Mason master, a
  browser lease (`select.features`, or `platform: web`) that finds no
  free matching browser waits while the master starts a machine of a
  browser pool that offers one, then takes it. `select.waitSec` sets how
  long, in whole seconds from 0 to 1800 (default 600); 0 answers at once.
  It is lease-only: the master removes it before the lease reaches its
  engine, a hub ignores it, and a reservation never waits. `maestro-d
  lease --wait <duration>` (`mason lease --wait`), 0 to 30m, sends
  it, and only when given; with `--device` it is `USAGE` (`--wait applies
  to a selector lease`). The CLI sends the lease under one
  `X-Maestro-Request-Id`, kept when it sends it again after a dropped
  connection, so the retry joins the lease the master holds. While the
  lease is open it reads `GET /v1/leases/waits/<request id>` every 5 s
  and prints `Waiting: <reason>` on stderr when the reason changes. It
  stops at the answer and at "no route" (a target that is not a master).
  A `NOT_FOUND` never stops it while the lease request is open: before
  any reason the master's first try is still running, and after one a
  retry under the same id may not have reached its new wait yet.
- **Attaching.** A remote caller may attach a listed browser as platform
  `web` with the `cdp` driver (or neither). Whoever the caller is, the hub
  launches the probed browser headless with its set's GPU mode and backend
  and a fresh profile of the lease's own, in
  `$TMPDIR/mason-browsers-<hash of the hub's home>/<lease id>`, removed
  when the lease ends (an attach outside a lease has one of its own,
  removed at its detach). A remote caller's `extra.browser`,
  `extra.browserArgs`, `extra.userDataDir`, `extra.headed`, `extra.gpu` and
  `extra.gpuBackend`
  are `FORBIDDEN`, and so is `flowDir`; any other web attach stays refused.
  It may set `extra.networkLog` and [`extra.initScripts`](rest.md#init-scripts),
  scripts that run before every document's own: each as `source` text, or as a
  `file` it uploaded (a `blob:` ref), never a path on the hub's machine. The
  scripts end with the session, so the next lease has none of them. The
  hub's start removes the profiles an earlier run left. The hub uses that
  directory only when it is a real directory, of the engine's own user, with mode
  0700: one another account made first (a symlink, or a directory of its
  own) is refused and logged, an attach to a browser fails, and nothing
  in it is removed.
- **Site isolation and the sandbox.** A remote caller's browser keeps
  Chrome's site isolation on: the hub drops go-rod's
  `--disable-site-isolation-trials` and `site-per-process` from
  `--disable-features`. It may still run without Chrome's sandbox
  (`--no-sandbox`) when the hub runs in a container (Docker, Podman,
  Kubernetes) or with `CI` or `MAESTRO_NO_SANDBOX` set, and from the
  pinned Chromium snapshot the hub downloads when Chrome stable is
  missing, which is never updated. On an Intel Mac and on Linux arm64
  without Chrome stable that snapshot is a 2024 Chromium build, older
  than fixes for V8 bugs exploited in the wild. Both are accepted because
  the lessees are trusted team members. The risk covers more than their
  own pages: every third-party page, ad or embed a lessee's test opens
  runs in the same browser and shares it. A hub offering browsers to
  anyone else needs Chrome stable and a sandboxed host.
- **Web addresses only, for a remote caller.** A remote caller's browser
  opens `http`, `https` and `about:blank` only: a start URL (`appId`,
  `url`) of any other scheme is `FORBIDDEN` at the attach, and a
  `launchApp`, `openLink`, `openBrowser` or `openTab` to `file:`,
  `chrome:`, `devtools:`, `view-source:`, `javascript:`, `data:` or the
  like fails the step. So a flow never reads the host's files or the
  browser's own pages. Its paths are the caller policy's: `uploadFile`,
  `loadAuthState`, `runBrowserScript` and `addInitScript` read only files the
  caller uploaded, and `takeScreenshot`, `saveAuthState` and
  `waitForDownload.saveTo` write under the call's outputs
  (`waitForDownload` with no `saveTo` saves into `outputs/downloads`).
  The CLI and the JS client fetch a one-shot `waitForDownload`'s files
  back into the caller's `saveTo`, or with none into `./downloads`.
  The browser saves no other download, a download's suggested name never
  leaves its directory, its camera and microphone are synthetic, and
  `grantPermissions` refuses the permissions that reach the host itself
  (display capture, local fonts, MIDI, idle detection, window
  management, and geolocation, which would read the host's own location;
  `setLocation` still gives the page a synthetic position).

  These limits are on flows. The holder of a `devtools` forward
  ([below](#devtools-of-a-leased-browser)) speaks Chrome's own protocol on
  the browser's pages, and gets past them: `Page.navigate`
  opens `file:` and Chrome's own pages, `DOM.setFileInputFiles` puts any
  file the hub's user can read into a page, and whatever `Target` calls
  Chrome allows on a page session work. Only the calls that set the
  download behaviour (`Browser.setDownloadBehavior` and
  `Page.setDownloadBehavior`) are refused, so the browser still saves only
  what `waitForDownload` does. So such a forward needs `testDevices.shell`, the
  permission that already reaches the host.
- **Download cap.** A lease's browser downloads at most 5 GB (5 × 1024³
  bytes) in all, counted across every download of every `waitForDownload`
  under the lease, re-attaches included. A download that would take the
  total past the cap (by its stated size, or by what it has received when
  it states none) is canceled and fails its `waitForDownload` step with
  an error naming the cap; once the cap is reached, every later
  `waitForDownload` of the lease fails at once. When a `waitForDownload`
  ends (saved, failed or timed out), every download still in progress is
  canceled, so none outlives its step. The cap applies to every browser
  device, whoever the caller. The profile's own site storage is not
  capped.
- **Loopback and LAN reach.** A browser device reaches nothing on its
  own host, its link-local network or a cloud metadata address, with one
  exception: the port forwards of its own lease
  ([below](#port-forwarding-masons-engine)), at `127.0.0.1:<devicePort>`
  exactly. No other lease's browser reaches them. This holds under a
  `devtools` forward too: whatever a page session asks for, the browser's
  connections go through the guard below. The hub
  drives the browser over a CDP pipe, so it has no DevTools port, and every
  connection its pages make (frames, workers, WebSockets, downloads) goes
  through a guard on the hub that resolves the name itself and refuses
  the address it would connect to when it is:
  - loopback or unspecified (`127.0.0.0/8`, `::1`, `0.0.0.0/8`, `::`);
  - any address of the host's own interfaces (its LAN, VPN and container
    bridge addresses), read again every second, so an address the host
    gains is refused too: a connection to one never leaves the host, and
    reaches the same services loopback does;
  - link-local (`169.254.0.0/16`, `fe80::/10`), which holds the usual
    cloud metadata address `169.254.169.254`;
  - the metadata addresses `fd00:ec2::254` (AWS), `fd20:ce::254` (Google
    Compute Engine), `fd00:c1::a9fe:a9fe` (Oracle Cloud) and
    `100.100.100.200` (Alibaba Cloud);
  - the host-local service addresses that no interface holds but a
    service on the host itself answers: Tailscale's `100.100.100.100`
    and `fd7a:115c:a1e0::53`;
  - every address a device listing carries (`address.ipv4`): this hub's
    prepared phones and the phones in its peers' listings it has cached,
    read again every second, so a phone that leaves the listings is
    reachable again within a second.

  `http://127.0.0.1:…`, `http://localhost:…`, the host's own LAN address,
  `http://169.254.169.254/…` and a name that resolves to any of them all
  fail, and a start URL or `openLink` naming one is refused outright
  (`openLink` opens `127.0.0.1` at a forward's port of its lease; a start
  URL never does, since the browser starts before it has a forward). The
  services there trust their own host or their network position: a
  simulator's or phone's WebDriverAgent (a simulator's listens on
  `127.0.0.1` only), a UIAutomator port, a daemon's tokenless loopback
  listener, any browser's DevTools port, a cloud instance's credentials.
  A physical iPhone's WebDriverAgent and runner also listen,
  unauthenticated, on the phone's own Wi-Fi address: that address is
  refused because the listing names it, not because the service is bound
  to the USB tunnel. An Android phone's runner listens on all its
  addresses; the hub it is attached to refuses each one it read on `wlan0`
  to `wlan3`, a second link's or a hotspot's included, and a peer only the
  listed one. A phone
  the mesh does not list (unprepared, or on a
  peer whose listing this hub has not cached yet) is not covered; binding
  physical WebDriverAgent to the tunnel is a follow-up. The browser still
  reaches every other address the host does, the rest of its LAN
  included: a flow can open such a page and read it with a screenshot,
  `copyTextFrom` or a script. Offer browsers (any count above 0) only on
  a host whose LAN neighbours' services every mesh member may see, or
  keep those services behind their own authentication or firewall. A
  page served from the hub's own machine is out of reach of a remote
  caller's browser: serve it from another machine, or through a port
  forward of the lease (the test switch
  `MAESTRO_D_BROWSER_ALLOW_HOST_PORTS`, under config.md's `browsers`, is
  for end-to-end tests only). The same guard covers a remote caller's
  session JavaScript `http`. A remote caller's
  browser device runs on macOS and Linux hubs only: Windows passes no CDP
  pipe.
- **Withdrawal.** When the probe stops detecting a capability, the sets
  that need it are no longer offered; a lowered count likewise. A browser
  of such a set that is leased or attached stays listed with `state:
  withdrawn`, not available, until its lease ends. Each change publishes
  `device.shared` for a browser that joins the listing, `device.unshared`
  for one that leaves it (also when a withdrawn browser's lease ends),
  and `device.updated` for the others, so a remote caller's feed hears of
  a browser that went. A withdrawn browser's `device.detached` and its
  lease's end (`lease.expired` or `lease.released`) still reach a remote
  feed after its `device.unshared`. A reservation on a browser withdrawn
  before its start does not start: it is missed (`lease.expired`), and
  the hub's log says why (`its set was withdrawn: gpu is no longer
  detected`).
- A launch whose browser version or GPU driver differs from the probe's
  starts a new probe. A Generic browser runs with the GPU off, so only its
  browser version is compared.
- A probe that times out, as on a loaded host, withdraws nothing once an
  earlier one has found a browser: the sets stay as they were, and a browser
  that reports the same version and driver starts no other probe for 5 minutes
  ([rest.md](rest.md)). Re-check always probes. One that does nothing but time
  out at the start and Re-check for over an hour loses its sets.
- **Driving it.** A leased browser takes flows, steps, screenshots and
  recordings like any web attach, and streams live through `GET
  /v1/devices/{id}/stream` from any hub of the mesh: the page's screencast
  encoded to H.264 by FFmpeg on the browser's hub
  ([streaming.md](streaming.md#the-browsers-stream)).

## Port forwarding (Mason's engine)

Mason's engine (`mason-engine serve`) lets a lease forward TCP
connections, in either direction:

- **toward the agent** (`toAgent`, the default): an app on the leased
  device connects to a port on the device's node, and the connection is
  carried to a service on the lessee's machine, such as a JavaScript
  bundler;
- **toward the device** (`toDevice`): the lessee connects to a port on
  its own machine, and the connection is carried to the device's node,
  which connects it to a target on the leased device: a TCP port, an
  Android abstract socket or a browser's DevTools.

[rest.md](rest.md#forwards-masons-engine) has the routes,
[network.md](network.md#port-forwarding-listeners-masons-engine) the
listeners and how a node reaches a target. `maestro-d-hub` shares the
lease code and opens forwards the same way, its port range from
`MASON_FORWARD_PORTS` or the default 41000-41999.

**Which devices.** Each listing entry carries `portForward: true` when its
node can open a listener the device reaches: a physical phone with a
known Wi-Fi address, a simulator or emulator on the node, or a browser on
the node. Otherwise `portForward` is left out and `portForwardReason` says
why: `cloud device`, `TV`, `computer device` or `no known address` (an
iPhone has an address only when its node has `engine.wda`). These are
top-level fields set by the owner, never part of `capabilities`.

`portForward` says whether the device can reach its node, which only a
forward toward the agent needs. What a forward toward the device may
connect to is `forwardTargets`, by the kind of device alone:

| Device | `forwardTargets` |
| --- | --- |
| Android phone or emulator | `tcp`, `localabstract` |
| Physical iPhone or iPad, iOS simulator | `tcp` |
| Browser on the node | `devtools` |
| Cloud device, TV, computer device | none; `forwardTargetsReason` is `cloud device`, `TV` or `computer device` |

A target kind the device does not list is refused `CAPABILITY_UNAVAILABLE`
("<device> cannot forward to localabstract: iOS simulator").

**Leasing for it.** A lease asks for the capability with `require:
["portForward"]` (`lease --forward` on the CLI):

- a selector passes over devices without it;
- a lease naming one is refused `CAPABILITY_UNAVAILABLE` with the owner's
  sentence ("<device> cannot forward ports: cloud device"), unless it is a
  phone with no known address, next;
- with `location: "cloud"` it is refused at the entry before any cloud
  launch;
- the lease keeps `require` in `leases.json`, so a lease restored after a
  restart keeps it too.

**A phone with no known address** (every iPhone on a node without
`engine.wda`) has `portForward: false`, "no known address", and still
lists its `forwardTargets`: adb and usbmux need no Wi-Fi address. A lease
that names it by id with `require: ["portForward"]` is granted. Forwards
toward it work; one toward the agent is refused `CAPABILITY_UNAVAILABLE`,
"<device> cannot forward ports: no known address". A selector still
passes over it, so a caller that needs forwards toward the agent never
gets a phone that cannot carry them.

Only a lease granted with `require: ["portForward"]` may use the forward
routes; any other is `CAPABILITY_UNAVAILABLE`.

**What a forward toward the device reaches.** `tcp:` and `localabstract:`
need only the lease, whatever the port or name. That includes the ports
Mason itself uses on the device: adbd, which gives a shell on a device
that has adb over TCP, WebDriverAgent and UIAutomator. `devtools` needs
`testDevices.shell` as well (`--allow-remote-shell` on a hub), because it
is unfiltered (["Web addresses only"](#browser-devices)); without it the
create is `FORBIDDEN`, "a devtools forward needs testDevices.shell". The
owner checks it again each time the forward's stream attaches: when the
caller has lost the permission, the forward is removed and the broker is
told that sentence.

**Older nodes.** An engine that can forward says so in the `hello` that
opens each mesh link (`"forward": true`, beside its version and API
version), and the entry keeps it per peer. A peer whose `hello` lacks it
runs an engine that predates forwarding. The entry checks it on both
paths: a selector passes over that peer's devices, and a lease naming one
of them is refused `CAPABILITY_UNAVAILABLE` ("<device>'s node runs a Mason
without port forwarding"). Both paths check too that the entry can dial
the peer, which a forward's stream needs ([below](#routing)): a selector
passes over the devices of a peer it cannot, and names that peer when
nothing else matches (`DEVICE_NOT_FOUND`); a lease naming one of them, or
a selector naming the peer, is `PEER_UNAVAILABLE` with `details.reason:
"peer-not-dialable"`. A device on the entry's own node always passes. So
an older node never grants a lease that cannot forward. `forward` is a
flag, not a version comparison, because development builds carry the
released version string and peers link whatever Mason versions they run.

An engine that can forward toward the device says so with a second flag,
`"forwardToDevice": true`. One that does not would open a forward toward
the agent instead, so the entry refuses the create without asking it:
`CAPABILITY_UNAVAILABLE`, "<device>'s node runs a Mason without forwarding
toward the device". Toward such an owner a create larger than 1 MiB is
`USAGE`. When the entry itself is that old, the lessee's broker sees that
the answer lacks `direction: "toDevice"`, deletes the forward and fails
with the same code and sentence.

**Six per lease.** A lease holds up to 6 forwards at once, of both
directions together (`FORWARD_LIMIT` beyond), each with its own stream and
connections; closing one leaves the others open. A forward of either
direction carries at most 64 connections at once; a further one is closed
on arrival, with a line in the engine's log. Toward an Android device, or an
iPhone reached through usbmux, it first takes the place of a connection whose
client has ended its sending side or closed, the one the device has been
silent on for longest: adb and usbmuxd cannot pass that end on, so such a
connection stays open for the answer. It ends once the device has been silent
for 10 s; one on which the device keeps sending can stay open after its client
has gone ([rest.md](rest.md#post-v1devicesidforwardsfidconnect)).

**Lifetime.** A forward lives inside its lease and only in the owner's
memory:

- Every end of the lease closes its forwards, of both directions, before
  the teardown waits for work in flight: released, expired, removed,
  attach failed, device stopped, device deleted, cloud released. Each
  listener closes and its connections drop. Forward connections are not lease work, so that
  wait never waits on them.
- A hub stop suspends durable leases rather than ending them, and closes
  their forwards too; a lease restored at the next start has none, and
  the lessee's broker, finding that the node no longer lists the forward,
  drops it.
- The closes run after the lease locks are released, one goroutine per
  forward. Each opens a last inner stream whose only line is
  `{"ended":"lease-ended"}`, written under a 1 s deadline, then closes the
  stream and the listener whether it went out or not. So a broker that stops reading delays a
  `release` answer by about 1 s at most, whatever the number of forwards.
  A suspended lease's closes count toward the hub stop's 10 s wait.

**Transport.** The lessee's forward broker (`mason forward`, Mason's
docs/api.md) opens one WebSocket to the master; the master's engine
bridges each forward's stream to `/v1/devices/{id}/forwards/{fid}/connect`
on the owner, which runs a yamux session over it and opens one stream per
connection its listener accepts, each starting with the line `{}`, which the broker answers. On a
forward toward the device the broker opens those streams, one per
connection its own listener accepts, and the owner answers each once it
has connected to the target (10 s at most) or refuses it with the reason.
When such a forward closes in the middle of a connection, the lessee's
connection is reset, never ended as if the answer were whole. When only the
device's side of the connection fails, the lessee's client may read a normal
end instead, so one that must know checks the length it was promised.
A refused connection closes alone; the forward stays. The connect is
a long-lived bulk exchange (Routing, below).

### DevTools of a leased browser

A forward to the target `devtools` gives the lessee the leased browser's
pages in Chrome DevTools, or in any tool that speaks its protocol, while
Mason keeps driving them. The browser has no debugging port: the engine
serves the protocol itself, over the pipe it drives the browser through.
The forward may be made before a browser is attached; until then, and
after a detach, its connections are refused "no browser is open on
<device>", and a request on a connection the client kept open is answered
502 with that sentence. Each request goes to the browser attached at that
moment. An engine without browser devices refuses connections "this node
serves no DevTools".

At the forward's local address:

| Path | |
| --- | --- |
| `GET /json/version` | `Browser` and `Protocol-Version` |
| `GET /json/list`, `GET /json` | The open pages: `id`, `type`, `title`, `url`, `webSocketDebuggerUrl` and `devtoolsFrontendUrl`, both at the address the request was made to. Open `devtoolsFrontendUrl` in Chrome |
| `GET /devtools/page/<id>` | The page's WebSocket: a session of its own, with its workers and cross-site frames |
| Any other, `/devtools/browser/…` included | 404: browser-level DevTools is not served |

- **Requests from web pages are refused** (403): a `Host` that is neither
  an IP address nor `localhost`, and a WebSocket whose `Origin` is `http:`
  or `https:`. So a page open in the lessee's own browser cannot drive the
  leased one.
- **16 page sockets** at once per browser; the next is 503.
- **Traffic that outruns the link.** The page sockets of one browser share
  128 MiB of messages waiting to be sent. When another would pass that,
  the socket with the most waiting is closed. So a heap snapshot or a
  performance trace that runs more than 128 MiB ahead of the lessee's link
  loses its socket, and sooner while other sockets hold part of the
  budget.
- **A debugger pause pauses Mason too.** While a page is paused in
  DevTools, steps that run script on it wait, then fail at their own time
  limit. `evalBrowserScript` and `runBrowserScript` without a `timeout`
  have [no limit](rest.md#browser-stalls): they wait until the pause ends,
  and the device's later steps wait behind them. Resuming the page or
  closing DevTools frees the step.
- **What Mason set stays set.** Network conditions, media and dark mode,
  safe-area insets, touch, time zone, locale, viewport and the focus a
  clipboard grant needs hold while DevTools is attached and after it
  closes. A value set in DevTools itself wins until DevTools clears it or
  closes; when one of two frontends on a page closes, the other keeps the
  viewport, media, safe-area insets and touch it has in force. A time zone or locale is refused there while Mason holds one.
  The exception is geolocation: a position set in DevTools is not put back
  to Mason's when it closes, so run `setLocation` again.

## Routing

- Any `/v1/devices/{id}/…` or `/v1/leases/{lid}/…` route goes to the hub its
  suffix names.
- `GET /v1/devices` and `GET /v1/leases` ask every linked peer in parallel
  (3 s each; answers cached for 2 s) and merge; a peer that does not answer,
  or a known hub whose link is down, is listed under `unreachable`
  (`device list` prints it on stderr). `?scope=local` lists the entry hub
  only.
- A linked peer whose device listing fails is listed from its last good one, up
  to 10 minutes old, instead: its devices carry `"stale": true`, and `stale`
  names the hub, the error and `listedAt`. When its link drops, the peer is
  `unreachable` at once. A stale device can be leased as any other: the hub it
  is attached to grants the lease or refuses it. The last good listing is the
  newest the same caller was given, with the same filters or none; what the
  peer lists for a lease's holder is kept for that lease alone. A caller with
  none from the last 10 minutes gets the peer as `unreachable`, as does
  everyone when the peer answers and refuses (a 4xx).
- A hub answers its own part from its last discovery, so a loaded one still
  answers in time: a listing waits at most 1 s for a newer discovery while an
  earlier one can answer. The answer is about 3 s old at the most, or about 3 s
  plus as long as the last discovery took when that is over a second. An idle
  hub discovers nothing, so after a spell without listings a peer's first one
  may be up to 10 minutes old. An unqualified id that no hub lists is looked
  for in a new discovery on every peer before it is `DEVICE_NOT_FOUND`.
- When adb, simctl, usbmuxd or devicectl (Apple TVs) fails, the devices it
  listed last stay listed for up to 10 minutes. One that gives no answer counts
  as failing: devicectl after 1.5 s, the others after 30 s. A read of usbmuxd
  that hangs is left alone, and another is tried after 5 minutes, then after
  10, up to an hour. A tool that answers with no devices is believed at once. A
  simulator or AVD last listed shut down is listed `Unknown` meanwhile, and one
  booted, stopped, created or deleted here since is not listed. `daemon.log`
  has `discovery: <tool> failed (…); listing its result from <time>` and
  `discovery: <tool> answers again` for the first three.
- `POST /v1/leases` and `POST /v1/reservations` route by their body's
  `device`, resolved as on the device
  routes. An id that neither the entry hub nor any peer lists is
  `DEVICE_NOT_FOUND` and no hub grants it (`PEER_UNAVAILABLE` when a peer did
  not answer). A `select` is tried on the
  entry hub first, then on the peers by RTT; ready devices on every hub come
  before any shut-down one is booted (`boot: true`). A hub whose devices'
  maximum window is shorter than the `ttlSec` asked is passed over; when no
  hub grants it, the answer is that owner's `USAGE` naming the maximum. Only
  `device` and `select.hub` (and a lease's `select.boot`) are rewritten on
  the way: every other key reaches the owner as the client sent it, and the
  owner's clock judges a reservation's `startAt` and `clientTime`. A
  reservation's selector boots nothing and is never routed to a cloud hub. A
  peer that predates reservations answers them "no route": by id that is
  `USAGE` "hub <hub> does not take reservations"
  (`reason: reservations-unsupported`), and a selector passes over that hub.
- **A browser selector across the mesh.** A `select` that names `features`
  or platform `web` asks the hubs by the rank (number of features) of their
  least capable match, from the device listings the hub fans out (2 s
  cache): for a lease, first the hubs with a free match, then those whose
  matches are all held (so an owner's `DEVICE_IN_USE` is the answer when
  every match is held); for a reservation, every match counts. Ties keep
  the entry hub first, then RTT. A hub whose listing shows no match is not
  asked; one whose listing failed is asked last, so a hub that does not
  answer still gives `PEER_UNAVAILABLE`, not `DEVICE_NOT_FOUND`. Only the
  hubs left after `select.hub` are listed, and none when one hub is left,
  or when the entry hub holds a free match of the least rank any match can
  have (as many features as the selector names). A features selector
  reaches each owner as platform `web`, so an owner on an older engine,
  which ignores `features`, answers not found rather than lease a phone.
- `GET /v1/events?device=<id>` streams from the device's hub (an
  unqualified id resolves as on the device routes); without
  `device` the stream merges every hub's events, each naming its device by
  qualified id. It follows the mesh: a hub that links later joins it, and
  one that restarts or relinks is subscribed again (events in between are
  not replayed). Each hub numbers its own events, so the merged stream has
  no `id:` lines and cannot be resumed: `?after=` or `Last-Event-ID` on it
  is `USAGE`. Follow one device (`?device=`) or one hub (`?scope=local`) to
  resume.
- `POST /v1/devices` (boot or create) and `GET /v1/catalog` take `hub` in the
  body or query; the CLI's `device catalog|create|start` take `--hub NAME`,
  for an Android emulator as for an iOS simulator
  (`device create --platform android --name ci-pixel --hub hub-a` makes and
  boots an AVD on hub-a's machine and answers `emulator-5554@hub-a`).
- **What runs on the owner.** Every command runs on the hub the device is
  plugged into: `setStatusBar`, `keyboardVisible`, the samplers and the AI
  checks among them, so an AI check's screenshot is taken there and judged
  with that hub's own `ai` keys ([config.md](config.md#ai)). A hub strips
  the `ai` keys from an attach it forwards, so a client's keys never reach
  another hub. An install from a URL (`installApp --url`) is downloaded by
  the owner too, which caches it by `ETag` and keeps the build, so
  `clearState` on a physical iPhone or iPad reinstalls it there.
- **Device config across the mesh.** A device's `description` and
  `capabilities` come from the hub it is plugged into and reach every hub's
  `device list`, `GET /v1/devices/{id}` and lease answers unchanged.
  The owning hub adds [the features a physical phone or tablet has by its
  kind](config.md#features-mason-adds) to `capabilities`; every other hub
  passes that on byte for byte, never re-encoded or rewritten (a hub
  qualifies the `id` and `device` fields of an answer, never anything
  inside `capabilities`).
- Uploads over 1 MiB, artifacts, screenshots, screen streams and event
  streams travel on a short-lived link of their own, so a large APK never
  delays another device's `tapOn` or the pings. At most 4 transfers run at
  once per peer: an upload, or any request with a body, counts until its body
  is sent, not while the owner works on it, so attaches with large scripts
  hold up no screenshot. Event streams, screen streams and forward connects
  (`/forwards/{fid}/connect`), which last as long as their client, do not
  count against that, so open streams never hold up a download. A hub
  that dialed in gets
  them only once a test link to its address opens; until then (a hub behind
  NAT), and for a minute after one fails, they go on the control link at
  once. Only addresses a hub has dialed are passed on to its peers. Such a
  link closes with the peer's control link, so an event stream from a hub
  that vanished (missed pongs) ends rather than staying open and silent.
- **Screen streams need a bulk link.** Continuous video on the control
  link would delay its pings and every other device's steps, so a screen
  stream never falls back to it. To a peer this hub cannot dial (behind
  NAT, not yet probed, or within a minute of a failed bulk dial), and when
  the stream's own bulk dial fails, `GET /v1/devices/{id}/stream` fails
  `PEER_UNAVAILABLE` with `details.reason: "peer-not-dialable"` and
  `details.hub`, its message saying the peer is not dialable for screen
  streams. Stream from that peer's hub directly, or give it an address
  this hub can reach (`--advertise`).
- **Forward connects need a bulk link too.** A forward's
  `POST …/forwards/{fid}/connect` is sent to the owner at once with no
  read-ahead of its body, full duplex, and its answer is flushed after
  every read, so each byte a device or a lessee sends reaches the other
  side without waiting for more. Like a screen stream it never falls back
  to the control link: to a peer this hub cannot dial it is
  `PEER_UNAVAILABLE` with `details.reason: "peer-not-dialable"`.
- If the owner's link is down, the request fails `PEER_UNAVAILABLE` (503,
  exit 3) with `details.hub`; so does one in flight when its link drops.
  Clients retry it with the same request id, so it runs at most once.

## Security

- The entry hub authenticates the client and forwards the request with the
  mesh's client token and the client's address as the **principal**: the
  owner's checks, leases and log name the real client (`… via hub hub-b`).
- Every request through a peer link is remote on the owner, and so is every
  TCP request on a hub, loopback included: `runShell` (unless
  `--allow-remote-shell`), host paths, `?cwd=`, web attaches and Appium
  attaches (`driver: appium`, `appiumUrl`, `extra.capsFile`) are
  `FORBIDDEN`, and so is `POST /v1/shutdown`: a hub is stopped only from
  its own machine (`hub stop`). Only the hub's unix socket is local.
- Sessions import none of the hub's environment except `--pass-env` names,
  and neither does an attach's start URL: `${NAME}` in `appId` or `url`
  reads the attach's `env` and the `--pass-env` names, and a name only the
  hub's environment holds expands to nothing. A browser device's start URL
  is checked as it expands, so `appId: ${BASE_URL}` with `env: {BASE_URL:
  https://…}` attaches. A remote caller's browser start URL takes plain
  `${NAME}` references only: the hub substitutes them without running any
  JavaScript, hands the browser exactly the URL it checked, and refuses
  (`FORBIDDEN`) any other `${…}`, such as `${BASE_URL || '…'}`, and a value
  that holds a `${`.
  Targeted clients send their `-e`/`--env-file` values (CLI) and `env` (JS),
  but not their own shell environment — the one difference from local use.
- A remote caller without shell permission (`--allow-remote-shell`, or
  Mason's `testDevices.shell`) gets a session whose JavaScript `http`
  (`http.get`, `http.post`, `http.request`…) refuses the addresses a
  browser device refuses ([Loopback and LAN reach](#browser-devices)): the
  hub's loopback, its own interface addresses, link-local, the cloud
  metadata addresses and the listed phones' addresses. The check is on the address each connection dials,
  so a name that resolves to one, and a redirect to one, fail too, and the
  request goes to the site directly, through no proxy. It holds in
  `/eval`, `evalScript`, `runScript`, `${…}` in any step field and the
  attach's own `${…}`, on phones and browser devices alike. So session
  JavaScript reaches no phone's WebDriverAgent or UIAutomator port, no
  browser's DevTools port and no instance's metadata credentials. A
  lessee does reach WebDriverAgent, UIAutomator and a browser's DevTools
  on its own leased device, through a
  [forward toward it](#port-forwarding-masons-engine), and on no other. A local
  caller, and a remote one allowed `runShell` (which reaches the host
  anyway), keep `http` unrestricted.
- Use `maestro-d-hub devices` on the owner to list or change its configured
  devices. The hub refuses config requests over TCP and peer links. Removing
  a device by hand makes it private while preserving access for its current
  lease holder. A forced CLI removal ends its lease and reservations.
- On a LAN plain HTTP is accepted. Across the internet run with
  `--tls-cert/--tls-key` (or behind a TLS proxy) and dial `https://` peers.
- A hub that serves TLS, or has `--peer-ca`, dials peers only over TLS, so
  the peer token and the client token it forwards never cross the network
  in clear. It dials every address as `https://`: an mDNS answer that says
  `tls=0`, an address from a peer's list, a dialed-in peer's address (for
  bulk links), and a `--peer` given as `HOST[:PORT]` or `http://`. It logs
  each plain address it upgrades (`… is a plain address; dialing
  https://…`). A peer that serves only plain HTTP then fails its TLS
  handshake and never links; give it `--tls-cert/--tls-key` too.

## A launchd service (macOS)

```sh
maestro-d-hub service install --name hub-a --token-file ~/.maestro-d/hub-token --peer-token-file ~/.maestro-d/peer-token
maestro-d-hub service status
maestro-d-hub service uninstall [--purge]
```

- `install` takes `hub start`'s flags and installs a per-user LaunchAgent,
  `~/Library/LaunchAgents/app.edge.maestro-d.hub.plist` — an agent, not a
  system daemon, because simulators and WebDriverAgent need your GUI session
  (WebDriverAgent's first build signs with your login keychain, which a hub
  started over SSH cannot use). A nondefault home gets its own service label
  with the home directory name and a hash of its path.
  It runs `hub start --foreground` with `RunAtLoad` and
  `KeepAlive {SuccessfulExit: false}`: it starts at login and restarts after a
  crash, but not after a clean `hub stop`. Every launch is a hub launch, so it
  browses again.
- The tokens never go into the plist: they are written to
  `<home>/hub/secrets/token` and `peer-token` (mode 0600, `<home>` is
  `$MAESTRO_D_HOME`, else `~/.maestro-d`), and the plist passes
  `--token-file`/`--peer-token-file`. launchd starts with a bare environment,
  so `PATH`, `MAESTRO_D_HOME`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`,
  `DEVELOPER_DIR` and `MAESTRO_TEAM_ID` are recorded when set. The hub's
  output goes to its `daemon.log`.
- While it is installed, `hub start` starts it with `launchctl kickstart` and
  `hub stop` stops it cleanly, so there is never a second hub process.
- `uninstall` boots the agent out (stopping the hub) and deletes the plist;
  `--purge` also deletes the secrets.
- macOS's Local Network privacy applies to a hub launchd starts: until the
  Mac's user allows `maestro-d` in System Settings › Privacy & Security ›
  Local Network, its dials to other hubs fail with "no route to host". It
  still accepts links, so give the other hub a `--peer` to this one instead.

### Linux: a systemd user unit

The service command is macOS-only. On Linux, run `hub start --foreground`
under any supervisor; a Linux hub shares Android devices only.

```ini
# ~/.config/systemd/user/maestro-d-hub.service
[Unit]
Description=maestro-d hub
After=network-online.target

[Service]
ExecStart=%h/.maestro-d/bin/maestro-d-hub start --foreground --name hub-l \
  --token-file %h/.maestro-d/hub-token --peer-token-file %h/.maestro-d/peer-token
Environment=ANDROID_HOME=%h/Android/Sdk
Restart=on-failure

[Install]
WantedBy=default.target
```

`systemctl --user enable --now maestro-d-hub`. `Restart=on-failure` matches
launchd's behaviour: a clean `hub stop` stays stopped.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `hub start` exits 5 with `HUB_NAME_TAKEN` | The `--peer` it dialed has that name: pick another `--name`. (A name another live link holds is retried, not fatal: a second hub of that name keeps dialing and logs `not linking`) |
| `hub start` exits 2, "missing or wrong peer token" | The hubs' peer tokens differ |
| `hub status` shows no peers on a LAN | mDNS is blocked (a firewall, a VPN, a container network): use `--peer` |
| A peer shows `down` | It hangs, exited, or the network dropped; its devices are listed under `unreachable` and their requests fail `PEER_UNAVAILABLE` until it is back (the dialing side redials) |
| `device list` prints `stale: hub <hub> (listed … ago; no answer within 3s)` | The hub is linked but too busy to answer. Its devices are those of its last good listing, for up to 10 minutes |
| Forwarded requests fail 401 | The hubs' client tokens differ |
| The default name is odd | A hub's default name is the short host name, lowercased; anything outside `a-z0-9-` becomes `-`. Give `--name` |
| The service's hub cannot reach LAN peers ("no route to host") while the same hub started from a terminal can | macOS Local Network privacy: allow maestro-d under System Settings › Privacy & Security › Local Network |
| A hub that stopped minutes ago is still found and dialed | The system's mDNS cache keeps its record for a while; the dialer retries quietly until that hub is back, and it does no harm |
| Hub restarted by launchd keeps failing | Read `<home>/run/hub/daemon.log`; launchd throttles restarts to one per 10 s |
