# REST API

The daemon is an HTTP server. The CLI and the JavaScript library are clients
of it; anything that can speak HTTP can drive a device the same way.

## Reaching the daemon

| transport | when | how |
| --- | --- | --- |
| unix socket | always | `~/.maestro-d/run/<name>/daemon.sock` (`$MAESTRO_D_HOME` overrides the root) |
| TCP | daemon started with `--http ADDR` | `http://ADDR`, with `Authorization: Bearer <token>` when `--token` was given |
| TCP + TLS | `serve --http ADDR --tls-cert F --tls-key F` | `https://ADDR`; a self-signed certificate needs its trust root on the client (`--ca`, `ca`) |
| hub | `hub start --listen ADDR --token T` (default `:7433`, every interface) | `http(s)://ADDR` with the bearer token; devices are [leased](#leases-hubs) |

```sh
maestro-d start --daemon api --http 127.0.0.1:7788 --token s3cret
curl -s --unix-socket ~/.maestro-d/run/api/daemon.sock http://d/v1/status
curl -s -H 'Authorization: Bearer s3cret' http://127.0.0.1:7788/v1/status
```

The examples below assume `D=http://127.0.0.1:7788` and `H='Authorization: Bearer s3cret'`.

Three headers matter:

- `X-Maestro-Api-Version: 1` — optional on requests; a mismatch is refused
  with `DAEMON_UNAVAILABLE`. Every response carries it.
- `X-Maestro-Client-Machine: <host name>` — the caller's computer, which
  `location` in device listings is relative to; the CLI, the Go client and
  the JavaScript library always send it.
- `Authorization: Bearer <token>` — required on TCP when the daemon has a
  token; never checked on the unix socket (file permissions do that).
  A missing or wrong token is `401` with a `USAGE` body. A daemon whose
  `--http` address reaches beyond loopback (`0.0.0.0:7433`, a LAN address)
  refuses to start without `--token`.
- `X-Maestro-Request-Id: <uuid>` — optional; see
  [Request ids and retries](#request-ids-and-retries).
- `X-Maestro-Lease: <lease id>` — on a hub, required on every route that
  drives a device; see [Leases](#leases-hubs).

Every request resets the idle timer.

## Conventions

- Request bodies are JSON. Responses are JSON except `GET …/screenshot`
  (PNG) and `GET …/hierarchy?format=raw`.
- Every JSON response is an **envelope**: `{"ok": true, "exitCode": 0, …}`
  on success, and on failure

  ```json
  {
    "ok": false,
    "exitCode": 1,
    "error": {
      "code": "COMMAND_FAILED",
      "message": "Element not found: text=\"Nope\" (timeout 2000ms)",
      "step": "assertVisible: text=\"Nope\"",
      "details": { "reportDir": "…", "screenshot": "assets/flow-000/cmd-004-after.png" }
    }
  }
  ```

  `exitCode` is what the CLI would exit with; the HTTP status follows the
  code (table below). `step`, `details` and `details.*` are present when
  known.
- A device is addressed by the id `GET /v1/devices` reports: the Android
  serial, the iOS UDID, a simulator UDID, or any string for the mock
  platform.
- Steps on one device run one at a time. A request that arrives while
  another step is running waits for its turn; `?wait=false` makes it fail
  at once with `BUSY` (409) instead.
- Closing the connection mid-step cancels the step on the device
  (`INTERRUPTED`, 499 if the response can still be written). A TCP request
  that carries a request id is the exception: it keeps running for 10 s so
  a retry can collect its outcome, and is cancelled only if none arrives.

## Remote callers

The daemon decides for **each request** whether its sender may reach the
host it runs on, not by who attached the session:

- The unix socket is always local.
- On `serve --http`, a TCP request from a loopback address is local, as
  before, and one from any other address is **remote**. (On a hub, from
  `hub start`, every TCP request is remote, loopback included.)

A remote caller drives devices but not the host. These are refused with
`FORBIDDEN` (403, exit 2), with the step and field in `details`:

- `runShell`, at the top level or nested in `runFlow`/`retry`/`repeat`
  commands, a `/steps` list or an inline flow. The call stops at that step.
- A path on the host in a step: `addMedia` files, `runScript` file (a value
  ending in `.js`; other values are inline JavaScript and run), `uploadFile`
  path(s), `runWebViewScript`/`runBrowserScript` file, `addInitScript` file, `loadAuthState`,
  `assertWithAI` reference, and the `runFlow`/`retry` file — whether absolute, relative, or built
  from a `${VAR}`, and whether in a one-shot or inside a bundled flow (a
  `..` that leaves the bundle counts). Nothing on the host is read. Upload the file instead
  ([blobs](#blobs-uploaded-files)) and name it
  `blob:sha256:<hex>/<basename>`; the daemon gives the step its own copy,
  with that basename and extension. A ref whose hash is not 64 lowercase
  hex digits, or whose basename is not a plain file name, is `FORBIDDEN`
  before any file is opened. A flow file goes as a
  [flow bundle](#flow-bundles) instead: `bundle:sha256:<manifest>/<root>`
  in `runFlow`'s `file` or `else`, or `retry`'s `file`.
- An output path that is absolute or contains `..` (`takeScreenshot`,
  `saveAuthState`). A relative one is written under the session's report
  directory, in `outputs/<path>` (`takeScreenshot` adds `.png` when it has
  no extension), and the result lists it in [`outputs`](#outputs). Inside a
  bundle the path is taken relative to the bundle root from the step's own
  flow directory: `takeScreenshot: x` in `sub/open.yaml` is `outputs/sub/x.png`.
  `startRecording`'s path is a recording name and passes through: on a
  device with screen capture its directory is dropped and the file is
  written to `recordings/` in the report ([streaming.md](streaming.md#recording)).
- `assertScreenshot`'s reference: a `blob:` ref is compared; a relative
  path that names no uploaded file is a **baseline**, written to
  `outputs/<path>` (`.png` added) as a local first run writes it beside the
  flow; an absolute host path is `FORBIDDEN`. On a mismatch the diff image
  is written to `outputs/`, named after the caller's reference —
  `outputs/<first 8 hex of the ref's sha256>/<basename>_diff.png` for a
  `blob:` ref — and listed in `outputs`; the failure message names that
  output, not a path on the daemon's host.
- `?cwd=` on a command, `cwd` in a `/steps` or `/flows` body, and `file` in
  a `/flows` body: send the flow as a `bundle` (or its `yaml`) instead.
- A [flow bundle](#flow-bundles) manifest with a name or hash that could
  leave its directory.
- An attach with `platform: web` (or a browser driver), `outputDir`,
  `flowDir`, `extra.userDataDir`, `extra.browser` or `extra.browserArgs`, or an `appFile` or
  a `file` of `extra.initScripts` that is a host path rather than an uploaded `blob:` ref.
- An Appium attach: `driver: appium` (any case), `appiumUrl`, or any
  `extra.capsFile`, even a `blob:` ref. Appium capabilities can name host
  files and programs (`appium:app`, `appium:chromedriverExecutable`), and
  `appiumUrl` would open sessions to any address the daemon can reach. A
  unix-socket caller attaches with Appium as before.

A daemon listening beyond loopback also keeps its own environment to
itself: sessions import none of its variables (so `${HOME}`, `GET …/vars`,
`eval` and scripts see only what callers set), except the names listed with
`serve --pass-env NAME`. A unix-socket-only or loopback-only daemon imports
its environment as before.

### Outputs

A step, batch or flow result carries `outputs`, the files its output
fields wrote, as paths under the report directory (`outputs/<path>`),
nested steps and subflows included. Fetch each with
[`GET …/artifacts/{path}`](#get-v1devicesidartifactspath). It is present
for a remote caller, and for any caller that sends
`X-Maestro-Client-Outputs: 1`: a client that names its own output files
(the CLI with `--target-hub`, the JavaScript library on a hub) sends it, so
its relative output paths go to `outputs/` even when it reaches the daemon
over loopback. A local call without it writes where it always has and has
no `outputs`.

The CLI and the JavaScript library, when they target another machine,
never send their own output path: they send
`<first 8 hex of sha256(caller path)>/<basename>`, then fetch the result's
`outputs` back to the caller's path (relative to their own working
directory, or absolute). `takeScreenshot --path name` writes `name.png` on
the client, as a local run would. For a [bundle](#flow-bundles) they fetch
each `outputs/<path>` to `<path>` under the bundle's directory on the
client (its files' common directory), where a local run writes it.

## Request ids and retries

`POST …/commands/{name}`, `…/steps`, `…/flows` and `…/apps` may carry
`X-Maestro-Request-Id`. The daemon keeps each device's last 256 outcomes
by id for 10 minutes: a repeat of an id that is still running waits for
that run's outcome, and a repeat of a finished one is answered from the
cache (with `X-Maestro-Replayed: true`), so a retried `inputText` never
types twice.

The answers kept for all devices together take at most 64 MB. Past that the
oldest over 64 KB are let go first. A repeat of an id whose answer was let go
is `INTERRUPTED` with `details.requestId` and `X-Maestro-Replayed: true`: **the
request ran**, only its answer is gone, and it is not run again. Look at the
device before sending it under a new id, or a tap happens twice. A
`getNetworkLog` or a `waitForHeldRequest`, which change nothing, is run again
instead.

The CLI and the JavaScript library send a fresh id on each of these calls
over TCP and, after a reset or refused connection, `PEER_UNAVAILABLE`, or
a 502/504 from a gateway (not the daemon's own `DEVICE_ERROR`), retry it
up to 3 times with the same id, waiting 0.5 s, 1 s and 2 s. Reads and
attaches are retried the same way.

## Errors

| `error.code` | HTTP | `exitCode` | when |
| --- | --- | --- | --- |
| `COMMAND_FAILED` | 422 | 1 | the step ran and failed: element not found, assertion false, timeout, script threw |
| `USAGE` | 400 | 2 | unknown command or route ([below](#a-call-the-daemon-does-not-have)), bad JSON, bad field, unparsable YAML, bad token |
| `DEVICE_NOT_ATTACHED` | 404 | 2 | the device has no driver open; attach first |
| `DAEMON_UNAVAILABLE` | 503 | 3 | API version mismatch; daemon shutting down |
| `DEVICE_ERROR` | 502 | 4 | the driver failed: device disconnected, WDA/UIAutomator2 died, boot or shutdown failed |
| `DEVICE_NOT_FOUND` | 404 | 4 | no such device id |
| `INTERNAL` | 500 | 4 | a daemon bug (a panic is caught and reported here) |
| `CAPTURE_UNAVAILABLE` | 503 | 4 | `GET …/stream`: the device has no screen capture, it failed, or it sent no frames within 10 s; `details.reason` names why ([streaming](streaming.md#errors)) |
| `UNSUPPORTED` | 501 | 2 | this host or device cannot do it: `setTrafficShape`/`resetTrafficShape` on a device with no traffic shaper configured on its host ([network](network.md)), airplane mode on iOS, or a [pointer or key held between commands](#a-pointer-or-a-key-held-between-commands) anywhere but the browser |
| `BUSY` | 409 | 5 | `?wait=false` and the device is running another step |
| `DEVICE_IN_USE` | 409 | 5 | another daemon holds the device, or (hub) another client's lease does; `details` name the owner or the holder and `expiresAt` |
| `DEVICE_EXTERNAL` | 409 | 5 | `DELETE` on a device the daemon did not boot, or `?delete=true` on one maestro-d did not create (use `force`) |
| `INTERRUPTED` | 499 | 130 | the request was cancelled mid-step; or, with `X-Maestro-Replayed: true`, it ran and its answer was [not kept](#request-ids-and-retries) |
| `FORBIDDEN` | 403 | 2 | a [remote caller](#remote-callers) asked for the host: `runShell`, a host path, `cwd`, a web attach, or to stop a hub |
| `PEER_UNAVAILABLE` | 503 | 3 | hub mesh: the hub that owns the device is not linked, or its link dropped mid-request (`details.hub`); clients retry it |
| `HUB_NAME_TAKEN` | 409 | 5 | hub mesh: a joining hub's name is the receiver's own, or one already linked from another address |
| `HUB_VERSION` | 409 | 5 | hub mesh: a joining hub speaks another API version |
| `LEASE_REQUIRED` | 409 | 5 | hub: a request that drives a device without its `X-Maestro-Lease` (or with another device's lease); the message names `maestro-d lease --device <id>` and `md.lease()`, `details.hint` the command |
| `LEASE_EXPIRED` | 409 | 5 | hub: the request's lease has expired or was released |
| `LEASE_NOT_STARTED` | 409 | 5 | hub: the request's lease is a [reservation](#post-v1reservations) whose window has not started; `details.startsAt` says when it does, and clients keep the lease |
| `CAPABILITY_UNAVAILABLE` | 501 | 2 | Mason's engine: the device, or its node, cannot do what the lease or request requires: "<device> cannot forward ports: cloud device", "<device>'s node runs a Mason without port forwarding", "<device> cannot forward ports: no known address", "<device> cannot forward to localabstract: iOS simulator", "nothing in <simulator> listens on port 8080", "<device>'s node runs a Mason without forwarding toward the device", or a [forward route](#forwards-masons-engine) under a lease not granted with `require: ["portForward"]` |
| `FORWARD_LIMIT` | 409 | 5 | Mason's engine: the lease already holds 6 forwards on the device ("<device> already has 6 forwards on this lease") |
| `NO_FORWARD_PORT` | 503 | 3 | Mason's engine: the node's `--forward-ports` range has no free port |
| `HOLDER_ENDED` | 410 | 5 | Mason's engine: a lease asked for under a [holder session](cli.md#an-agents-holder-session-mason-session) that has ended (`details.holderId`); start a new one |

### A call the daemon does not have

`no route for POST /v1/example` or `unknown command "example"`, and the start
of both never changes. Mason's engine names the versions after it:

```text
no route for POST /v1/example (this node runs Mason 2.18.0; the client is mason 2.11.1)
```

The client is named when it sent its version (`X-Mason-Cli-Version`). In a
Mason mesh, a node on Mason 2.17 or earlier names none, so the node that
relays the call adds it: `(node worker runs Mason 2.13.2; the client is mason
2.18.0)`. maestro-d names no version.

### Codes of a hub

`PEER_UNAVAILABLE`, `HUB_NAME_TAKEN` and `HUB_VERSION` come from the hub
mesh ([below](#the-hub-mesh)); the three lease codes come from a hub. A
`serve` daemon answers with none of them. `CAPABILITY_UNAVAILABLE`,
`FORWARD_LIMIT` and `NO_FORWARD_PORT` come from port forwarding, which a
hub has too: Mason's engine and `maestro-d-hub` share it.

Every error answer also carries its code in the header
`X-Maestro-Error-Code: <code>`, and a hub relaying a peer's answer passes
it on. An answer without a body, a `HEAD`'s, has only the header to tell
its code: `LEASE_REQUIRED`, `LEASE_EXPIRED`, `DEVICE_IN_USE` and `BUSY`
are all `409`, and `PEER_UNAVAILABLE`, `DAEMON_UNAVAILABLE` and
`CAPTURE_UNAVAILABLE` all `503`.
The CLI and the JavaScript library read the header when there is no body,
so a `HEAD` refused `LEASE_EXPIRED` drops the lease from `leases.json` as
any other request does. A client falls back on the status alone only when
the header is missing (a proxy's own error page).

A failed step with `optional: true` is *not* an error: `200`, `ok: true`,
and `error` filled in for inspection.

## Daemon

### `GET /v1/status`

```sh
curl -s -H "$H" $D/v1/status
```

```json
{
  "ok": true, "exitCode": 0,
  "daemon": {
    "name": "api", "pid": 41234, "apiVersion": "1", "version": "0.1.0",
    "socketPath": "/Users/me/.maestro-d/run/api/daemon.sock",
    "httpAddr": "127.0.0.1:7788", "startedAt": "2026-09-10T10:00:00Z",
    "runDir": "/Users/me/.maestro-d/run/api",
    "reportsDir": "/Users/me/.maestro-d/run/api/reports",
    "idleTimeout": 1800,
    "tls": false,
    "hub": "lab-mac"
  },
  "devices": [ … as GET /v1/devices, only the ones this daemon has attached or booted … ],
  "idleShutdownAt": "2026-09-10T10:30:00Z",
  "cloud": [ { "provider": "devicefarm", "maxDevices": 2, "held": 1 } ]
}
```

`cloud` lists the cloud providers the daemon launches devices on
([Cloud devices](cloud.md)): on a hub every provider it was started with
(`--devicefarm`) and its `--cloud-max-devices` as `maxDevices`; on a plain
daemon the providers it has used since it started. `held` is how many of
the provider's devices it holds now.

`daemon.hub` is the hub's name, present only on a hub (`hub start`):
clients use it to know the daemon leases its devices. The name is the
host's short name, lowercased.

The only route that still answers while the daemon is shutting down. It
runs no device discovery (adb, simctl), so it answers quickly and clients
use it as their liveness check.

### `POST /v1/shutdown`

The local daemon detaches devices, shuts down the simulators and emulators
it booted, and exits. On the hub, this route accepts Unix socket requests.
TCP callers and forwarded requests receive `FORBIDDEN`. The default
preserves active leases, reservations and devices booted for a live lease.
`POST /v1/shutdown?endLeases=true` also ends active leases. The hub
acknowledges the request before the process exits.

### `GET /v1/events` — server-sent events

```sh
curl -sN -H "$H" "$D/v1/events?device=FAKEPIXEL0002"
```

```
id: 17
event: step
data: {"seq":17,"time":"2026-09-10T10:01:02Z","type":"step","device":"FAKEPIXEL0002","step":"tapOn: text=\"Login\"","passed":true,"durationMs":312}

id: 18
event: device.detached
data: {"seq":18,"time":"…","type":"device.detached","device":"FAKEPIXEL0002"}
```

| query / header | |
| --- | --- |
| `?device=ID` | only that device's events (daemon-wide events such as `daemon.shutdown` have no device and are filtered out too) |
| `?after=SEQ` or `Last-Event-ID: SEQ` | replay buffered events with `seq > SEQ` first — reconnecting clients miss nothing that is still in the ring buffer. Not on a hub's merged stream (no `device`, no `scope=local`): that is `USAGE`, see [The hub mesh](#the-hub-mesh) |

Event types: `step` (`step`, `passed`, `durationMs`, `error`, `depth` for
nested steps), `device.attached`, `device.detached`, `device.booted`,
`device.stopped`, `device.created` and `device.deleted` (`message` the
name), `app.installed` and `app.uninstalled` (`message` the app id),
`device.allocating` (a cloud launch: `message` is the provider session's
state, such as `PENDING_CONCURRENCY`), `device.released` (a cloud device's
session ended: `message` is the reason — `idle`, `session-limit`,
`deleted`, `stopped`, `daemon-exit`, `lease-end`, `orphaned`,
`launch-failed`, `credentials-removed` or `retried` — `deviceMinutes` the
time it used, and `cloud` its session: provider, account, ref, platform,
start, with `releasePending: true` when the stop failed and a `retried` one
follows), `session.abandoned` (a cloud session a launch gave up before its
device existed, such as a busy candidate: `cloud` and `deviceMinutes` as on
`device.released`, but no device ends, since the launch may still create
that device id), `device.ended` (the provider ended a
cloud session: `message` the reason), `device.capture` (a device with screen capture: `message`
is `capturing`, `unavailable` or `lost`, `error` the reason; an on-demand
capture stopping when nobody watches is not published), `daemon.shutdown`,
and on a hub `lease.scheduled` (a reservation was granted),
`lease.granted` (a lease was granted, or a reservation started),
`lease.released` and `lease.expired` (`message` names the holder;
`leaseStarted` is `true` when the lease had begun, absent for a reservation
that never did).
`lease.expired` is a lease whose window ran out; every other end of a lease
is `lease.released`: a release, its device stopped or deleted, the attach in
its `POST /v1/leases` failing, an explicit shutdown with `endLeases=true`, or a reservation cancelled or
its device deleted. `message` carries free text where
there is any. The stream never ends on its own; close the connection to
stop.

## Devices

### `GET /v1/devices[?location=…&provider=…&platform=…&kind=…&name=…&osVersionMin=…&osVersionMax=…&available=true]`

Everything the host can see — connected devices, simulators (booted or
not), emulator AVDs — merged with what this and other daemons hold, plus
the cloud devices it holds ([Cloud devices](cloud.md)). Every entry says
where it is relative to the caller's computer in `location`.

```json
{
  "ok": true, "exitCode": 0,
  "devices": [
    { "id": "FAKEPIXEL0002", "platform": "android", "kind": "device", "name": "Lab Pixel", "model": "Pixel 7", "osVersion": "15", "state": "device", "ready": true, "attached": true, "attachedAt": "…", "appId": "co.edgesecure.app", "driver": "uiautomator2", "reportDir": "…/reports/FAKEPIXEL0002/20260910-100000" },
    { "id": "FAKE-SIM-UDID-0001", "platform": "ios", "kind": "simulator", "name": "iPhone 13 Pro", "model": "iPhone14,2", "osVersion": "26.0", "state": "Shutdown", "ready": false, "attached": false },
    { "id": "FAKE-IOS-UDID-0001", "platform": "ios", "kind": "device", "name": "iPhone", "model": "iPhone15,4", "osVersion": "26.1", "ready": true, "attached": false, "owner": "other-daemon" },
    { "id": "emulator-5554", "platform": "android", "kind": "emulator", "name": "Pixel_8_API_35", "model": "sdk_gphone64_arm64", "osVersion": "15", "state": "device", "ready": true, "attached": false },
    { "id": "avd:ci-pixel", "platform": "android", "kind": "emulator", "name": "ci-pixel", "state": "Shutdown", "ready": false, "attached": false, "createdBy": "maestro-d" },
    { "id": "00000000000000000000000000000000000000a1", "platform": "ios", "kind": "tv", "name": "Lab TV", "model": "AppleTV14,1", "osVersion": "26.3", "state": "connected", "ready": true, "attached": false }
  ]
}
```

`name`, `model` and `osVersion` describe the hardware. An Android phone's
`name` is its user-set device name, or its model when it has none; `model` is
`ro.product.model` and `osVersion` is `ro.build.version.release`, read once
per adb connection (a phone that has not finished booting lists its model as
its name until a read 30 s later finds its user-set name). An iOS device's or Apple TV's `model` is its product type
(`iPhone14,2`), and a simulator's is its device type's model identifier. A
device that is offline or unauthorized lists without them, and so does every
device of a hub running an older maestro-d.

A running emulator's `name` is its AVD name. An AVD that is not running is
listed once, as `avd:<name>`; booting it returns the emulator's serial.

| field | |
| --- | --- |
| `ready` | booted / online, so it can be attached; on a hub, false while the phone's `prep.state` is not `ready` |
| `attached`, `attachedAt`, `appId`, `appVersion`, `appBuild`, `driver`, `reportDir` | this daemon's attachment; `appVersion` and `appBuild` are what the driver read from the installed app |
| `attachReused` | on an attach response, true when the existing driver kept its original attach options |
| `busy` | a step is running on it right now |
| `bootedBy`, `bootedAt` | the daemon that booted it (it will shut it down at exit) |
| `owner` | another daemon has it attached — attaching here fails with `DEVICE_IN_USE` |
| `createdBy` | `"maestro-d"` when `POST /v1/devices` with `create` made it (recorded in `<home>/created.json`) |
| `lease` | hub only: `{holder, description?, startsAt, expiresAt}` while the device is leased |
| `reservations` | hub only: the device's [reservations](#post-v1reservations) that have not started, by start: `[{holder, description?, startsAt, expiresAt}]`, never their lease ids |
| `description` | Free text the device's host gives it in its [config.json](config.md); omitted when it has none |
| `capabilities` | The JSON value the device's host gives it in its [config.json](config.md) (`hubDevices[].capabilities`), as written but for the [features added](config.md#features-mason-adds) to a physical phone or tablet, the same through every hub of the mesh and in lease answers. Omitted when it has none |
| `trafficShaping` | `true` when the device can be shaped now: its host has both traffic-shaping calls configured for it in its [config.json](config.md) ([network](network.md)), and, when those calls carry `needsAddress` (a Mason UDM conditioner's), the phone has a Wi-Fi `address` and is neither `preparing` nor `failed`; omitted otherwise |
| `trafficShapingReason` | for calls with `needsAddress` that cannot shape the phone now, why: `preparing (<step>)`, `not ready: <reason>`, or the phone's reason for having no address (`no Wi-Fi IPv4 address; join the test network`; `no Wi-Fi IPv4 address read yet` when it has none); omitted otherwise |
| `portForward` | Mason's engine: `true` when the device's node can open a forward listener the device reaches: a physical Android phone or iPhone with a known Wi-Fi `address.ipv4` (an iPhone has one only when its node has `engine.wda`), a simulator or emulator on the node, or a browser on the node. Omitted when false. A top-level field, never under `capabilities` ([Forwards](#forwards-masons-engine)) |
| `portForwardReason` | Mason's engine, when `portForward` is false: `cloud device`, `TV`, `computer device` or `no known address`; omitted otherwise |
| `forwardTargets` | Mason's engine: the kinds of target a [forward toward the device](#forwards-masons-engine) may name: `["tcp", "localabstract"]` on Android, `["tcp"]` on an iPhone, iPad or iOS simulator, `["devtools"]` on a browser. It depends on the kind of device alone, so a phone with no known address lists them beside `portForward` false. Omitted when there are none |
| `forwardTargetsReason` | Mason's engine, when `forwardTargets` is omitted: `cloud device`, `TV` or `computer device` |
| `available` | hub only: `true` for a ready device that is neither leased nor attached (for a lease here, or by another daemon; a session no lease owns is detached by the next grant), nor still being released after its lease ended |
| `maxSec` | hub only: the longest lease window the device takes (`--lease-max`; default 28800, 8 hours) |
| `available` | on a plain daemon: `true` for a ready device that is attached by no daemon (an AVD that is not running is never available) |
| `machine` | the machine the device is attached to: its host name (`os.Hostname()`). For a cloud device, the machine whose daemon or hub holds its session |
| `stale` | hub only: `true` for a device of a hub that did not answer, listed from its last good listing; omitted otherwise |
| `addresses` | hub only: the owning hub's `--advertise` address (when set) followed by the machine's non-loopback IPs, carried through the mesh |
| `location` | `local` (attached to or running on the caller's computer), `mesh` (on another computer in the hub mesh, named by `machine`) or `cloud` (held by a cloud provider) |
| `provider` | the cloud provider of a cloud device (`devicefarm`); absent otherwise |

**Location.** A device with a `provider` is `cloud`. Any other device is
`local` when its `machine` is the caller's machine and `mesh` otherwise;
names compare case-insensitively, ignoring a trailing `.local`. The
caller's machine is the `X-Maestro-Client-Machine` request header, which
the CLI, the Go client and the JavaScript library always send (their host
name). Without the header, a request over the unix socket or from a
loopback address is on the daemon's own machine, and a TCP request from
elsewhere is from an unknown machine, which sees every non-cloud device as
`mesh`. On a hub the entry hub computes `location` once it has merged the
peers' lists, so it is relative to the client wherever the device is.

**Filters.** Each applies to every entry, cloud devices included:

| query | keeps |
| --- | --- |
| `location` | a comma list of `local`, `mesh`, `cloud` |
| `provider` | the cloud provider's devices |
| `platform` | `android`, `ios`, `web`, `mock` |
| `kind` | `device`, `emulator`, `simulator`, `tv`, `cloud` |
| `name` | a case-insensitive Go regular expression, matched against `name` and `id` |
| `osVersionMin`, `osVersionMax` | the OS version range, inclusive. Versions compare as numbers, component by component, a missing component counting as 0; `osVersionMax` compares at its own precision, so `17` admits `17.5` and `17.2` does not admit `17.4`. A device with no `osVersion` fails either bound |
| `available` | `true`: devices a lease or attach could take now |

An unknown location word, an invalid regular expression or a version that
is not digits and dots is `USAGE`. On a hub the peers get every filter but
`location`, which the entry hub applies after computing it.

On a hub, ids are qualified (`<localId>@<hub>`, with `hub` and `localId`)
and the list covers every hub of the mesh, with `unreachable` naming a hub
that did not answer, and `stale` one listed from its last good answer; see
[The hub mesh](#the-hub-mesh).

**How old the answer is.** The devices come from the last discovery (adb,
simctl, usbmuxd, devicectl), kept in memory; leases, attachments, browsers and
the config are read for each request. A discovery under 2 s old answers at
once. After that a request starts the next one, or joins the one running, and
waits for it up to 1 s before it answers with the last. So the list is at most
about 3 s old while a discovery takes under a second, and otherwise about 3 s
plus as long as the last one took. The first request, one after a spell of 10 s
without a discovery, and one after this daemon or hub booted, stopped, created
or deleted a device, waits for a new one. A request with `?scope=local`, as a
mesh peer sends, waits 1 s for that one too when there is an earlier discovery,
up to 10 minutes old, to answer with. With `?platform=android` or `ios` only
that platform's tools run, so neither waits for the other's. `Cache-Control:
no-cache` always waits for a discovery that starts after the request, on the
hub that is asked: its peers answer from their own last one.

Remote callers see the configured shared devices and cloud devices the hub
launched for a lease. After a hand edit removes a device, its holder can
continue using it with its lease credential until expiry. Other remote
callers see `DEVICE_NOT_FOUND`. The Unix socket also sees private devices.

### Hub device configuration

These routes use the hub's Unix socket. Every TCP and mesh request returns
403 `FORBIDDEN`, including a loopback request carrying a client or peer token.

| Request | Result |
| --- | --- |
| `GET /v1/config/devices` | 200 with `{ok, path, configError?, devices}`. Each configured row has `id`, optional `description`, `listed`, `trafficShaping` (and `trafficShapingReason`, as a device listing has them; `not connected` for a `needsAddress` device that is not listed and has no address kept) and any current lease or reservations. Only shaping availability is exposed. |
| `PUT /v1/config/devices/{id}` | Send `{}` to share a device, or `{"description":"Rack 2"}` to set its description. Omission keeps the old description and an empty string clears it. Returns `{ok, device}` with 201 for a new entry or 200 for an update. |
| `DELETE /v1/config/devices/{id}` | 200 with `{ok:true}`. A live lease or reservation returns 409 `DEVICE_IN_USE`. Use `?endLeases=true` to end all grants for that device. |

Use the local device ID or its qualified ID on this hub. A different hub
suffix returns `USAGE`. Edits persist in the configured file and take effect
immediately. [Device config](config.md)

### `GET /v1/catalog[?platform=ios|android][&available=true][&location=cloud…]`

What `create` can use, and with `location=cloud` the models a cloud
provider can launch. iOS comes from `simctl list runtimes -j` and
`simctl list devicetypes -j` (iPhone and iPad types only); Android from
`sdkmanager --list_installed` (`--list` with `available=true`, which adds
the images that can be downloaded) and `avdmanager list device -c`.

```json
{
  "ok": true, "exitCode": 0,
  "ios": {
    "runtimes": [ { "id": "com.apple.CoreSimulator.SimRuntime.iOS-26-5", "name": "iOS 26.5", "version": "26.5", "build": "23F77", "available": true, "deviceTypes": ["com.apple.CoreSimulator.SimDeviceType.iPhone-16", "…"] } ],
    "deviceTypes": [ { "id": "com.apple.CoreSimulator.SimDeviceType.iPhone-16", "name": "iPhone 16", "productFamily": "iPhone", "minRuntimeVersion": "18.0.0" } ]
  },
  "android": {
    "images": [ { "id": "system-images;android-35;google_apis;arm64-v8a", "api": "android-35", "tag": "google_apis", "abi": "arm64-v8a", "installed": true } ],
    "profiles": ["pixel_8", "pixel_9", "…"]
  }
}
```

Without `platform`, a platform whose tools are missing is left out and
named in `"errors": {"android": "sdkmanager not found; …"}`. With
`platform`, a missing tool fails `DEVICE_ERROR` naming the tool and how to
install it.

**Cloud models.** `location=cloud` answers the cloud section instead of the
simulator and AVD catalog (`location=local,cloud` answers both: on a hub,
the simulator and AVD sections are the asked hub's own and the cloud
section the launching hub's); without it no cloud provider is asked. `provider`, `platform`, `name`,
`osVersionMin`, `osVersionMax` and `available` filter the models as they
filter `GET /v1/devices`.

```json
{ "ok": true, "exitCode": 0,
  "cloud": [ { "provider": "devicefarm", "hub": "lab-mac",
    "models": [ { "id": "df:android:google-pixel-8:14", "arn": "arn:aws:devicefarm:us-west-2::device:…",
                  "platform": "android", "name": "Google Pixel 8", "osVersion": "14", "formFactor": "phone",
                  "manufacturer": "Google", "availability": "HIGHLY_AVAILABLE", "available": true } ] } ] }
```

`available` is true for `HIGHLY_AVAILABLE` and `AVAILABLE`. `hub` is the
hub that launches the models (absent on a plain daemon). In a mesh the
cloud catalog is not fanned out: it is answered by the hub named in `hub`,
else by the hub that would launch ([the launch routing
rule](cloud.md#which-hub-launches)). A daemon without credentials answers
`USAGE`, naming the variables and files it read; a mesh where no hub has
them answers `USAGE` "no hub in this mesh has Device Farm credentials".

### `POST /v1/devices` — boot, or create and boot, a simulator or emulator

```sh
curl -s -H "$H" $D/v1/devices -d '{"platform":"ios","name":"iPhone 16","bootTimeout":120}'
curl -s -H "$H" $D/v1/devices -d '{"name":"avd:ci-pixel"}'
```

`name` is a simulator name or UDID, or an Android AVD name (or
`avd:<name>`). `platform` may be left out: `avd:` means android, and a name
or UDID that `GET /v1/devices` lists picks that device's platform; anything
else fails `USAGE`. Waits until the device is ready and answers
`{"ok": true, "device": {…}}` with the booted device (its `id` is what to
attach — an emulator's serial). The device is recorded as booted by this
daemon.

With `create`, the device is created first, recorded in
`<home>/created.json`, and booted unless `"boot": false`:

```sh
curl -s -H "$H" $D/v1/devices -d '{"platform":"ios","name":"ci-phone","create":{"type":"iPhone 16","runtime":"iOS-26-5"}}'
curl -s -H "$H" $D/v1/devices -d '{"platform":"android","name":"ci-pixel","boot":false,
  "create":{"image":"system-images;android-35;google_apis;arm64-v8a","profile":"pixel_8","dataSize":"8G"}}'
```

| `create` field | |
| --- | --- |
| `name` | defaults to the request's `name` |
| `type`, `runtime` | iOS: a device type name or id, and a runtime id, short form (`iOS-26-5`), name or version; defaults are the newest installed runtime and the newest iPhone it supports |
| `image`, `profile` | Android: an sdkmanager package path and an avdmanager profile; defaults are the newest installed `google_apis` image for the host's ABI (`arm64-v8a` on Apple silicon) and `pixel_8` |
| `dataSize` | Android: the data partition (`disk.dataPartition.size`), default `6G`, refused above `10G` |
| `installImage`, `acceptLicenses` | Android: download a missing image with `sdkmanager --install`; `installImage` without `acceptLicenses` fails `USAGE` |

A duplicate name, an unknown runtime, type, image or profile, a missing
image without `installImage`, and a field of the other platform fail
`USAGE` before anything is created. Without `boot: false` the answer is the
booted device; with it, the shut-down one (an AVD as `avd:<name>`).

**A cloud device.** `create.cloud` launches a real phone on a cloud
provider instead (direct mode: see [Cloud devices](cloud.md)). Only a plain
daemon launches one, for a local caller (unix socket or loopback), with its
own credentials: a remote caller gets `FORBIDDEN`, and a hub answers every
caller `FORBIDDEN` with the hint to lease one (`lease --location cloud`).

```sh
curl -s -H "$H" $D/v1/devices -d '{"platform":"android","create":{"cloud":{"provider":"devicefarm",
  "name":"Google Pixel 8","osVersionMin":"14","app":"/path/WikipediaSample.apk","appId":"org.wikipedia.alpha","idleReleaseSec":1800}}}'
```

| `create.cloud` field | |
| --- | --- |
| `provider` | `devicefarm` (the default) |
| `platform` | `android` or `ios`; the request's `platform` fills it in when it is empty, and the two may not differ |
| `name` | the model: an exact name, a catalog id (`df:android:google-pixel-8:14`) or a case-insensitive regular expression; empty takes the first available model of the platform and OS range |
| `osVersion`, `osVersionMin`, `osVersionMax` | the exact OS version, or the range (as in the filters) |
| `app`, `auxiliaryApps` | an `.apk` or `.ipa` installed when the session starts, and at most 3 more: a path on the daemon's host, a `blob:` ref, or an upload ARN. A file is uploaded once, under its content hash, and reused for 30 days |
| `appId` | the app's id, the default for attach |
| `appiumVersion` | `2` or `3`; the default is 3 on iOS 27 and later, else 2 |
| `caps` | capabilities merged into the WebDriver session's; never `appium:udid`, `platformVersion`, `app` or `deviceName` |
| `idleReleaseSec` | how long the device may go without a request before it is released: default 600, 60–9000 |
| `bootTimeoutSec` | how long to wait for the provider's session (default 900) |

The launch picks up to three models (by availability, then OS version,
newest first) and moves past one that stays busy for two minutes; it waits
up to `bootTimeoutSec` while the account's concurrency is full, then fails
`BUSY`. No matching model is `DEVICE_NOT_FOUND`, naming the closest ones;
missing credentials or a denied AWS action is `USAGE`. Every session it
creates is recorded before it waits, and every session it gives up on is
stopped, also when the client disconnects. The answer is the device:

```json
{ "ok": true, "exitCode": 0,
  "device": { "id": "df-3f2a9c1e", "platform": "android", "kind": "cloud", "name": "Google Pixel 8", "model": "Google Pixel 8", "osVersion": "14",
    "state": "allocated", "ready": true, "provider": "devicefarm", "location": "cloud", "machine": "lab-mac",
    "providerRef": "arn:aws:devicefarm:us-west-2:…:session:…", "dashboardUrl": "https://us-west-2.console.aws.amazon.com/devicefarm/…",
    "expiresAt": "2026-11-21T03:15:24Z", "idleReleaseSec": 1800, "idleReleaseAt": "2026-11-21T01:15:24Z",
    "formFactor": "phone", "manufacturer": "Google", "appiumVersion": "2", "bootedBy": "daemon", "createdBy": "maestro-d" } }
```

`appiumVersion` is the Appium major version the provider runs for it: 3
for iOS 27 and later, else 2, unless `cloud.appiumVersion` asked for one.
Attach it (`POST /v1/devices/{id}/attach` with no driver, URL or
capabilities: the daemon holds its Appium driver) and drive it like any
other device. Any request on its routes keeps it; after `idleReleaseSec`
without one it is released (`device.released`, `idle`), and 30 s before
the provider's 150-minute cap (`expiresAt`) it is released too
(`session-limit`); inside the last 10 minutes every step result carries
`warnings: ["cloud session ends at …"]`. A session the provider ends turns
the device `state: ended` with `endedReason`, and later requests answer
`DEVICE_ERROR` with the reason until it is deleted.

### `DELETE /v1/devices/{id}`

Detaches if attached, then shuts the simulator/emulator down. Refuses with
`DEVICE_EXTERNAL` unless the daemon booted it; body `{"force": true}` or
`?force=true` overrides. Answers `{"ok": true}`. A cloud device is released
instead, with or without `?delete=true`: its session ends, and the answer
is `{"ok": true, "device": {…}}` with `deviceMinutes` (`{metered, total}`;
`estimated: true` when the provider has not settled its figure yet: then
it counts from the session's creation to the release, and the billed
figure is higher, because Device Farm also bills the cleanup after the
release, ten minutes or more for an iPhone — `GET /v1/providers/devicefarm/sessions` shows the
billed figure afterwards).

With `?delete=true` (or body `{"delete": true}`) it deletes the simulator
or AVD instead: `{id}` may be a UDID, a simulator name, `avd:<name>`, an
AVD name or a running emulator's serial (which deletes its AVD). Only
devices `create` made are deleted without `force`; anything else fails
`DEVICE_EXTERNAL` and is left untouched. A device that is attached is
detached, a running one is shut down, then `simctl delete` or
`avdmanager delete avd` runs. Answers `{"ok": true, "device": {…}}` with
the deleted device.

### `POST /v1/devices/{id}/attach`

Opens a driver on the device with the same configuration `maestro-runner
test` takes. Idempotent: attaching an attached device answers with its
current state and ignores the body.

```sh
curl -s -H "$H" $D/v1/devices/FAKE-IOS-UDID-0001/attach -d '{
  "platform": "ios",
  "appId": "co.edgesecure.app",
  "teamId": "G5LQ7MERPK",
  "env": { "USER": "alice" }
}'
```

| field | maps to `test` flag | |
| --- | --- | --- |
| `platform` | `--platform` | `android`, `ios`, `web`, `mock`, `macos` (the [computer device](../macos.md), id `mac`, local callers only); inferred from the id when omitted |
| `driver` | `--driver` | |
| `appFile` | `--app-file` | installed on attach unless `noAppInstall`; a host path, or an uploaded `blob:sha256:<hex>/<basename>` ref (the only form a remote caller may send) |
| `appId` | `--app-id` | default for `launchApp`, `stopApp`, `clearState`, …, and the Android package a custom-scheme `openLink` opens in |
| `url` | `--url` | web |
| `teamId` | `--team-id` | physical iOS: signs WebDriverAgent; omitted, the daemon's own `MAESTRO_TEAM_ID` / `DEVELOPMENT_TEAM` |
| `wdaBundleId` | `--wda-bundle-id` | |
| `appiumUrl` | `--appium-url` | |
| `env` | `-e` | session variables |
| `artifacts` | `--artifacts` | `all`, `none`, `on-failure` |
| `noAppInstall`, `noDriverInstall` | `--no-app-install`, `--no-driver-install` | |
| `driverStartTimeout` | `--driver-start-timeout` | seconds |
| `waitForIdleTimeout` | `--wait-for-idle-timeout` | ms |
| `conditionTimeout` | `--condition-timeout` | ms |
| `stepDelay` | `--step-delay` | ms |
| `typingFrequency` | `--typing-frequency` | |
| `commandTimeout` | `--command-timeout` | ms |
| `alertMonitor` | `--alert-monitor` | default true |
| `outputDir` | `--output-dir` | report directory; default `<reportsDir>/<id>/<timestamp>`. One you name is never deleted, and is shared only among sessions of one daemon |
| `discardReports` | `--discard-reports` | delete the daemon-owned report directory at detach; by default it stays and the housekeeping sweep deletes it 3 days after its last write |
| `flowDir` | | directory relative paths in steps resolve against |
| `extra` | | any other `test` flag by its long name, e.g. `{"caps": "…", "headed": true}` |
| `extra.browserArgs` | `--browser-arg` (repeatable) | web, from a local caller only: a list of extra flags for the browser, each `--name` or `--name=value`, applied after the driver's own; `enable-features`, `disable-features` and `blink-settings` are added to its lists. Anything else, and a flag the driver sets itself (`--user-data-dir`, `--headless`, `--remote-debugging-*`), is `USAGE` |
| `extra.stallTimeoutMs` | | web: how long a browser command may run past its own waits before it is answered as a stall, with the screen and the window's state captured ([stalls](#browser-stalls)); default 60000 |
| `extra.networkLog` | | web: what the browser's [network log](#network-log) keeps: `{"bodies": false, "maxEntries": 10000, "maxBytes": 33554432, "maxPayloadBytes": 65536, "maxBodyBytes": 1048576}`, each optional. `maxPayloadBytes`, and with `bodies` `maxBodyBytes`, may be at most half of `maxBytes`, defaults included, so that one body does not empty the log: `bodies` with a `maxBytes` under 2 MB needs a smaller `maxBodyBytes`. A remote caller may set it. An unknown key, a wrong type or a value out of range is `USAGE` with `details.field` |
| `extra.initScripts` | | web: [scripts the browser runs before every document's own](#init-scripts): a list of `{"name", "source" or "file", "allFrames"}`, or of files, at most 32. A remote caller may set it, each `file` a `blob:` ref. An unknown key, a wrong type, a name used twice or a script over the limits is `USAGE` with `details.field`, such as `extra.initScripts[1].source` |
| `ai` | `--ai-keys-file` | `{"jevKey", "anthropicKey"}`, both optional: the keys the session's [AI checks](config.md#ai) spend when the daemon's own config.json has no `ai` block. Held in the session for those checks only: never in session variables, reports, logs or any answer. A daemon with its own `ai` block ignores them, and a hub never forwards them to the hub that owns the device: it takes them out of the attach, lease or reservation first, and answers `USAGE` itself when that body is over 32 MiB or is no JSON object |

Answers `{"ok": true, "device": {…}}`. Errors: `DEVICE_NOT_FOUND`,
`DEVICE_IN_USE`, `DEVICE_ERROR` (driver would not start — the message has
the driver's own error), and for a [remote caller](#remote-callers)
`FORBIDDEN` on `web`, `outputDir`, `flowDir`, `extra.userDataDir`,
`extra.browser`, `extra.browserArgs`, a host path in `appFile` or `extra.initScripts`, or Appium (`driver: appium`,
`appiumUrl`, `extra.capsFile`). A `blob:` ref in `appFile` or `extra.initScripts` (or, from a
local caller, `extra.capsFile`) that is malformed is `FORBIDDEN`, and one
the daemon was never sent is `USAGE`.

### `POST /v1/devices/{id}/detach`

Closes the driver; the device keeps running. `{"ok": true}`, or
`DEVICE_NOT_ATTACHED`.

### `GET /v1/devices/{id}`

One device, same shape as the list entries. `DEVICE_NOT_FOUND` if the host
cannot see it and the daemon does not hold it.

## Cloud providers

These routes reach a provider without a device. `{provider}` is
`devicefarm`; a daemon or hub without that provider's credentials answers
`USAGE`. On a hub they go where a cloud launch would: the hub `?hub=` names,
else the hub you ask when it has the provider, else the first linked hub by
name that has it; the answer then carries `"hub"`. Every caller may read;
only a local caller uploads.

### `GET /v1/providers/{provider}/account`

The account: the free trial's minutes, the unmetered device slots and the
job timeout.

```json
{ "ok": true, "exitCode": 0, "provider": "devicefarm",
  "account": { "trialMinutes": { "total": 1000, "remaining": 941 }, "unmeteredDevices": {},
               "unmeteredRemoteAccessDevices": {}, "maxJobTimeoutMinutes": 150 } }
```

### `GET /v1/providers/{provider}/apps`

The project's uploaded apps (`.apk` and `.ipa`). maestro-d names each upload
`maestro-d-<first 20 hex digits of its SHA-256>.apk|.ipa`, so an identical
file is recognised.

```json
{ "ok": true, "exitCode": 0, "provider": "devicefarm",
  "apps": [ { "appRef": "arn:aws:devicefarm:…:upload:…", "name": "maestro-d-3f2a9c1e0b4d5a6f7e81.apk",
              "type": "ANDROID_APP", "status": "SUCCEEDED", "created": "2026-11-20T14:02:11Z" } ] }
```

### `POST /v1/providers/{provider}/apps`

Uploads an `.apk` or `.ipa` from the daemon's own disk: `{"app": "/abs/path/app.apk"}`.
A `SUCCEEDED` upload of the same content younger than 30 days is reused
instead (`"reused": true`). The answer is one entry of the list above. A
remote caller is refused `FORBIDDEN`: its app goes up under a lease with
`POST /v1/devices/{id}/apps` on the leased cloud device. A failed upload
is `DEVICE_ERROR`; no `app` is `USAGE`.

### `GET /v1/providers/{provider}/sessions`

The provider's sessions, newest first: for Device Farm, the remote access
sessions of its project, each named with the device id maestro-d gave it.

```json
{ "ok": true, "exitCode": 0, "provider": "devicefarm",
  "sessions": [ { "name": "df-3f2a9c1e", "ref": "arn:aws:devicefarm:…", "status": "COMPLETED", "result": "STOPPED",
                  "model": "Google Pixel 8", "created": "2026-11-21T00:44:28Z", "deviceMinutes": { "metered": 3, "total": 3 } } ] }
```

## The hub mesh

Hubs link into a mesh ([hub.md](hub.md)); any hub serves the full API for
every hub's devices and forwards each request to the device's owner, which
runs it through its own handler, so every route, rule and error code is the
same.

- **Qualified ids.** On a hub every device id is `<localId>@<hub>` and every
  lease id `<uuid>@<hub>`, in responses and events; device entries carry
  `hub` and `localId`. A request may send either form: an unqualified id
  resolves to this hub's device, else to the one hub that lists it (several:
  `USAGE` with `details.candidates`; a linked hub that does not answer in
  time, or a known hub whose link is down, when no hub lists the id:
  `PEER_UNAVAILABLE` with `details.hubs`).
- **Routing.** `/v1/devices/{id}/…` and `/v1/leases/{lid}/…` go to the hub
  the suffix names; `POST /v1/leases` by its body's `device` (a `select` is
  tried here first, then on the peers by RTT, ready devices before booted
  ones); `GET /v1/events?device=` by the id; `POST /v1/devices` and
  `GET /v1/catalog` by `hub` in the body or query (or a qualified `name`).
- **Mesh-wide lists.** `GET /v1/devices`, `GET /v1/leases` and `GET /v1/events`
  without `device` include every linked hub (each asked within 3 s, answers
  cached 2 s, but never those of `GET /v1/leases?mine=1`); `unreachable: [{hub,
  error}]` names a hub that did not answer or whose link is down. A linked hub
  whose device listing fails is not `unreachable` while its last good one is at
  most 10 minutes old: that one's devices are listed with `"stale": true`, and
  `stale: [{hub, error, listedAt}]` names the hub, why it did not answer and
  when it gave the listing (RFC 3339, UTC). When its link drops, the hub is
  `unreachable` at once. The last good listing is the newest given to the same
  caller, for the same query or for the whole list; one asked with the
  credential of a lease on that hub stands in for that lease alone. A hub that
  answers with a 4xx is `unreachable`, and what it gave that caller before is
  forgotten; a lease listing is never stale. `?scope=local` limits a list to
  this hub. The merged event stream adds a hub as it links and resubscribes one
  that restarts; it carries no `id:` lines, and `after` or `Last-Event-ID` on
  it is `USAGE` (each hub numbers its own events).
- **Failures.** A request for a hub that is not linked, or whose link drops
  while it runs, fails `PEER_UNAVAILABLE` (503) with `details.hub`.

### `GET /v1/hub`

```json
{ "ok": true, "exitCode": 0,
  "hub": { "name": "hub-b", "version": "1.1.0", "apiVersion": "1", "listen": "[::]:7433", "mdns": true,
    "peers": [ { "name": "hub-a", "addr": "10.0.0.2:7433", "state": "linked", "direction": "outbound",
                 "rttMs": 2.4, "devices": 1, "since": "2026-11-08T12:00:00Z", "cloud": ["devicefarm"] } ],
    "cloud": [ { "provider": "devicefarm", "maxDevices": 2, "held": 0 } ] } }
```

`state` is `linked`, `down`, `stopped` (it shut down cleanly), `connecting`
or `refused`. A peer's `cloud` lists the cloud providers it announced when
its link opened (its `hello`); the hub's own `cloud` is as in `GET
/v1/status`. A daemon that is not a hub answers `USAGE`.

### `GET /v1/hub/link`

The peer link: a WebSocket upgrade with `Authorization: Bearer <peer
token>` and `X-Maestro-Hub: <name>` (`?bulk=1` for a short-lived link that
carries one large or streamed exchange). It is for hubs, not clients:
refused `401` for a wrong peer token, `HUB_NAME_TAKEN` or `HUB_VERSION`
(409) for a hub that may not join.

## Leases (hubs)

A hub (`maestro-d hub start`) lends each device to one client at a time.
A client takes a **lease** on the device, then sends its id in
`X-Maestro-Lease` on every request for that device. A plain daemon has no
leases: its lease routes answer `USAGE`, and attach-and-own works as
before.

- **Which routes need it.** Every `/v1/devices/{id}/…` route — attach,
  detach, commands, steps, flows, apps, blobs, artifacts, screenshot,
  stream, hierarchy, state, vars and eval — and `DELETE /v1/devices/{id}` while the
  device is leased. A `DELETE` that names the device by its name is checked
  as the device the name resolves to. Without the header: `LEASE_REQUIRED` (409, exit 5);
  with a lease that has ended: `LEASE_EXPIRED` (409, exit 5).
  `GET /v1/devices/{id}` and `…/info` stay open, and so do the listings.
  This holds over the hub's unix socket too.
- **A fixed window.** A lease runs from its grant (or its last explicit
  renew) for `ttlSec` seconds: 8 hours (28800) by default. Using it never
  moves its expiry; only `POST /v1/leases/{lid}/renew` does. A
  [reservation](#post-v1reservations) is a lease whose window starts later.
  Lease times are whole seconds, as answers report them: a lease taken (or
  renewed) now counts from the start of the current second and ends
  `ttlSec` later (`expiresAt` is always `startsAt` plus `ttlSec`), and a
  fractional `startAt` is taken to its second, so a window from another's
  reported `expiresAt` only touches it.
- **No overlap.** No two leases on one device overlap in time, whether each
  has started or is a reservation: a lease, a renew or a reservation whose
  window would overlap another's is `DEVICE_IN_USE`, naming that lease's
  `holder`, `startsAt` and `expiresAt` (and `nextStartsAt` when it is a
  reservation). Windows that only touch do not overlap. So a lease taken now
  with the default 8-hour window is refused on a device reserved within the
  next 8 hours; ask for a `ttlSec` that ends by `nextStartsAt`.
- **Maximum.** Each device has a maximum window: 8 hours, or the hub's
  `--lease-max DURATION`, or one device's `--lease-max DEVICE=DURATION` (by
  id or name). A `ttlSec` over it is `USAGE` naming
  the maximum (`details.maxSec`), and nothing is granted; the same goes for
  renew. Leases and device listings carry `maxSec`.
- **Expiry.** At the end of the window the hub ends the lease: a request
  still running under it is cancelled (it answers `INTERRUPTED` when its step
  unwinds within about a second, else `LEASE_EXPIRED`; see below), the
  device is detached, and shut down if the hub booted it for the lease, and
  it is listed as available again. Every later request with that lease is
  `LEASE_EXPIRED`. Releasing does the same at once. Work under the lease is
  cancelled as far as its driver allows: a WebDriverAgent HTTP call runs to
  its own timeout, and a WebDriverAgent start to its end (minutes when
  cold). A request whose work has not unwound within about a second answers
  `LEASE_EXPIRED` without it (an attach at once, and the driver it starts is
  discarded). Until every request and attach under the ended lease has
  returned, the device stays attached to it and is not detached, not
  available, and a new lease on it is `DEVICE_IN_USE` ("being released"),
  so that work never touches a later holder's session. A request whose
  answer has already begun when the lease ends finishes that answer itself.
- **Stopping the device.** Stopping or deleting a leased device
  (`DELETE /v1/devices/{id}`, with its lease) ends the lease once the stop or
  delete succeeds (`lease.released`). A lease that ends while that stop runs
  waits for it and does not shut the device down again. While a device is
  being released, a stop or delete without its lease is `DEVICE_IN_USE`.
- **Clients never lease on their own.** The CLI and the JavaScript library
  send a lease only when the client holds one (`maestro-d lease`, `md.lease()`,
  recorded in `<home>/leases.json`); without one the request goes bare and
  the hub answers `LEASE_REQUIRED`.

### `POST /v1/leases`

```sh
curl -s -H "$H" -X POST $D/v1/leases \
  -d '{"device":"99FA590E-…","ttlSec":3600,"holder":"ci@builder","attach":{}}'
curl -s -H "$H" -X POST $D/v1/leases -d '{"select":{"platform":"ios","kind":"simulator"}}'
```

| field | |
| --- | --- |
| `device` | the device to lease: one the hub (or, through the mesh, a peer) lists. An id no hub lists is `DEVICE_NOT_FOUND` and nothing is granted; when a peer did not answer it is `PEER_UNAVAILABLE` instead, since the device may be that peer's |
| `select` | or the first free device that matches `{platform, kind, name, osVersion, hub, boot}`: platform and kind exactly, `name` the device's name (any case) or id, `osVersion` the version or a prefix (`"26"` matches `26.5`), `hub` this hub's name. A TV (`kind: "tv"`) matches only a selector that asks for `kind: "tv"` or names it. Free means ready and neither leased nor attached; with `boot: true` a shut-down simulator or AVD is a candidate too, after the ready ones, and the hub boots it for the lease (`booted: true`) and shuts it down when the lease ends |
| `ttlSec` | the window: default 28800 (8 hours), or the device's maximum when that is shorter; over the maximum is `USAGE` naming it. A selector skips a candidate whose maximum is shorter, and answers that `USAGE` when none is left |
| `holder` | who holds it, as listings show; default the caller's address |
| `description` | optional purpose shown with the lease or reservation. The hub strips control characters, trims surrounding whitespace, and keeps up to 200 Unicode characters |
| `attach` | an attach body ([`POST …/attach`](#post-v1devicesidattach)); the device is attached in the same call, and a failed attach ends the lease. Without it the device is only reserved. Its `extra.initScripts` may hold at most 64 KiB of `source` text ([Init scripts](#init-scripts)) |
| `require` | Mason's engine: a list of capabilities the device must have; the one value is `"portForward"` (any other is `USAGE`). A selector passes over devices without it, and over devices whose node's engine predates forwarding; a lease naming such a device is `CAPABILITY_UNAVAILABLE` with the node's sentence ("<device> cannot forward ports: cloud device", "<device>'s node runs a Mason without port forwarding"). A phone with no known address is the exception: a selector passes over it, and a lease naming it is granted, for forwards toward the device only. A selector passes over the devices of a node the entry cannot dial too, and a lease naming one is `PEER_UNAVAILABLE` with `details.reason: "peer-not-dialable"`. With `"location": "cloud"` it is refused before any cloud launch. The node keeps it with the lease across a restart; the lease answer does not list it. Only a lease granted with it may use the [forward routes](#forwards-masons-engine) |
| `select.location`, `select.provider`, `select.osVersionMin`, `select.osVersionMax`, `cloud` | `osVersionMin`/`osVersionMax` bound the OS of any device, as `GET /v1/devices` filters do. `provider` and `cloud` apply only with `"location": "cloud"` (otherwise `USAGE`), which launches a cloud device for the lease instead: `platform` (required), `name` (the model: exact name, catalog id or regexp), `osVersion` (the version or a prefix, as above) or the range, and `provider` (default `devicefarm`) pick it; `cloud` takes `idleReleaseSec`, `appiumVersion`, `caps`, `appId` and `bootTimeoutSec`, but no app (install it under the lease). In a mesh it goes to the hub `select.hub` names, else the hub you ask when it has the provider, else the first linked hub by name that has it, and that hub's answer is final. The hub holds at most `--cloud-max-devices` (`BUSY` beyond), the window is at most 9000 s, and the device belongs to the lease: it is listed `available: false`, the lease's end releases it (`device.released`, `lease-end`), and its idle release or the session cap ends the lease (`lease.expired`, then `LEASE_EXPIRED`) |

```json
{
  "ok": true, "exitCode": 0,
  "lease": { "id": "5ae28c45-60e9-46f6-89e0-66b98f06b61d", "device": "99FA590E-…", "holder": "ci@builder", "startsAt": "2026-11-08T12:00:00Z",
             "expiresAt": "2026-11-08T13:00:00Z", "state": "active", "ttlSec": 3600, "maxSec": 28800 },
  "device": { …as GET /v1/devices/{id}, with lease… }
}
```

A device that another lease holds, or another daemon on the hub's machine
has attached, is `DEVICE_IN_USE` (`details.holder`/`expiresAt`, or
`details.owner`); so is one whose ended lease is still detaching it or
shutting it down (a selector passes over it). Those teardowns hold up no
lease call for another device. A selector that matches nothing is `DEVICE_NOT_FOUND`
naming the selector; one whose matches are all taken is `DEVICE_IN_USE`
listing them in `details.candidates`. Through a mesh, when no hub grants
and the only other answers came from hubs that are unreachable or stopping,
it is `PEER_UNAVAILABLE` naming them in `details.hubs` (retry). The request takes an
`X-Maestro-Request-Id`, so a retried request is granted once. The hub saves successful local-device
acquisitions and their original replies together. During the replay window,
a retry can recover that reply after a restart, renewal, or release. A mesh
selector with an unresolved peer grant returns retryable `PEER_UNAVAILABLE`
until the entry hub can check the same owner. With
`attach`, the attach runs under the lease: if the window ends first, the
answer is `LEASE_EXPIRED` at once, the attach is cancelled (or its driver
discarded when it returns) and the device is left detached; it is
released only after that attach has unwound.

### `POST /v1/reservations`

Reserves a device for a window that starts later. The answer is a lease in
state `scheduled`, whose id the client keeps:

```sh
curl -s -H "$H" -X POST $D/v1/reservations \
  -d '{"device":"99FA590E-…","startAt":"2026-11-09T02:00:00Z","clientTime":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","ttlSec":3600,"holder":"nightly"}'
```

| field | |
| --- | --- |
| `device` | the device, as for `POST /v1/leases`, listed and shared. An Android emulator (its serial names whichever AVD runs on that port) and a cloud device (it belongs to the lease that launched it) are `USAGE` |
| `select` | or the first device that matches `{platform, kind, name, osVersion, osVersionMin, osVersionMax, hub}` and is free for the whole window: ready now, not an emulator or a cloud device. Whether it is leased or attached now does not matter; a lease that ends before the start leaves it free. `boot`, `location` and `provider` are `USAGE`: the hub boots and launches nothing for a reservation |
| `startAt` | required, RFC 3339: the window's start, at most the hub's lead ahead (`--reservation-lead`, 24 hours by default; `details.maxStartAt` and `details.maxLeadSec` when over it). Up to 60 s in the past means now: the lease starts at once (`state: "active"`). Earlier is `USAGE` |
| `clientTime` | required, RFC 3339: the caller's clock when it sent the request. More than 60 s from the hub's clock is `USAGE` with `details.reason: "clock-skew"`, `clientTime`, `hubTime` and `skewSec` |
| `ttlSec` | the window's length, as for `POST /v1/leases`: default 28800 or the device's maximum, over it `USAGE` |
| `holder` | who holds it, as listings show; default the caller's address |
| `description` | optional purpose shown with the lease or reservation. The hub strips control characters, trims surrounding whitespace, and keeps up to 200 Unicode characters |

The body is strict: any other field (`attach`, `cloud`, a typo) is `USAGE`
naming it in `details.field`. A window that overlaps another lease on the
device is `DEVICE_IN_USE`; a selector whose matches are all taken for the
window lists them in `details.candidates`. The request takes an
`X-Maestro-Request-Id`. A grant publishes `lease.scheduled`.

```json
{ "ok": true, "exitCode": 0,
  "lease": { "id": "9c1d…", "device": "99FA590E-…", "holder": "nightly", "startsAt": "2026-11-09T02:00:00Z",
             "expiresAt": "2026-11-09T03:00:00Z", "state": "scheduled", "ttlSec": 3600, "maxSec": 28800 },
  "device": { …as GET /v1/devices/{id}, with reservations… } }
```

Until its start, a request that carries the lease is `LEASE_NOT_STARTED`
(`details.startsAt`), and so is one whose device is not listed at the
moment. At the start the hub's sweeper makes it an ordinary lease
(`lease.granted`, `state: "active"`); no connection waits for it, and a
request at the start sees it started. If the lease before it on the device
is still being torn down (detached, or shut down), requests under the new
one are `DEVICE_IN_USE` "being released" until that ends. A simulator the
earlier lease booted stays booted for a lease that follows within a
minute, which then shuts it down when it ends; one further off finds it
shut down. A hub that stops shuts down what it booted and hands nothing on.
From then on it is a lease like any other: it expires at `expiresAt`,
renews, and releases.

**Claiming it.** The lease id is all a client needs: after the start, any
client sends it in `X-Maestro-Lease` (`maestro-d claim --lease <id>` records
it for the CLI, `md.claim(id)` for JavaScript), from any machine. A
reservation is not renewed (`USAGE`); `DELETE /v1/leases/{lid}` cancels it
(`lease.released`) without touching the device. Deleting the device ends its
reservations; stopping it, or unplugging it, does not. Reservations outlive
the hub process ([hub.md](hub.md#leases-across-a-restart)): a hub that
stops or crashes has them again when it starts, under the same lease ids.

A hub that predates reservations answers `USAGE` "no route for POST
/v1/reservations" and grants nothing; through the mesh, a peer's such answer
becomes `USAGE` "hub <hub> does not take reservations" with
`details.reason: "reservations-unsupported"`, and a selector passes over that
hub.

### `GET /v1/leases`, `GET /v1/leases/{lid}`

The live and scheduled leases (`{leases: [Lease…]}`, each with `startsAt`
and `state`), or one (`{lease}`); a lease that has ended is
`LEASE_EXPIRED`. On a hub, a remote caller gets only the
shared devices' leases: another device's lease
is `LEASE_EXPIRED` to it here, on renew and on `DELETE`, and is left as it
is.

Each lease shows its `holder` and, when it was taken under a holder session
(`X-Mason-Holder`, on Mason's engine), its `holderId`. Such a lease belongs
to that session: a request of the same key under another session, or under
none, that uses, renews or releases it is `FORBIDDEN` (403) with
`details.holderId`. A lease taken under no session is every caller's of its
key. A reservation, and the lease it starts, never has a `holderId`, so any
holder of the key can claim it. `testDevices.manage` still releases any
lease.

| Query | |
|---|---|
| `mine=1` | only the caller's own leases, and `"mine": true` in the answer; a hub that predates the filter answers without it and with every lease. For a principal: the leases it holds under exactly its own holder session, or under none when it sends none. For any other caller: those whose holder is `holder`, or how the hub names the caller when it gave none. A principal's own lease is listed also when its device is shared no more |
| `device` | with `mine=1`, only that device's lease; the id with or without `@<hub>`. An id of another hub asks that hub alone |
| `holder` | with `mine=1`, the holder text a caller that is no principal took its leases with |

Through the mesh each hub filters its own leases, and a `mine=1` answer is
never cached.

A restored active grant exposes `awaitingAttach: true` to its holder until a
successful attach. On an emulator grant the holder lookup returns the AVD’s
verified current device ID, or an empty `device` while the AVD is absent.
Use this lookup before issuing a device command with a saved serial.

### `POST /v1/leases/{lid}/renew`

Body `{ttlSec?}`. Sets the expiry to the current second plus `ttlSec`, which becomes the
lease's window (default the lease's own window); answers `{lease}`, whose
`startsAt` stays as it was. Over the device's maximum is `USAGE` naming it,
and into the device's next reservation is `DEVICE_IN_USE` with
`details.nextStartsAt`; either way the lease is left as it was. A
reservation that has not started is `USAGE`; a lease that has ended is
`LEASE_EXPIRED`.

```sh
curl -s -H "$H" -X POST $D/v1/leases/$LEASE/renew -d '{"ttlSec":1800}'
```

### `DELETE /v1/leases/{lid}`

Ends the lease: the device is detached (and shut down when the hub booted
it for the lease). Answers the lease as it was; `LEASE_EXPIRED` when it had
already ended. A cloud device the lease launched is released: the answer
carries `deviceMinutes`, unless work under the lease kept the release
waiting more than 30 s (or it failed), in which case `device.released`
carries them.

## Forwards (Mason's engine)

A forward carries TCP connections between a leased device and the
lessee's machine, in one of two directions. Toward the agent, the default,
a local TCP service of the lessee's (a JavaScript bundler, say) is reached
from the device: the device's node listens on a port, and every connection
the device makes to it is carried to the lessee's machine. Toward the
device, the lessee's forward broker listens on the lessee's machine, and
the node connects each connection made there to a target on the device.
Mason's engine serves these routes, and so does `maestro-d-hub`,
which shares its lease code; only
[`GET /v1/forwards/session`](#get-v1forwardssession) needs Mason's master
in front of it. They live on the node that owns the device and are routed there like every
`/v1/devices/{id}/…` route. Each needs the lease in
`X-Maestro-Lease`, and the lease must have been granted with
`require: ["portForward"]` ([`POST /v1/leases`](#post-v1leases));
otherwise `CAPABILITY_UNAVAILABLE`. Through Mason they are
`/api/v2/test-devices/devices/{id}/forwards…` and need
`testDevices.lease` (Mason's docs/api.md, Port forwarding).

### `POST /v1/devices/{id}/forwards`

Body `{label?, direction?, target?}`. `label` is free text of at most 64
characters. `direction` is `toAgent` (the default) or `toDevice`.
`target` is required with `toDevice` and refused with `toAgent`; a
malformed target or an unknown direction is `USAGE`.

A forward toward the agent opens a listener on the node for the device:

```json
{ "ok": true, "id": "…", "device": "emulator-5554@lab", "deviceHost": "10.0.2.2",
  "devicePort": 41007, "direction": "toAgent", "label": "metro", "createdAt": "2026-12-21T10:00:00Z", "attached": false }
```

The app on the device connects to `deviceHost:devicePort`. `attached` is
true while the lessee's forward broker has the forward's stream open
([connect](#post-v1devicesidforwardsfidconnect)); until then the listener
accepts each connection and closes it at once, so the app sees a refused
connection rather than a hang.

A forward toward the device opens no listener on the node, so its answer
has no `deviceHost` or `devicePort`:

```json
{ "ok": true, "id": "…", "device": "emulator-5554@lab", "direction": "toDevice",
  "target": "localabstract:chrome_devtools_remote", "createdAt": "2026-12-21T10:00:00Z", "attached": false }
```

| `target` | Connects to | Devices |
| --- | --- | --- |
| `tcp:<port>`, 1 to 65535 | the port on the device's own loopback | Android, iPhone, iPad, iOS simulator |
| `localabstract:<name>`, 1 to 107 bytes | the abstract Unix socket of that name, such as a WebView's DevTools | Android |
| `devtools` | the [DevTools](hub.md#devtools-of-a-leased-browser) of the browser's pages, served by the node; needs `testDevices.shell`, else `FORBIDDEN` | a browser on the node |

- **What the device lists.** A kind of target that is not in the device's
  `forwardTargets` is `CAPABILITY_UNAVAILABLE` ("<device> cannot forward to
  localabstract: iOS simulator").
- **A simulator's port** must have one of the simulator's own processes
  listening on it when the forward is made ("nothing in <simulator>
  listens on port 8080", `CAPABILITY_UNAVAILABLE`), and again at each
  connection ([network](network.md#connections-toward-the-device)). Any
  other target is first connected to with the first connection.

For both directions:

- **Six per lease.** A lease holds up to 6 forwards at once, of both
  directions together, each with its own stream, so closing one leaves
  the others open. A seventh is `FORWARD_LIMIT` ("<device> already has 6 forwards
  on this lease"); deleting one frees its slot at once. The limit is
  fixed, not configuration.
- **64 connections** at once per forward; a further one is closed on
  arrival.
- **The port** of a forward toward the agent comes from the node's `serve --forward-ports` range
  (default `41000-41999`), skipping ports already in use; none free is
  `NO_FORWARD_PORT`. Where the listener binds and which connections it
  accepts depend on the device kind ([network](network.md#port-forwarding-listeners-masons-engine)).
- **An Android phone's address** is read again as a forward toward the
  agent is created; a read that finds none is `CAPABILITY_UNAVAILABLE` ("<device> cannot
  forward ports: no known address").
- **Plain TCP.** HTTP, WebSocket or any other protocol works. The node
  never parses or logs the bytes a forward carries.

### `GET /v1/devices/{id}/forwards`

The lease's forwards on the device, by creation time, then `devicePort`,
then `id`:
`{ok: true, forwards: [{id, device, direction, target?, deviceHost?, devicePort?, label?, createdAt, attached}]}`.

### `DELETE /v1/devices/{id}/forwards/{fid}`

Closes the forward: its listener if it has one, its connections and its
stream.
Answers `{ok: true, id}`.

### `POST /v1/devices/{id}/forwards/{fid}/connect`

The forward's stream, opened by the master's engine, not by clients. The
request body and the answer are one full-duplex byte stream: an inner
[yamux](https://github.com/hashicorp/yamux) session on which the node is
the client. Whichever end listens opens one stream per connection it
accepts, each starting with the line `{}`: the node on a forward toward
the agent, the broker on one toward the device.

On a forward toward the agent, the broker answers with `{}` once its
local port has taken the connection, or with
`{"refused":{"code":"…","message":"…"}}`, on which the node closes the
device's connection both ways; the device's bytes do not wait for that
answer. On a forward toward the device, the node answers with `{}` once it
has connected to the target, within 10 s, or with a `refused` line that
says why, on which the broker closes the lessee's connection.

Once one direction of a connection has ended, the other ends
after 5 minutes without a byte. An Android device, and an iPhone reached
through usbmux, is not told that the lessee's client has ended its side,
since adb and usbmuxd would then drop the answer. The node cannot tell such
an end from a client that has closed, so there the limit is 10 s: each byte
from the device starts it again, and once it passes both sides are closed,
so an answer that pauses for longer is cut short.
A device that keeps sending, a debug server with heartbeats say, therefore
keeps its side open after the client has gone, and a server that takes one
client at a time stays busy. While the device sends, that side ends only when
the forward is removed, when a full forward needs its place for a new connection, or 5 minutes after
what nobody reads has filled the stream's 4 MiB window.

When the stream or the forward ends in the
middle of a connection, the device's connection is reset, not closed, and
so is the lessee's on a forward toward the device.
When the lessee's service itself resets a connection, the device sees it
closed: the stream between them carries no reset. For the same reason, when
the device's side of a connection fails in the middle of an answer, the
lessee's client may read a normal end after the part that arrived. A client
that must know whether an answer is whole checks it against the length it was
promised (`Content-Length`, say).

The owning node checks that the caller holds the lease, as on every leased
route, and, for a
`devtools` forward, `testDevices.shell` again: a caller that has lost it is
`FORBIDDEN`, and the forward is removed. Through the
mesh it travels on a bulk link of its own, flushed after every read and
not counted against the 4 transfers per peer ([hub.md](hub.md#routing));
to an owner that cannot be dialed it is `PEER_UNAVAILABLE` with
`details.reason: "peer-not-dialable"`.

When the lease ends, or the forward is deleted, the node opens a last
inner stream whose only line is `{"ended":"lease-ended"}` or
`{"ended":"removed"}`, and closes the stream; the line is written under a
1 s deadline, after which the stream closes whether it went out or not.

### `GET /v1/forwards/session`

On the master's engine only: the WebSocket a forward broker opens through
the master (Mason's `GET /api/v2/test-devices/forwards/session`), whose
bytes the master passes through unchanged. It carries an outer yamux
session: one stream per forward, whose first line is the header
`{"forward":"<fid>","device":"<id@node>","lease":"<lease id>"}`. The
engine bridges each stream to that forward's
[connect](#post-v1devicesidforwardsfidconnect) on the owning node, with
the caller re-signed as the principal. A connect that is refused for good
(no such forward, one the caller may not use, or a lease the caller does
not hold) ends the stream as a lease's end does, with the refusal beside
`ended` on the last line; one refused for now (`PEER_UNAVAILABLE`, or a node the
mesh does not know yet) ends it with a last inner stream whose only line
is `{"refused":{"code":"…","message":"…"}}`, and the broker opens it again
later.

## Steps

### `POST /v1/devices/{id}/commands/{name}`

The command name is the last element of the path; everything else is in the
body. `{name}` is any command from the [command reference](commands.md)
(`tapOn`, `inputText`, `assertVisible`, …) and the body is a JSON object of
that command's fields — its parameters and its modifiers together, exactly
the keys the YAML map form takes:

```sh
C=$D/v1/devices/FAKEPIXEL0002/commands
curl -s -H "$H" $C/tapOn       -d '{"text":"Login"}'
curl -s -H "$H" $C/tapOn       -d '{"id":"submit","index":1,"timeout":5000,"optional":true}'
curl -s -H "$H" $C/tapOn       -d '{"text":"Delete","childOf":{"id":"row-3"},"label":"delete row"}'
curl -s -H "$H" $C/swipe       -d '{"direction":"UP","duration":400}'
curl -s -H "$H" $C/launchApp   -d '{"appId":"co.edgesecure.app","clearState":true}'
curl -s -H "$H" $C/copyTextFrom -d '{"id":"balance"}' | jq -r .data
```

`optional`, `label`, `timeout` and `platform` are accepted by every command;
the rest are per command and listed in [commands.md](commands.md) or by
`maestro-d commands <name>`.

**Unknown fields are rejected** with `USAGE` (400) naming the key, so a typo
is an error rather than a step that quietly does the wrong thing:

```console
$ curl -s -H "$H" $C/tapOn -d '{"txt":"Login"}' | jq -r .error.message
tapOn has no field "txt"; it takes text, id, width, height, … and 32 more (`maestro-d commands tapOn` lists them all)
```

Three shorthands are accepted for brevity, all equivalent to the object form:

```sh
curl -s -H "$H" $C/tapOn      -d '"Login"'      # bare scalar → the command's scalar field (text)
curl -s -H "$H" $C/back                          # no body → a value-less command
curl -s -H "$H" $C/repeat     -d '{"times":3,"commands":[{"tapOn":{"text":"Next"}},"waitForAnimationToEnd"]}'
```

Which field a bare scalar fills is in [commands.md](commands.md) ("a bare
value sets `text`"). Nested steps inside `commands` / `elseCommands` are
validated the same way as the outer command.

| query | |
| --- | --- |
| `wait=false` | `BUSY` instead of queueing behind a running step |
| `cwd=DIR` | directory relative paths in the value (`runFlow: file`, `runScript`, `addMedia`) resolve against, but not an [`addInitScript`](#init-scripts)'s `file`; local callers only (`FORBIDDEN` from a [remote caller](#remote-callers)) |

The response is a **step result**:

```json
{
  "ok": true, "exitCode": 0,
  "device": "FAKEPIXEL0002",
  "step": "tapOn: text=\"Login\"",
  "type": "tapOn",
  "index": 3,
  "durationMs": 312,
  "element": { "id": "login_btn", "text": "Login", "bounds": {"x": 40, "y": 812, "width": 320, "height": 48} },
  "artifacts": { "screenshotAfter": "assets/flow-000/cmd-003-after.png" },
  "reportDir": "…/reports/FAKEPIXEL0002/20260910-100000"
}
```

| field | |
| --- | --- |
| `step` | the step as the report prints it |
| `type`, `index` | command name; position in this attachment's report |
| `durationMs` | |
| `message` | driver/runner text, e.g. the assertion that held |
| `skipped` | the step's `platform` did not match the device |
| `optional`, `error` | the step failed but was optional: `ok` stays true |
| `element` | the element a selector resolved to, when there was one |
| `data` | command output where there is one: the copied text for `copyTextFrom`, the typed text for `inputRandom*`, the script's value for `evalWebViewScript`, the recording's path relative to the report directory for `startRecording` and `stopRecording` (`recordings/<name>.mp4`; on the browser `stopRecording` gives `{path, durationMs, frames}`), `{visible, state?, frame?, bottomInset?}` for `keyboardVisible` (`state`, `frame` and `bottomInset` on Android only), `{size, previous, scope, appId?}` for `setTextSize` and `resetTextSize`, the emulation in force for `setDeviceEmulation`, `resetDeviceEmulation` and `getDeviceEmulation` ([below](#device-emulation)), the sampler for `startSampler` and `stopSampler`, and the verdict for the [AI checks](#ai-checks) |
| `artifacts` | screenshot / hierarchy paths relative to `reportDir` |
| `outputs` | for a remote or client-named call, the files its output fields wrote (`outputs/<path>`, relative to `reportDir`); see [outputs](#outputs) |
| `subSteps` | nested results for `repeat`, `retry`, `runFlow` |

**Status bar.** `setStatusBar` (`{"mode": "demo"}`, optionally `time`
`"9:41"` and `battery` `100`, or `{"mode": "live"}`) answers
`UNSUPPORTED` with the message `UNSUPPORTED: status bar override on a
physical iOS device` on a physical iPhone, iPad or Apple TV, and changes
nothing; a browser or the computer device answers `UNSUPPORTED` too.

**Text size.** `setTextSize` (`{"size": "accessibilityLarge"}`, or
`"default"` for `large`; optionally `appId`) sets iOS Dynamic Type until
`resetTextSize` or the session's end. On a simulator it sets the whole
simulator with `simctl ui content_size` and reads it back; `resetTextSize`
sets the size the simulator had before the first `setTextSize`. On a
physical iPhone it relaunches the app under test (`appId`, or the app the
session last launched, else `USAGE`) with
`-UIPreferredContentSizeCategoryName`, and every later `launchApp` carries
the same argument; `resetTextSize` relaunches the app without it, so it
follows the device's own size (`device` in the answer). Both answer
`{size, previous, scope, appId?}`, `scope` being `simulator` or `app`. When
the session ends, a simulator gets its starting size back and a physical
iPhone's app is terminated, never relaunched. Android, the browser, the
computer device and tvOS answer `UNSUPPORTED`.

**Samplers.** `startSampler` (`{"kind": "cpu"|"memory"|"frames", "appId",
"intervalMs"}`) answers `{kind, appId, intervalMs}` and samples in the
background; `stopSampler` (`{"kind"}`) stops it and answers the same fields
on every platform:

```json
{ "kind": "memory", "unit": "bytes", "appId": "com.example.app", "intervalMs": 1000, "durationMs": 10040,
  "count": 10, "min": 201326592, "max": 214958080, "mean": 208273817.6,
  "samples": [ { "atMs": 1003, "value": 201326592 }, … ] }
```

`unit` is `percent` for cpu (of one core), `bytes` for memory (PSS on
Android, resident size on an iOS simulator) and `fps` for frames. Android
samples all three; an iOS simulator samples cpu and memory; frames on iOS
and any kind on a physical iPhone or iPad answer `UNSUPPORTED`. A second
`startSampler` of a kind already running is `USAGE`, and `stopSampler` of
one that is not running fails the step. Detaching stops every sampler.

### Device emulation

`setDeviceEmulation` emulates user preferences and device settings,
`resetDeviceEmulation` puts them back and `getDeviceEmulation` reads what is
in force. All three answer that state as `data`:

```sh
curl -s -H "$H" $C/setDeviceEmulation -d '{"timezone":"America/New_York","mediaFeatures":{"prefers-reduced-motion":"reduce"}}'
curl -s -H "$H" -X POST $C/getDeviceEmulation   # data: {"timezone":"America/New_York","mediaFeatures":{"prefers-reduced-motion":"reduce"}}
curl -s -H "$H" $C/resetDeviceEmulation -d '{"keys":["timezone"]}'
curl -s -H "$H" -X POST $C/resetDeviceEmulation # everything; data: {"mediaFeatures":{}}
```

| key | values | browser | Android | iOS |
| --- | --- | --- | --- | --- |
| `timezone` | an IANA zone, spelled as in the time zone database | `Date` and `Intl` | the device's time zone, with automatic detection off; Android 12 and later | `UNSUPPORTED` |
| `locale` | a BCP 47 tag (`en_GB` is read as `en-GB`) | `Intl`, `navigator.language(s)` and `Accept-Language` | one app's language ([below](#device-emulation-on-android)); Android 13 and later | `UNSUPPORTED` |
| `mediaFeatures`: `prefers-reduced-motion` | `reduce`, `no-preference` | CSS and `matchMedia` | the three animation scales, 0 or 1 | Reduce Motion |
| `mediaFeatures`: `prefers-contrast` | `more`, `less`, `custom`, `no-preference` | CSS and `matchMedia` | `more` and `no-preference`: high-contrast text, and from Android 14 the contrast level | `more` and `no-preference`: Increase Contrast |
| `mediaFeatures`: `prefers-color-scheme` | `dark`, `light` | CSS and `matchMedia` | the night mode | the light or dark appearance |
| `mediaFeatures`: `forced-colors` | `active`, `none` | CSS and `matchMedia` | `UNSUPPORTED` | `UNSUPPORTED` |
| `media` | `screen`, `print` | the CSS media type | `UNSUPPORTED` | `UNSUPPORTED` |
| `touch` | `{enabled, maxTouchPoints}`, 1 to 16 points, 5 by default | `navigator.maxTouchPoints`, `pointer` and `hover`; `enabled: false` reports no touch | `UNSUPPORTED` | `UNSUPPORTED` |
| `safeAreaInsets` | `{top, bottom, left, right}` in whole CSS pixels, 0 when left out | `env(safe-area-inset-*)`; a Chrome without the override answers `UNSUPPORTED` | `UNSUPPORTED` | `UNSUPPORTED` |

- A key that is named replaces its value and every other key stays;
  `mediaFeatures` merges feature by feature, `touch` and `safeAreaInsets`
  are replaced whole.
- `resetDeviceEmulation` takes `keys`: any key above or one media feature's
  name. Without `keys` it resets everything; an empty list is `USAGE`. A key
  that is not set is no error.
- A bad value, a `null`, an unknown key or a set that names nothing is
  `USAGE`, and so is an `appId` without a `locale` or a flow variable that
  expands to nothing. A set that names a key the device cannot emulate is
  `UNSUPPORTED`, and lists each one. Neither changes anything. An Apple TV,
  the computer device and Appium take no key.
- On the browser, Android and iOS, `setDarkMode` and `toggleDarkMode` set
  `prefers-color-scheme` in the same state: they combine with the other
  keys, are answered by `getDeviceEmulation` and are undone by a reset and
  by the end of the session.
- In the answer `mediaFeatures` is always there and another key only while
  it is set. The emulation ends with the session. A local `test` run (one
  with no target) is one session per device: its flows share the emulation,
  and its end undoes it.

On the browser the emulation covers the current tab, across navigations,
each tab `openTab` opens (its first request included) and each tab made
current by `switchTab` or `closeTab`. Its limits:

- It reaches the page and its same-site frames. In a browser leased from a
  hub, a cross-site frame keeps the browser's own values, except
  `Accept-Language`.
- `Accept-Language` and `ontouchstart` change with the next document; every
  other value changes on the open page. After a reset of `touch` in a
  headless browser on a Linux host without a mouse, `pointer` and `hover`
  are `none` until the next document too.
- A tab that is not current may show the browser's own time zone and locale
  until it is made current again.
- A tab that is not current and does not answer (a script in a loop, an open
  dialog) is left alone after at most 2 s, and brought up to date when it is
  made current.

#### Device emulation on Android

It works over adb, without root, and changes the device's own settings, so
every app sees them. The first change of a key reads what the device had;
`resetDeviceEmulation` and the end of the session write that back, a setting
that was not there included. An engine that is killed leaves them, and so
does a device that does not answer within 8 s at the end of the session.

- `locale` is one app's language, as Android's per-app language setting has
  it: the app `appId` names, else the one the session last launched, else the
  session's own. With none of them the call is `USAGE`. The answer names it as
  `appId`. One app holds the locale at a time: naming another puts the
  earlier app's own languages back first.
- Android drops an app's language when the app's data is cleared or it is
  installed again, so set `locale` after `clearState`. The engine does not
  notice: `getDeviceEmulation` goes on naming the locale until it is set
  again or reset.
- `timezone` turns automatic time zone detection off, and its reset turns it
  on again if it was on.
- When the device refuses one key, or the call is cut short (a `runFlow`
  timeout, a client that disconnects), it fails and the keys it had already
  changed go back to what they were, within 20 s.
- How an app shows a setting is its own choice. Chrome's open page follows
  the time zone and the media features; it takes a language into
  `navigator.languages`, not into `Intl`, and can keep it after a reset until
  it is started again.

#### Device emulation on iOS

It changes the device's own settings, so every app sees them, on the page or
screen already open. The first change of a key reads what the device had;
`resetDeviceEmulation` and the end of the session write that back. An engine
that is killed leaves them, and so does a device that does not answer within
8 s at the end of the session: on a phone that `devicectl` reaches slowly (over
the network, say), call `resetDeviceEmulation`, which waits 20 s, before the
session ends.

- A simulator takes them through `simctl`, with either driver. A physical
  iPhone or iPad takes them through `devicectl`, which needs an Xcode whose
  `devicectl device settings appearance` has the options, and a device that
  supports it; otherwise the call is `UNSUPPORTED` and quotes `devicectl`. A
  phone that cannot be reached, or is locked, fails the call like any other
  error.
- `setDarkMode`, `toggleDarkMode`, `assertDarkMode` and `assertLightMode`
  work on a physical iPhone or iPad the same way. An Apple TV simulator takes
  these four, and its appearance is put back too; a physical Apple TV
  answers `UNSUPPORTED`.
- `devicectl` tells light from dark, not that the appearance is Automatic. A
  phone set to Automatic is put back to the appearance it had, not to
  Automatic.
- When the device refuses one key, or the call is cut short (a `runFlow`
  timeout, a client that disconnects), it fails and the keys it had already
  changed go back to what they were, within 20 s.

### Frames

On a browser device, `switchFrame` selects an iframe of the current tab, and
the steps after it work in that frame's document until it is told otherwise.
The frame may be cross-origin, sandboxed (without scripts too) or nested. The
other devices answer `UNSUPPORTED`.

```sh
C=$D/v1/devices/web-1/commands
curl -s -H "$H" $C/switchFrame   -d '{"url":"https://pay.example/card*"}'
curl -s -H "$H" $C/assertVisible -d '{"text":"Card number"}'
curl -s -H "$H" $C/tapOn         -d '{"text":"Pay"}'
curl -s -H "$H" $C/switchFrame   -d '{"top":true}'
```

| Field | Selects |
| --- | --- |
| `url` | the frame whose whole URL this is, or fits when it holds `*` (any run of characters), at any depth |
| `selector` | the `<iframe>` element in the document selected now, by one of `css`, `id`, `testId`, `name`, `title` or `text` (part of its `aria-label` or `title`, in any case) |
| `index` | which match, from 0 in document order; several matches without it fail, and are listed |
| `top: true` | the page itself |
| `timeout` | milliseconds to wait for the frame to attach and finish loading |

- **In the frame** work the steps that name an element (find, assert, wait,
  copy, tap, hover, hold, type, upload, drag), `scroll`, a `swipe` by
  direction, `scrollUntilVisible`, `waitForAnimationToEnd`, the script steps
  and the hierarchy. An element is scrolled into view in the frame and in
  every document above it; one larger than its view, to the step's `point`.
  A tap waits up to 5 s for whatever covers the element, in any of those
  documents, to leave (a closing dialog, a toast). If it stays, the tap fails
  and nothing is pressed.
- **On the page** stay a step at a bare `point`, screenshots, recordings,
  `pressKey`, and `inputText` and `eraseText` with no selector (they go to
  whatever has the focus), `setViewport`, `addInitScript`,
  `removeInitScript`, cookies, network mocks and tabs. An init script runs in
  a frame's documents only with `allFrames`.
  The network log, its waits and [holds](#held-requests) cover the page and all
  its frames, whichever is selected. An element's `bounds` are the page's too, so `mask` covers it
  in a screenshot.
- **The selection follows the frame** through its own navigations. It ends,
  back on the page, with `openLink`, `openBrowser`, `launchApp`, `stopApp`,
  `killApp`, `back`, `openTab`, `switchTab`, `closeTab` and the end of the
  session. Once the page has removed the frame, each step in it fails and
  says that it is gone, until `switchFrame` selects another or `top: true`.
  A tap that itself removes or replaces the frame, or sends the whole page
  elsewhere, succeeds.

Its limits:

- `selector` does not find `<object>` and `<embed>` documents, or iframes in
  closed shadow roots; `url` does.
- `url` waits up to 2 s, or half of a `timeout` under 4 s, for a frame that is
  too busy to say which frames are inside it, and then chooses without those.
- A `loading="lazy"` iframe loads only near the view, so `switchFrame` scrolls
  to one it names. By `url` that is by the element's `src`, not by the address
  it redirects to.
- Console capture, network mocks and `setDeviceEmulation` do not reach a
  cross-site frame of a leased browser. A [hold](#held-requests) does, but for
  the limit named there.
- `cropOn` returns the whole page on the browser, in a frame or not.
- While no frame is selected, a step acts inside a same-origin iframe as
  before.

### A pointer or a key held between commands

`pointerDown`, `pointerMove` and `pointerUp` split a press into three
commands, so whatever runs between them (`assertVisible`,
`waitForAnimationToEnd`, a screenshot, `evalBrowserScript`) reads the page
while the pointer is still down. The browser driver (`cdp`, `--platform
web`) keeps what is held per attachment; the commands are:

| command | body | CDP |
| --- | --- | --- |
| `pointerDown` | `{"point": "x, y"}` or `{"x", "y"}`, optional `"pointerType": "mouse"` (default) or `"touch"`; bare: `"120, 340"` | mouse: `Input.dispatchMouseEvent` `mouseMoved` to the point, then `mousePressed` (left button, `buttons: 1`); touch: `Input.dispatchTouchEvent` `touchStart` |
| `pointerMove` | a point as above, optional `pointerType` and `steps` (default 1, at most 1000) | `steps` evenly spaced `mouseMoved` events with `buttons: 1` while held (`buttons: 0` for a free mouse, which moves as a hover), or `touchMove`, the last at the point |
| `pointerUp` | optional point (default: where the pointer is) and `pointerType` (must match the held one); no body is fine | a move to the point when it names one, then `mouseReleased` (`buttons: 0`) or `touchEnd` |
| `keyDown` | `{"key": "shift"}`; bare: `"shift"` | `Input.dispatchKeyEvent` `rawKeyDown` (`keyDown` for a letter or digit) |
| `keyUp` | `{"key": "shift"}` | `Input.dispatchKeyEvent` `keyUp` |

A point is `"x, y"` in CSS pixels of the viewport, `"x%, y%"` of its
size, or the numbers `x` and `y`; one off the viewport is `COMMAND_FAILED`.
While a pointer is held, the viewport is that of the tab it was pressed on,
also when another tab has become the current one.
`key` is `shift`, `ctrl`, `alt` or `meta` (and their aliases `control`,
`option`, `cmd`, `command`, `win`), a [`pressKey`](commands.md#presskey)
name (`enter`, `tab`, `space`, `escape`, `up`, …) or one letter or digit.
A held modifier goes with every later mouse, touch and key event, so
`keyDown shift` + `pointerDown` is a shift-drag.

```sh
curl -s -H "$H" $C/pointerDown -d '{"x":120,"y":340}'
curl -s -H "$H" $C/pointerMove -d '{"x":320,"y":340,"steps":10}'
curl -s -H "$H" $C/assertVisible -d '{"text":"Drop here"}'   # mid-drag
curl -s -H "$H" -X POST $C/pointerUp
```

These fail the step (`COMMAND_FAILED`, the press left as it was): a
`pointerDown` while a pointer is held ("a mouse is already held at (120,
340); release it with pointerUp first"), a `pointerUp` with nothing held
("no pointer is held"), a `pointerMove` or `pointerUp` whose `pointerType`
is not the held one's, a touch `pointerMove` with nothing held, a
`keyDown` of a key already held and a `keyUp` of one that is not.
Detaching (or the session ending) releases a held pointer and keys before
the browser closes. Android, iOS and every other driver answer
`UNSUPPORTED` ("pointerDown: only the browser driver (cdp, --platform web)
holds a pointer down between commands; the ios driver does not").

### Network log

A browser session (`cdp`) records the network traffic of its tabs, with
their frames, workers and popups, from before the first page loads. Nothing
has to run beforehand: read what a tap sent after the tap.

```sh
curl -s -H "$H" -X POST $C/getNetworkLog -d '{"url": "*/api/*", "types": ["request", "response"]}'
```

```json
{ "entries": [
    { "seq": 41, "time": "2026-12-24T22:36:00.344Z", "type": "request", "requestId": "812.7", "url": "https://example.com/api/items",
      "source": "page", "tab": 1, "method": "POST", "resourceType": "Fetch", "headers": { "Cookie": "…" }, "postData": "{}" },
    { "seq": 42, "time": "2026-12-24T22:36:00.391Z", "type": "response", "requestId": "812.7", "url": "https://example.com/api/items",
      "source": "page", "tab": 1, "method": "POST", "status": 201, "mimeType": "application/json",
      "headers": { "Set-Cookie": "…" }, "finished": true, "timing": { "responseMs": 46.8, "finishedMs": 47.1 } } ],
  "nextSeq": 43, "dropped": 0 }
```

- An entry's `type` is `request`, `response`, `failed` or `webSocket`
  (`event` `created`, `handshake`, `frameSent`, `frameReceived`, `error`,
  `closed`). A redirect is one `requestId` with a request and a response for
  each hop. `mocked` marks what `mockNetwork`, or a release with
  `fulfill`, answered, and `blocked` what `blockNetwork`, or a release with
  `fail`, refused. `hold` is on a request that was [held](#held-requests).
- `since` answers the entries from that `seq` on, and `nextSeq` is the
  `since` that reads on. `{"entries": false}` answers only `nextSeq`: a mark
  to take before an action.
- One HTTP answer holds at most 8 MB of entries, over all its steps; past
  that `more` is true, and `waitForResponse` leaves out the response's body
  (`bodyError` says so), then the request's (`postDataTruncated`); its URLs
  and headers are always answered. `dropped` counts entries from `since` on that the log
  had let go.
- `clearNetworkLog` empties the log and answers `{"nextSeq"}`; `seq` goes on
  from there.
- `waitForResponse` waits for the response to a request of the current tab,
  its frames and workers that matches `url` (and `method`), and answers
  `{"request", "response"}`. With `since` the request must be at or after it,
  so one already answered counts; without, any response that arrives after the
  step starts. A request that fails does not end it, not even one that broke
  off after its headers, since a page may retry: the timeout's error counts
  and names the failures. A response whose request the page itself canceled
  counts. Without `body` the step answers when the headers arrive, so a
  response still running then (`finished: false`) can break off later.
  `"outcome": "failed"` waits for a failure and `"any"` for either; both
  answer a failure as `{"request", "failed"}`. `"body": true` waits for the
  response's end and its body, and needs the attach's `bodies`; a body the
  log never keeps (a redirect, an image, a stream) is a `bodyError` at once.
- `waitForRequest` takes `since` too. Its data is then the request body as the
  log has it, cut at `maxPayloadBytes`, and the step's message says so.
- `waitForResponse` and `waitForRequest` pass over a CORS preflight, the
  `OPTIONS` the browser sends to the same URL before some cross-origin
  requests, unless `method` is `OPTIONS`. `getNetworkLog` has it.
- A `url`, `method` or `ignore` pattern of these steps is `USAGE` when a
  `${…}` or a set `$NAME` in it expands to nothing, blanks or only asterisks,
  whatever the rest of the pattern is.
  (`waitForRequest` without `since` takes an empty `method` as any.)
- `waitForNetworkIdle` waits until at most `maxInflight` (0) requests of the
  current tab, its frames and workers have been running for `idleMs` (500),
  counted from the step's start, and answers `{"idleMs", "inflight",
  "nextSeq"}`. An `idleMs` that is not less than the step's `timeout` is
  `USAGE`. WebSockets and event streams do not count, nor do requests
  that match an `ignore` pattern. At the timeout it fails, naming up to 5 of
  the requests still running without their query.
- The log keeps the newest 10,000 entries and 32 MB, cuts `postData` and
  WebSocket payloads at 64 KB, and marks what it cut (`…Truncated`). The
  attach's [`extra.networkLog`](#post-v1devicesidattach) sets these. With `bodies: true` it
  also keeps the bodies of documents, XHR and fetch responses, up to 1 MB
  each; one it could not read has `bodyError`.
- **Entries hold credentials** (cookies, `Authorization`, bodies) as sent.
  They go to the caller only: never into a report, a log or an audit record,
  and a variable their `output` set is not in `runShell`'s environment. That
  holds for `waitForRequest` with `since`; without it the variable is there.

A tab that crashed or closed, or a browser that is gone, is not quiet:
`waitForNetworkIdle`, `waitForResponse` and `waitForRequest` with `since` fail
at once and say so, also in the middle of a wait: only what Chrome told before
the crash or the close counts. Chrome can report the requests that a crash, or
the close of a tab, cut off a few milliseconds before the crash or the close
itself, so a wait for a failure, a body or a very short quiet can still be
answered in that moment. The next wait then fails with "the tab crashed" or
"the tab or the browser closed". A crashed tab works again once
`openLink`, `openBrowser` or `launchApp` loads a page in it (a download or a
204 loads none), and `getNetworkLog` still reads what was recorded. Until then
its failed steps have no screenshot or hierarchy, and a step that needs the
page (a tap, `back`) can run into the stall limit. `clearState`, alone or in
`launchApp`, fails there at once and clears nothing: open a page of the site
with `openLink` first, then do it again.

When the browser could not turn the recording on, the steps say so instead of
taking the log for silent: all of them fail when nothing is recorded. When one
frame, worker or tab is not, `getNetworkLog` fails (`{"entries": false}` does
not) until that one is gone or recorded, `waitForNetworkIdle` does not count
its tab as quiet, and the timeout of `waitForResponse` and `waitForRequest`
names it.

Its limits: a request a page makes while it is being left (a `sendBeacon` in a
`pagehide` handler) may be missing, so check such a request at the server; a
WebSocket's `source` is its page's or worker's, and one in an iframe may read
`page`; past 10,000 requests running at once the oldest is no longer followed;
the script of a worker the page terminated counts as running until the server
answers it, because the browser goes on asking for it; so does a `fetch`
answered with `Cache-Control: no-store` whose body the page never reads, while
the page stays: name it in `ignore`, or read the body. While
`setNetworkConditions` is in force, a page may see an `online` and an
`offline` event when a frame or popup of its closes.

Android, iOS and every other driver answer `UNSUPPORTED`.

### Held requests

On a browser, a test can hold a request the page sends, check what the page
shows meanwhile, and settle the request in a later step: let it go on, answer
it, or fail it. The request does not reach its server while it is held.

```sh
curl -s -H "$H" $C/holdNetwork        -d '{"name": "save", "url": "*/api/items", "method": "POST"}'
curl -s -H "$H" $C/tapOn              -d '{"text": "Save"}'
curl -s -H "$H" $C/waitForHeldRequest -d '{"name": "save"}'      # its url, method, headers and body
curl -s -H "$H" $C/assertVisible      -d '{"text": "Saving…"}'
curl -s -H "$H" $C/releaseNetwork     -d '{"name": "save"}'      # {"released": 1}
curl -s -H "$H" $C/assertVisible      -d '{"text": "Saved"}'
```

In a flow, here with a failure in place of the answer:

```yaml
- holdNetwork: {name: save, url: '*/api/items', method: POST}
- tapOn: Save
- waitForHeldRequest: save
- assertVisible: Saving…
- releaseNetwork: {name: save, action: fail, reason: ConnectionRefused}
- assertVisible: Could not save
```

| Step | Fields | `data` |
| --- | --- | --- |
| `holdNetwork` | `name` and `url` (required), `method`; `count`: `1` (default) or `all`; `holdTimeoutMs`: 1 to 600000, default 60000 | none |
| `waitForHeldRequest` (bare value: `name`) | `name` (required); `index` (default 0, the oldest), for a hold of `count: all`; `timeout` (default 30000); `output` | `{"url", "method", "headers", "postData", "postDataTruncated"}` |
| `releaseNetwork` (bare value: `name`) | `name` (required); `action`: `continue` (default), `fulfill` or `fail`; `count`: `1` or `all` (default); `response`: `{"status", "headers", "body"}`, with `fulfill` only, `status` 200 to 599, default 200; `reason`, with `fail` only, default `Failed` | `{"released"}`: how many requests it settled |

`url` and `method` match as [`mockNetwork`](commands.md#mocknetwork)'s do.
`reason` is a name of CDP's
[`Network.ErrorReason`](https://chromedevtools.github.io/devtools-protocol/tot/Network/#type-ErrorReason),
such as `ConnectionRefused`, `TimedOut` or `InternetDisconnected`. A value that
a step does not take is `USAGE`.

- **Which request.** Of two holds that match a request, the older takes it. Two
  `count: 1` holds on one URL therefore take the first and the second request, and
  can be released in either order. A CORS preflight is not held unless `method`
  is `OPTIONS`. Each hop of a redirect that matches is held again.
- **Waiting** changes nothing: `waitForHeldRequest` answers the same request
  each time until that is settled. It fails at once when the hold is over.
- **Releasing** with `count: all` settles all that is held and ends the hold.
  With `count: 1` it settles the oldest, and a hold of `count: all` goes on
  taking requests. So does one that has nothing when it is released: the release
  fails, and `clearNetworkMocks` drops the hold. When the browser does not
  confirm some of the requests in time, or refuses to settle them, the step fails
  and says how many it settled. Those others stay held. While a release of all is
  under way a hold of `count: all` takes nothing: a request that matches meanwhile
  goes on, and should the release fail, its error and the hold's next ones say how
  many did. A hold of `count: 1` takes the next request when the page gives the
  first one up before the browser has confirmed its release. Once the browser
  confirms, the hold is over and that request goes on.
- **Names** belong to the session, not to a tab, so a release works from any
  tab. `holdNetwork` fails when a hold of that name holds a request; any other
  hold of that name it replaces. A `holdNetwork` that fails lets go of what it had
  already taken, and the hold it was to replace stays in force. That one takes
  nothing while the step runs, and its next error says how many requests it missed.
  `holdNetwork` fails too when its own hold is over before the step is: its tab
  closed, say.
- **Mocks and blocks.** A hold comes before both. A request that `continue` or
  the timeout lets go then meets the mocks and blocks in force at that moment.
- **Errors** are `COMMAND_FAILED`. An unknown name fails at once. A release with
  nothing to settle fails and says why: no request came, the timeout let it go,
  the page canceled it or left, or an earlier release settled it.
- **In the [network log](#network-log)** the request's entry has `hold`:
  `{"name", "state", "heldMs"}`. `state` is `held`, and then `continued`,
  `fulfilled`, `failed`, `timedOut`, `canceled` (the page gave the request up) or
  `cleared` (by `clearNetworkMocks`). `heldMs` comes with the outcome.
- **The data holds credentials** as sent, and goes to the caller only, as the
  network log's does. `postData` is cut at the log's `maxPayloadBytes`.

**No request is held for ever.** Each goes on by itself `holdTimeoutMs` after it
was held. A hold of `count: 1` is then over; one of `count: all` takes the next.
`clearNetworkMocks` lets all held requests go on and drops every hold, mock and
block. When the session ends (a detach, the end of a lease, or a caller that is
gone), a held request is failed at once and never reaches its server, and so is
each one that a hold matches from then on.

**A hold outlives its flow.** `holdTimeoutMs` counts from a request's pause, so a
hold that has taken nothing stays in force until the session ends, and so does one
of `count: all`. The flows of one local run share a browser: a flow that fails
before its `releaseNetwork` would leave a hold that takes a request of the next
flow. End each flow that holds requests with `clearNetworkMocks`, in the hook that
runs after a failure too:

```yaml
url: http://localhost:8080/
onFlowComplete:
  - clearNetworkMocks
---
- holdNetwork: {name: save, url: '*/api/items', method: POST}
```

**When the page gives a request up**, by canceling it, leaving or reloading, the
request is no longer held, and a hold of `count: 1` takes the next that matches:
the same request after a reload, say. Its `state` is then:

- `canceled` when the page canceled it, and when Chrome dropped it with the page,
  as it does with a plain `fetch` at a reload.
- `continued` when the page left by itself and Chrome still had the request: a
  beacon, a `keepalive` request, or any request of a page that Chrome keeps for
  `back`. It goes on, as it would without the hold.
- `canceled` for all of them after an `openLink`, which stops the page's loading
  before it leaves. Chrome still sends a beacon then.

`continued` on a request whose page, frame or tab is gone means that Mason no
longer holds it, not that the server got it: Chrome may have canceled it. When it
matters, check at the server.

**What a hold covers**: the tab that is current at `holdNetwork`, with its frames
and dedicated workers, also those that start later, and frames that run in a
process of their own, as cross-site ones do in a leased browser. Mocks and blocks
do not reach these last, so a request that `continue` lets go there goes to its
server. When Chrome does not let Mason hold the requests of such a frame, the
timeout of `waitForHeldRequest` names it. A hold does not cover:

- Popups and other tabs (switch to the tab first, then hold), shared workers and
  service workers. A request of the page that its service worker answers with a
  `fetch` of its own is the worker's, and is missed too; one that the worker leaves
  alone is held.
- The script of a worker that another worker starts.
- What a frame fetches after it has gone back to the page's own site, in a leased
  browser: a payment frame that returns to the shop, say. While it showed another
  site it had a process of its own, and Chrome pauses nothing that the page it
  comes back with fetches. Such a request goes to its server, and
  `waitForHeldRequest` times out. `mockNetwork` and `blockNetwork` miss it too. A
  frame that goes to another site, or on to a third one, is covered.
- WebSockets: a `url` that starts with `ws:` or `wss:` is `USAGE`. To keep a page
  from connecting again, hold the HTTP request it makes before that, or wrap
  `WebSocket` with an [init script](#init-scripts). An `EventSource` can be held.

Its limits:

- A session runs one step at a time. An `openLink` whose document, or a script
  the page loads with, is held does not return before the request goes on or the
  step [stalls](#browser-stalls), and a release sent meanwhile waits behind it.
  Start such a navigation with a tap or a script instead.
- While the page's own navigation is held (a form's POST, a link,
  `location.href`), Chrome answers nothing about the page, just as when a server
  is slow to answer a navigation. A step that reads or touches the page
  (`assertVisible`, `tapOn`, `evalBrowserScript`, `takeScreenshot`) then waits
  until `holdTimeoutMs` lets the request go or, with a longer hold, until the
  step itself fails or [stalls](#browser-stalls). The release after it works only
  in the second case.
  Before the release, use only steps that leave the page alone, such as
  `waitForHeldRequest` and `getNetworkLog`. Their screenshots wait in the same
  way: with `artifacts: all` each step takes one before and after it, so use
  `on-failure` or `none` there, and with `on-failure` a step that fails, such as a
  `waitForHeldRequest` that times out, still takes one. To check what the page showed
  meanwhile, release with `action: fulfill` and `response: {status: 204}`: the
  page then stays as it is, and the request never reaches its server.
- A held synchronous `XMLHttpRequest` stops the page's thread. The `tapOn` whose
  handler sends it returns only when `holdTimeoutMs` lets the request go. Where
  the page sends it from a timer (`setTimeout`), the tap returns and the release
  works, but a step between them that reads the page waits in the same way.
- While a hold of `count: 1` has its request, each further request that matches
  waits up to 500 ms, in case the page gave the first one up, and then goes on.
- The script of a worker that the page terminates stays `held` until a release or
  the timeout, because the browser does not say that it is no longer wanted.
- `waitForNetworkIdle` counts a held request as running; `ignore` leaves it out.
- A session holds at most 1000 requests, and at most the log's `maxBytes` of
  their URLs, headers and bodies. A request past that goes on, and the hold's next
  error says so.
- At the end of the session, a request that the page first makes while the
  browser is already closing can still go out. When the browser does not confirm
  within 2 s that the held requests have failed, or a step is stuck while there
  is a hold, it is killed in place of closed. A caller's own profile
  (`extra.userDataDir`) stays, but may lack what the browser had not yet written
  to it, such as the newest cookies.

Holds need the network log: where that could not be turned on, the steps fail as
the log's do. Android, iOS and every other driver answer `UNSUPPORTED`.

### Init scripts

An init script runs in each new document of a browser session (`cdp`), before
the document's own scripts: on the start URL, after every navigation and
reload, and in tabs that `openTab` or the page opens. Use one to replace an
API the page calls on load (`getUserMedia`, say) or to set a flag it reads.

```sh
curl -s -H "$H" $D/v1/devices/web-1/attach -d '{
  "platform": "web", "appId": "http://localhost:8080/",
  "extra": { "initScripts": [
    { "name": "marker", "source": "window.__marker = 1" },
    { "name": "mic", "file": "blob:sha256:<hex>/fakeMic.js", "allFrames": true },
    "blob:sha256:<hex>/audioTap.js"
  ] }
}'
curl -s -H "$H" $C/addInitScript -d '{"name": "marker", "script": "window.__marker = `v${2}`"}'
curl -s -H "$H" $C/removeInitScript -d '"marker"'
```

In a flow:

```yaml
- addInitScript: {name: marker, script: "window.__marker = `v${2}`"}
- addInitScript: {name: mic, file: fakeMic.js, allFrames: true}
- removeInitScript: marker
```

An entry of the attach's `extra.initScripts`:

| key | |
| --- | --- |
| `source` or `file` | exactly one: the script's text, or its file. A `file` is a `blob:` ref to an [uploaded file](#blobs-uploaded-files); a local caller may give the path of a regular file instead. A relative path starts from the attach's `flowDir`, and without one is `USAGE`. An entry that is a string is a `file` |
| `name` | what `addInitScript` and `removeInitScript` know the script by, at most 128 characters; optional. Two entries with one name are refused |
| `allFrames` | `true` runs the script in every frame; left out, only in each tab's top document |

`addInitScript` takes a `name`, one of `script` (the text) and `file`, and
`allFrames`. Both steps take effect from the next document of every tab;
documents already open keep what they have. The answer's `message` counts the
tabs and frames that did not answer in time (a busy page, a crashed tab), which
follow from their next document. If the current tab does not answer within the
step's `timeout` (5 s by default, more when large scripts are on their way),
`addInitScript` fails and the script is withdrawn, while `removeInitScript`
succeeds and counts it. On a crashed current tab `addInitScript` fails at once:
open a page there first.

- **Order.** Scripts run in the order they were added. `addInitScript` with a
  name in use replaces that script, and the new one runs last. A replacement
  that fails keeps the old script, which then runs last.
- **Limits.** 4 MiB a script, and 32 scripts and 16 MiB together in a session,
  in bytes of UTF-8. Past one, the attach or the step is `USAGE`. A JSON body
  holds at most 32 MiB, so send large scripts as blobs. The `source` texts in a
  [lease request](#post-v1leases)'s `attach` hold at most 64 KiB together:
  lease without the scripts, then attach with them.
- **The text is the browser's.** `${...}` in a script, inline or in a file, is
  never expanded; in a step's `name` and `file` it is.
- **A step's relative `file`** starts from the directory of its flow. In
  `POST .../commands/addInitScript` and `POST .../steps` it starts from the
  attach's `flowDir`, not from `cwd`, and without a `flowDir` from the daemon's
  own working directory: give an absolute path there. A
  [remote caller](#remote-callers) uploads the file.
- **Without `allFrames` a script runs inside a block.** Put what the page is to
  see on `window`. A top-level `const`, `let`, `class`, `async function` or
  generator function stays in the block and does not become a global (a plain
  `function` and a `var` do), and a leading `"use strict"` has no effect.
- **Errors.** A script that throws or does not parse fails neither the attach
  nor the step. In the first tab the error shows in `getConsoleLogs` and fails
  `assertNoJSErrors`.
- **Not covered.** A document restored from the back/forward cache keeps what it
  had, and workers run no init scripts.
- **Attaching again.** An attach that finds the device attached keeps the
  session's scripts and ignores its own. The scripts end with the session. When
  a client attaches again by itself, after a hub restart, it brings back the
  attach's scripts, not those `addInitScript` added. `leases.json` keeps no
  script's text, so another process can attach again only when every script was
  given as a `file`; otherwise its command is `USAGE`, naming the scripts.
- **Cost.** Each tab gets its own copy of every script, and with `allFrames` so
  does each separate-process frame: 16 MiB on a page with 20 cross-site iframes
  takes about 3 s and 4.5 GB of memory more. In same-process frames the browser
  parses the script again each time. Keep large scripts few.
- **The audit log** keeps the first 4,096 characters of an `addInitScript`'s
  `script`, as for `evalBrowserScript`.

Only the browser runs init scripts. An attach of any other device with
`extra.initScripts` is `USAGE`, and the two steps answer `UNSUPPORTED` there.
An engine older than this feature ignores `extra.initScripts`.

### AI checks

`assertWithAI` (`{"assertion": "…"}`) and `assertNoDefectsWithAI` (whose
assertion is built in) judge a screenshot the daemon that owns the device
takes, with the keys described in [config.md](config.md#ai). The screenshot
is a settled frame, captured as `assertScreenshot`'s is: the daemon
re-captures until two frames in a row are within 0.5% of each other and
judges the last one, so an animation, a push transition or a fading scroll
indicator is not judged half drawn. A screen that never settles (a spinner,
a video) is judged on the last frame after 2 s, so the settle adds up to
2 s to the step; a still screen costs one extra capture. A failed first
capture fails the step; a failed re-capture keeps the frame already held.
Jev answers
first; Claude Haiku, Sonnet and Opus follow while each answer is unsure or
below its threshold. Every verdict is a successful step: `pass`, `fail` and
`unsure` all answer `ok: true` with the verdict in `data`, and only a
missing screenshot or a bad step fails:

```json
{ "verdict": "pass", "confidence": 0.91, "model": "claude-haiku-5-5", "observed": "A sign-in form with an email and a password field",
  "costUsd": 0.0021,
  "escalations": [ { "model": "jev-1.14.0", "confidence": 0.55, "costUsd": 0.00001, "reason": "below-threshold" },
                   { "model": "claude-haiku-5-5", "verdict": "pass", "confidence": 0.91, "costUsd": 0.0021 } ] }
```

`escalations` lists each model asked, with its answer, cost and, when it
did not stop the waterfall, a `reason`: `below-threshold`, `error` (with the call's `error`),
`no-key` (the daemon has no key for it), `budget` (`budgetUsd` would be
exceeded) or `unsupported` (Jev, skipped by a check with a `reference`).
`model` is empty when no stage answered. Options:
`budgetUsd` and `thresholds: {jevPass, jevFail, haiku, sonnet, opus}`
(defaults 0.7, 0.3, 0.7, 0.7, 0.7).

**Comparing with a reference.** `assertWithAI` takes `reference`, an image
(PNG or JPEG) the screen is compared with: `{"assertion": "the same Settings
rows in the same order and with the same toggle states", "reference":
"settings.png"}`. The assertion then says what must match and what may
differ. The Claude stages get both images, the reference first and then
the settled capture, each scaled on its own to Claude's size and neither
masked, under a prompt that compares them; `pass` means the statement holds
between the two. Jev judges one image, so it is skipped: the first
escalation is `{"model": "jev-1.14.0", "reason": "unsupported", "costUsd":
0}` and the waterfall starts at Haiku. The budget estimate of each Claude
stage counts both images. `reference` is a file field: a path relative to
the flow (or the daemon's working directory for a one-shot), used as given
with no extension added, or a `blob:` ref; the CLI and the JS clients
upload a local file to a hub, `maestro-d pack --flow` packs it, and a
[remote caller](#remote-callers) may name only a file it uploaded. A
missing or unreadable reference, one that is not an image, and a path that
escapes the flow's directory and the project root answer `USAGE`, before
the screen is captured when the file is missing. `assertNoDefectsWithAI`
has no `reference` (`USAGE` "assertNoDefectsWithAI has no field
"reference"").

Unknown `{name}`: `USAGE`. A value the parser rejects (unknown field, wrong
type): `USAGE` with the parser's message. The step failing: `COMMAND_FAILED`
with `error.step`, `error.details.screenshot` and `error.details.hierarchy`
when artifacts were captured.

#### Browser stalls

On `web`, a command that has not returned within its own waits (its find
timeout, default 17 s, a `duration`, a `timeout`, a navigation's page load,
and up to 2 s to read [the page's size](#the-browsers-viewport)) plus the stall limit (`extra.stallTimeoutMs`, default 60 s) answers
`COMMAND_FAILED` "browser command tapOn stalled for 1m17s; the screen and
window state were captured" at once. A longer command raises its limit
with its own `timeout`. `evalBrowserScript` and `runBrowserScript` run for
as long as the script takes, with no stall limit, unless they name a
`timeout`: then they stall past that `timeout` plus the stall limit. The
command is left to finish: the next one waits for it up to its own limit and answers a stall too while it
is still stuck, and the screenshot and hierarchy routes answer "browser is
stalled on tapOn" without waiting. Detach kills the browser within about
10 s. A stall, and in a headed browser a command whose own bounded wait
ran out (`context deadline exceeded`, not "element not found"), capture
the whole screen (one PNG per display) and the browser window's state; a
stall's replace the after-screenshot and hierarchy, which would go through
the stuck page, and a run-out wait's sit beside them. They are saved only
when the step's artifacts are kept (on failure or always); under `never`
nothing is captured, and the stall's message ends at "stalled for 1m0s".
`error.details.stallScreens` lists the PNGs
and `error.details.stallWindow` names a JSON file with `state` (`visible`,
`covered` with `coveredBy` and `coveredFraction`: another app's normal, floating or panel window in front; the Dock, Notification Center, the menu bar and its status items never cover, `minimized`, `hidden` (another Space, the app hidden, a locked screen),
or `headless`), CDP's `cdpState` and `bounds`, `screenRecording`
(`granted` or `denied`: denied, macOS shows the capture only the wallpaper
and the menu bar), `screenLocked` and `error` for what could not be
captured. Both are report-relative paths, fetched with
`GET /v1/devices/{id}/artifacts/{path}`. The window list comes from the
`MaestroDWindows` helper, built with `xcrun swiftc` on first use; away from
macOS the state is CDP's alone and there is no screen capture.

#### The browser's viewport

A `web` session opens its pages at its own viewport: the attach's
`extra.windowSize`, until `setViewport` gives it another or `setOrientation`
turns it:

```sh
curl -s -H "$H" -H 'Content-Type: application/json' \
  -d '{"width": 390, "height": 844, "deviceScaleFactor": 3, "mobile": true}' \
  $D/v1/devices/web-1/commands/setViewport
```

| key | |
| --- | --- |
| `width`, `height` | required: whole CSS pixels, 1 to 10000 |
| `deviceScaleFactor` | device pixels per CSS pixel, above 0 and at most 5; left out, the browser's own |
| `mobile` | `true` lays pages out as a phone's browser does (the viewport meta tag, overlay scrollbars); left out, `false`. Touch is [`setDeviceEmulation`](#device-emulation)'s |

Each call states the whole viewport, and any other value or key is `USAGE`
and changes nothing. It resizes the current tab at once, every tab `openTab`
makes later, and the other tabs the session has sized when they are next
used, across navigations, to the end of the session. A tab or window the page
opens itself (a `target=_blank` link) keeps its own size until `setViewport`
or `setOrientation` runs on it. A caller
that leased the browser can use it like any command. A device that is not a
browser answers `UNSUPPORTED`. A page that does not take the size within 2 s
fails the command: the session keeps the viewport it had, and a page that
takes the size later is put back by the next command that uses it.
`setOrientation` waits longer for a busy page, up to the stall limit.

Another DevTools client on
the same page (a test harness's own CDP session, say) can resize it with
`Emulation.setDeviceMetricsOverride`, and the session follows:

- Before a command uses the page, it reads the page's size. Points and their
  bounds check, swipes and scrolls, screenshots, masks, recordings and
  streams all use the size the page has then, with its pixel ratio and
  mobile layout. A screenshot is still the whole page, laid out at that
  width. A mobile page's is as wide as its screen: what the page has beyond
  that is not in it, and a page panned sideways or pinched shows as it is.
  A screenshot that gets no picture fails soon after the stall limit.
- When the other client clears its size or disconnects, the next command,
  screenshot, recording or stream that uses the page gives it the session's
  own viewport back, ratio and mobile layout included. Until then the page
  has the size of the browser's window, or, in a headed window that draws
  nothing (a locked screen), a size it had before.
- A new size is taken for the other client's once it has stayed for 0.2 s and
  the page has drawn, so the first command after a resize takes that much
  longer (up to 0.7 s on a page that draws nothing: a tab behind another, or
  a headed window on a locked screen). For a tab just switched to, only the
  points' bounds follow at once.
- A size the other client let go of does not stay on the next document, also
  when it lets go while the page is being left, nor on a page that comes back
  from the browser's back/forward cache. The first command after that gives
  the page the session's own viewport.
- A tab that crashed takes `setViewport` and `setOrientation` at once, for the
  page opened in it next. While another client holds the tab, that page may
  have the client's size instead, or the session's own until the client sends
  a new one.
- A tab that crashes during a screenshot of it, while another client holds its
  size, normally ends the whole browser, with every tab in it: the session must
  then be attached again. Any other command under way at that moment on a page
  at another client's size may do so too, rarely.
- Points, swipes and scrolls are in the page's own CSS pixels. A mobile page
  without a viewport meta tag, laid out 980 pixels wide on a 390 pixel
  screen, takes `x` up to 980, and so does a page the browser has zoomed. The
  browser's zoom is not taken for a resize.
- A tab `openTab` makes has the session's own viewport. A window the page
  opened itself keeps the size it opened with until `setViewport` or
  `setOrientation`, whose sides are then the session's. Let go by another
  client, it is back at its window's size.
- `GET /v1/devices/{id}/state` (its `orientation`) and `…/info` (its screen
  size) do not read the page: they answer what the last command found.
- Commands that do not need the page's size (cookies, location,
  permissions, console and network ones, dialogs, `waitForDownload`) do not
  read it, so a busy page does not hold them up. A page that does not answer
  the read within 2 s, or 0.1 s before a command that leaves it, does not
  fail the command: it runs with the last size known.

Some cases cannot be told apart from others. A mobile layout of precisely the
window's outer size is followed as a desktop one. When the other client lets
go of a desktop size that is precisely the content size of the browser's
window, at the display's own pixel ratio, nothing changes on the page, and it
keeps that size. And on a page that draws nothing, a size is taken for the
other client having let go when it is precisely that content size, when that
client set it with `dontSetVisibleSize`, or when the window itself was resized
since. The same goes for a size as wide as that content and no higher that the
other client sets a second time while a command is working out the page's size
(up to 0.7 s). A page that leaves for another document, or draws nothing, as its client
lets go keeps that client's size until it is resized when its window is resized
meanwhile, or has a panel beside the page. So does a page whose client lets go
during a screenshot of it, when that client's size, or the picture's in
the display's pixels, is as wide as the window and no higher, or when the window
was resized since the tab opened. In a tab behind another that had a screenshot
taken there, a change of only the mobile layout is not seen until the tab is in
front.

Do not resize the page while Mason takes a screenshot or looks up a mask's
element. A size, pixel ratio or mobile layout that the other client sets
meanwhile can be lost: the page then has what it had before. One as wide as the
browser's window and no higher looks like a let-go: the page then has the
session's own viewport, or in a window the page opened, that window's size.
Sending the same metrics again changes nothing, since the browser skips them:
clear them first, or send others. A let-go is followed there too, but one in the moment in which
the screenshot begins or ends can be missed, and the page then keeps that
client's size: set one and clear it again.

A [recording or a stream](streaming.md#the-browsers-stream) that is running
keeps the frame size it started with.

### `POST /v1/devices/{id}/steps` — a batch

```sh
curl -s -H "$H" $D/v1/devices/FAKEPIXEL0002/steps -d '{
  "steps": [ {"launchApp": "co.edgesecure.app"}, {"tapOn": "Login"}, "back" ],
  "continueOnError": false
}'
```

`steps` is a JSON list of steps (or `yaml` a string holding the YAML list,
or `bundle` an uploaded [flow bundle](#flow-bundles) whose root file is the
step list).
Each entry is `{"<command>": <body>}`, where `<body>` is what the single
command route takes, so the same field checking applies; a bad field reports
which step it was in (`step 2: tapOn has no field "txt"`).
Steps run in order in the device's session; the first failure stops the
batch unless `continueOnError` is set. Either way the response is a
batch result — `results` holds every step that ran, `error` is the first
failure and the status is its code's (`422` for `COMMAND_FAILED`):

```json
{
  "ok": true, "exitCode": 0,
  "device": "FAKEPIXEL0002",
  "results": [ {step result}, {step result}, … ],
  "passed": 2, "failed": 1, "skipped": 0
}
```

A batch's `outputs` collects every result's `outputs`.

With `bundle`, the daemon builds the bundle (below) and runs its root file's
steps with the session's flow directory set, for that call only, to the
root file's own directory, so relative `runFlow`, `runScript` and
`addMedia` resolve inside the bundle as they would beside the file; the
session's flow directory is restored afterwards.

Query `wait` and `cwd` as for commands.

### `POST /v1/devices/{id}/flows` — a flow file

```sh
curl -s -H "$H" $D/v1/devices/FAKEPIXEL0002/flows -d '{
  "file": "/Users/me/edge/maestro/login.yaml",
  "env": { "USER": "alice" }
}'
```

`file` (a path on the daemon's host; local callers only), `yaml` (the
file's text, with the `appId:` / `---` header) or `bundle` (an uploaded
[flow bundle](#flow-bundles); its root file runs, with the flow directory
set to the root's directory for the whole call, hooks included). The flow runs as `maestro-runner test` would —
`onFlowStart`/`onFlowComplete` hooks, the flow's own `env`, `runFlow`
relative to `cwd` or the file's directory — inside the device's session,
so the session's variables are visible to it and `output.*` it sets stay.
The optional `defaultAppId` and `defaultUrl` supply the suite’s `appId` and `url` to a child flow that omits both. For a suite with a `url` and no `appId`, a client sends the url in both fields, so a daemon that predates `defaultUrl` still runs the flow at that url; a `defaultAppId` equal to `defaultUrl` is read as no `appId`. The hub test runner submits each suite case separately with a `test` object carrying its invocation environment, step delay and artifact mode. It runs the same top-level executor as a local test, including hooks and skipped commands. Each case has its own result and can be retried.
The response is one step result of type `runFlow` whose `subSteps` are the
flow's steps.

### Flow bundles

A client that runs a flow on another machine's daemon packs it with its
dependency closure (`maestro-d pack --flow FILE --json`): each file is
uploaded as a [blob](#blobs-uploaded-files), and the **manifest** names
them relative to their common directory:

```json
{ "root": "main.yaml",
  "files": { "main.yaml": "<sha256>", "sub/open-general.yaml": "<sha256>",
             "scripts/compute.js": "<sha256>", "photo.png": "<sha256>" } }
```

`POST …/flows {"bundle": <manifest>, "env": {…}}` and
`POST …/steps {"bundle": <manifest>, "continueOnError": …}` take it inline.
In a one-shot's flow field (`runFlow` `file`/`else`, `retry` `file`) it is
`bundle:sha256:<manifest sha256>/<root>`, with the manifest's JSON uploaded
as a blob too; `<root>` may be any file of the bundle. The daemon builds
the directory `bundles/<manifest sha256>/` in the session's report
directory, with hard links from the blob store, and runs from there; that
directory is one of the call's allowed roots, so the flow's relative
references, and its subflows', resolve inside it. A file not yet uploaded
is `USAGE`, naming it.

Before it creates anything the daemon checks every name and hash, and
answers `FORBIDDEN` otherwise: each `files` key and `root` must be a
relative, slash-separated path with no empty, `.` or `..` element (and no
backslash); `root` must be a key of `files`; each hash, and a `bundle:`
ref's manifest hash, must be 64 lowercase hex digits. A bundle's
`runShell` and host paths are refused as for any [remote
caller](#remote-callers).

```sh
B=$(maestro-d pack --flow main.yaml --json)
echo "$B" | jq -r '.bundle.units[] | "\(.sha256) \(.file)"' | while read SUM F; do
  curl -s -H "$H" -X PUT --data-binary @"$F" $D/v1/devices/$ID/blobs/$SUM >/dev/null
done
curl -s -H "$H" $D/v1/devices/$ID/flows -d "{\"bundle\": $(echo "$B" | jq -c .bundle.manifest)}"
```

## Blobs (uploaded files)

Every daemon keeps a content-addressed store at
`$MAESTRO_D_HOME/blobs/sha256/<hex>` (default `~/.maestro-d`). A client
that targets a daemon on another machine uploads each file a step, an
install or an attach needs, then names it `blob:sha256:<hex>/<basename>`.
The routes are per device, so on a mesh they reach the device's owner; the
device need not be attached. Blobs unused for 24 hours are deleted by the
housekeeping sweep, half a minute after daemon start and then hourly. `{sha256}` must be 64 lowercase hex digits, or the request
is `FORBIDDEN` before any file is opened.

### `HEAD /v1/devices/{id}/blobs/{sha256}`

`200` when the daemon has the blob, `404` when it does not. Either way
`Upload-Offset` says how many bytes it holds (of a partial upload, for a
404). A refusal (on a hub, `LEASE_REQUIRED` or `LEASE_EXPIRED`; a
`DEVICE_NOT_FOUND` `404`) has no body either: it names its code in
`X-Maestro-Error-Code`, which a missing blob's `404` does not carry (see
[Errors](#errors)).

### `PUT /v1/devices/{id}/blobs/{sha256}`

The body is the file's bytes, streamed (not subject to the 32 MiB JSON
cap). `Content-Range: bytes START-END/TOTAL` resumes an upload at
`START`, which must not be past `Upload-Offset`; without it the body is the
whole file. Bytes that arrive before a dropped connection are kept. When
the file is complete its sha256 is checked before it becomes visible: a
mismatch is `USAGE` and nothing is kept.

```json
{ "ok": true, "exitCode": 0, "sha256": "…", "offset": 81234, "complete": true }
```

`201` when the blob was stored, `200` when the daemon already had it,
`202` when a range left it incomplete. Concurrent uploads of one hash are
serialised.

Over TCP the CLI and the JavaScript library upload this way: after a reset
or refused connection, a `503` (`DAEMON_UNAVAILABLE` or `PEER_UNAVAILABLE`,
when a hub loses its link to the device's hub) or a gateway's 502/504, on
the `HEAD` or the `PUT`, they ask again and resume from `Upload-Offset`, up
to 3 times, waiting 0.5 s, 1 s and 2 s.

```sh
SUM=$(shasum -a 256 photo.png | cut -d' ' -f1)
curl -s -H "$H" -I $D/v1/devices/$ID/blobs/$SUM                     # 404: not there yet
curl -s -H "$H" -X PUT --data-binary @photo.png $D/v1/devices/$ID/blobs/$SUM
curl -s -H "$H" $D/v1/devices/$ID/commands/addMedia -d "{\"files\":[\"blob:sha256:$SUM/photo.png\"]}"
```

`maestro-d pack PATH… --json` prints each file's `sha256`, `size` and `ref`.
A directory (an iOS `.app`) is packed as a deterministic zip — sorted
entries, fixed timestamps — named after the directory, and the daemon
unpacks it into the step's or installer's copy.

## Apps

### `POST /v1/devices/{id}/apps`

```sh
curl -s -H "$H" $D/v1/devices/emulator-5554/apps -d '{"app": "blob:sha256:…/settings_apk-debug.apk"}'
```

Installs an app without attaching, with the installers `attach --app-file`
uses (`adb install -r -g`; `simctl install`; `devicectl`, then go-ios, on a
physical iPhone). `app` is a `blob:` ref, or — local callers only — a path
on the daemon's host (`.apk`, `.app` or `.ipa`). `reinstall: true`
uninstalls the app first; `platform` overrides the platform the file and
the device imply. The answer names the app:

```json
{ "ok": true, "exitCode": 0, "device": "emulator-5554", "appId": "io.appium.settings" }
```

**From a URL.** Instead of `app`, send `url` (http or https), `appId` (the
bundle id or package the build installs; required) and optionally
`headers`, an object of request headers such as a bearer key:

```sh
curl -s -H "$H" $D/v1/devices/R5CT1234567@hub-b/apps -d @install.json
# install.json: {"url": "https://builds.example/api/v2/builds/42/download",
#                "headers": {"Authorization": "Bearer …"}, "appId": "com.example.app"}
```

The daemon that owns the device downloads the build itself: a hub routes
the request to the device's own hub, which fetches it. Redirects are
followed, but `headers` (and any `Authorization`) go on the first request
only, never to a redirect's target, so a build server that redirects to
signed storage does not leak its key there. The file is named from
`Content-Disposition`, else the final URL's path, else `app.apk` or
`app.ipa` by the device's platform. After the install the daemon keeps it
as that device's build of `appId`, in `<home>/builds/<device>/<appId>/`, in
place of the one kept before, so `clearState` on a physical iPhone or iPad
can reinstall it ([`clearState`](commands.md#clearstate)). The daemon also
remembers, per device and `appId`, the `ETag` it last installed
(`<home>/installs.json`): while that build is kept it sends the `ETag` as
`If-None-Match`, and a `304` or the same `ETag` skips the download and the
install and answers `"cached": true`. An uninstall
(`DELETE …/apps/{appId}`) forgets both, so the next install runs. `reinstall: true` installs anyway. The answer carries the
`etag` when the server sent one:

```json
{ "ok": true, "exitCode": 0, "device": "R5CT1234567", "appId": "com.example.app", "cached": true, "etag": "\"5d8c…\"" }
```

`app` with `url`, or `url` without `appId`, is `USAGE`; a download that
answers an error status is `USAGE` with `details.status`, and one that
fails on the network or ends short is `DEVICE_ERROR`. Neither the headers
nor the URL's query string (which may sign it) appear in a message or the
log.

**Allowed hosts.** The daemon fetches only from the hosts its
`config.json` lists in [`installApp.allowHosts`](config.md#installapp), and
follows a redirect only to one of them or, over https, to a DigitalOcean
Space (`*.digitaloceanspaces.com`, Mason's signed download). Any other
host, or a redirect elsewhere, is `FORBIDDEN`. A daemon without that block
downloads any URL for a local caller and none for a remote one, so a hub
that installs builds for its mesh lists their host.

`appId` is the `CFBundleIdentifier` of an `.app` or an `.ipa`'s
`Payload/*.app`, or an `.apk`'s package name from `aapt2 dump packagename`
(the newest `build-tools` under `$ANDROID_HOME`); without `aapt2` it is
left out. An installer failure is `DEVICE_ERROR`.

On a cloud device the app is uploaded to the provider (reused when an
identical one was uploaded in the last 30 days, as in
`POST /v1/providers/{provider}/apps`) and installed into the running
session. The provider installs asynchronously (Device Farm's iOS installs
land 10-20 s after it answers), so when the app id is known the daemon
then asks the device until it lists the app (`mobile: isAppInstalled`), up
to 120 s, and answers `DEVICE_ERROR` if it never does. When the device is
attached, its WebDriver session is then reopened with the same
capabilities (tried three times, 2 s apart, as a device can refuse a new
session for a moment after an install), so the next step sees the new
app.
The device keeps its id and its session. An install waits for a step in
flight on the device (`?wait=false` answers `BUSY` instead), and the idle
release does not count the time it takes. `reinstall` is ignored: Device
Farm installs over the existing app.

### `DELETE /v1/devices/{id}/apps/{appId}`

Uninstalls by bundle id or package name. A cloud device has no uninstall
during its session: `USAGE` (release the device instead).

## Device shell

### `POST /v1/devices/{id}/shell`

```sh
curl -s -H "$H" -H "X-Maestro-Lease: $LEASE" $D/v1/devices/R5CT1234567/shell \
  -d '{"query": "packageInfo", "args": {"package": "com.android.chrome"}}'
```

Runs a read-only query in the device's shell. The body names one query on
an allowlist and its arguments; it never carries a command. The allowlist:

| query | platforms | args | answers |
| --- | --- | --- | --- |
| `packageInfo` | android | `package`, a package name (`com.example.app`) | `versionName`, `versionCode`, `firstInstallTime`, `lastUpdateTime` from `dumpsys package`, the times as printed in the device's local time |

```json
{ "ok": true, "exitCode": 0, "device": "R5CT1234567",
  "data": { "query": "packageInfo", "package": "com.android.chrome", "versionName": "158.0.8127.107",
            "versionCode": "812710704", "firstInstallTime": "2026-08-17 20:54:24", "lastUpdateTime": "2026-12-05 19:42:15" } }
```

`packageInfo` reads the package's first `Package [<pkg>]` block, so an
updated system app answers its installed update, not the factory version
listed under `Hidden system packages`. A field `dumpsys` does not print is
`""`. A package that is not installed is `COMMAND_FAILED` "package <pkg>
is not installed".

It runs only on a hub, under the device's lease: the hub's lease gate
answers `LEASE_REQUIRED` without one, `FORBIDDEN` "lease … is held by …"
for another principal's, and `LEASE_EXPIRED` for an ended one. Then, in
order: a daemon that is not a hub answers `LEASE_REQUIRED`; a body with any
field but `query` and `args` (a `command`, `cmd`, `argv`) is `FORBIDDEN`; a
query off the allowlist is `FORBIDDEN` naming the allowlist; a missing,
unknown or malformed argument is `USAGE`; a Device Farm device is `USAGE`;
an id the daemon does not know is `DEVICE_NOT_FOUND`; a device of a
platform the query does not run on (iOS, the browser, the computer) is
`UNSUPPORTED`. The device need not be attached. Every call, a refusal
included, is an audit record `shell:<query>` with the body as sent.

## Host capture permission

### `GET /v1/host/capture-permission`, `POST /v1/host/capture-permission`

The Mac's permission for screen capture of its USB iPhones: macOS's Camera
permission for the capture helper, MaestroDCapture
([streaming.md](streaming.md#asking-ahead)). `GET` reads the engine's
cached state on any listener and answers at once; `POST` asks macOS for it
when it has not decided, and accepts the prompt over Screen Sharing when
the computer device's credentials are set. `POST` is served on the admin
socket only: the front socket, TCP and the mesh answer `403 FORBIDDEN`.
Off macOS both answer `unsupported`.

```sh
curl -s --unix-socket <admin.sock> http://x/v1/host/capture-permission
curl -s --unix-socket <admin.sock> -X POST http://x/v1/host/capture-permission
```

```json
{
  "ok": true, "exitCode": 0,
  "state": "waiting",
  "checkedAt": "2026-12-07T16:20:01Z",
  "promptedAt": "2026-12-07T16:20:02Z",
  "screenSharing": "ready",
  "accept": {"by": "vnc", "result": "accepted", "at": "2026-12-07T16:20:12Z"},
  "app": "MaestroDCapture"
}
```

| Field | Meaning |
| --- | --- |
| `state` | `authorized`, `not-determined`, `waiting` (a request's prompt is on screen), `denied`, `restricted`, `unsupported` (not macOS) or `unknown` (not checked yet) |
| `checkedAt` | When macOS last answered; the zero time before any answer |
| `promptedAt` | When the latest request raised the prompt |
| `screenSharing` | The computer device's state: `ready`, `credentials-missing`, `login-unavailable` or `screen-sharing-off`; only `ready` lets the engine accept the prompt |
| `accept` | The latest Screen Sharing accept: `result` `accepted` (the helper then reported `authorized`) or `failed` with `error` |
| `accepting` | `true` while a Screen Sharing accept runs for the request in flight. A request that began before Screen Sharing was `ready` has none until another `POST` starts one |
| `app` | The app name the prompt shows |
| `checkError` | Why the latest check got no answer (the helper did not build, launch or connect), until a check or request answers; `state` stays the last answer, or `unknown`. A read starts the next check 10 s after such a failure, twice as long after each further one in a row, up to 5 minutes |

## Host browsers

### `GET /v1/host/browsers`, `POST /v1/host/browsers/check`

What a real Chrome on this computer can do for a browser device, and the
browsers the hub offers. A hub (`maestro-d-hub`, Mason's engine) probes the
browser a browser lease would launch (the installed Google Chrome stable,
else the downloaded Chromium) headless, with the GPU on and the flags a GPU
lease uses, for three capabilities:

| Capability | Confirmed when |
| --- | --- |
| `gpu` | Chrome reports GPU compositing and WebGL enabled, and WebGL's renderer is not a software one (SwiftShader, llvmpipe, softpipe, …) |
| `videoDecode` | `gpu`, Chrome reports video decode enabled, and WebCodecs has a hardware H.264 decoder at 1280×720 |
| `hevc` | `videoDecode`, WebCodecs has a hardware HEVC decoder, and media capabilities decode an HEVC file power-efficiently |

A capability the probe cannot confirm stays off. On a Mac the GPU runs ANGLE
over Metal; on Linux the probe tries ANGLE over Vulkan, then EGL, and keeps the
first that confirms the GPU. The probe runs when the hub starts, on `POST
/v1/host/browsers/check` (Re-check), and when a browser lease's browser reports
another browser version or GPU driver than the probe's `fingerprint` (a Generic
browser, which runs with the GPU off, only another browser version); never on a
timer. The last result is kept in `<home>/browser-probe.json` (mode 0600) and
loaded at the next start, and the last one that found a browser in
`<home>/browser-probe-ok.json`: a browser a lease holds attaches with it after
a later probe failed, across a restart too. A probe that timed out before it
confirmed the GPU, as on a loaded host, is inconclusive. Once a probe has found
a browser, an inconclusive one of the same browser replaces neither file: the
sets stay those of the earlier probe, or of the last one that found a browser
when the earlier one timed out too, and `daemon.log` has `browser probe
inconclusive (trigger: …): …; keeping the sets of the probe from <time>`. A
browser that reports the same version and driver again starts no other probe
for 5 minutes; Re-check always does. An inconclusive probe that found the
browser again after one that found none brings the last sets back. Three
inconclusive probes or more of the start and Re-check in a row, over an hour or
more, with no lease's GPU browser reporting between them, are taken as the
browser's own fault: the result is kept as a conclusive one, whose `error` says
so, and replaces the first file, and the second too when it found a browser.
Each probe logs `browser probe started (trigger: start|recheck|fingerprint)`
and `browser probe ended (…)` with what it found in `daemon.log`.

`GET` answers at once on any listener, during a probe too. `POST` starts a
probe unless one runs, and answers the state with `probe.state`
`checking`; it is served on the admin socket only (the front socket, TCP
and the mesh answer `403 FORBIDDEN`). A plain daemon, and Mason's engine
under `MASON_ENGINE_DISCOVERY=mock`, have no browsers: both answer `501
UNSUPPORTED`.

```sh
curl -s --unix-socket <admin.sock> http://x/v1/host/browsers
curl -s --unix-socket <admin.sock> -X POST http://x/v1/host/browsers/check
```

```json
{
  "ok": true, "exitCode": 0,
  "probe": {
    "state": "ok", "source": "chrome", "browser": "Chrome/158.0.8127.108",
    "binary": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "gpuBackend": ["--use-angle=metal"],
    "renderer": "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)",
    "gpu": true, "videoDecode": true, "hevc": true,
    "fingerprint": "Chrome/158.0.8127.108|106b:0000:26.0",
    "checkedAt": "2026-12-10T15:32:27Z"
  },
  "supported": ["generic", "gpu", "videoDecode", "hevc"],
  "counts": {"generic": 2, "gpu": 1, "videoDecode": 0, "hevc": 0},
  "offered": 3
}
```

| Field | Meaning |
| --- | --- |
| `probe` | The last probe; `null` before the first one while none runs |
| `probe.state` | `ok`, `noBrowser` (no Chrome installed and Chromium could not be downloaded), `failed` (no launch answered; `error` says why) or `checking` (a probe runs; the other fields are the last result's) |
| `probe.source` | `chrome` (an installed Chrome) or `chromium` (the download, which usually has no hardware video decode) |
| `probe.browser`, `probe.binary` | The browser's product and version, and its executable |
| `probe.gpuBackend` | The backend flags that confirmed the GPU; absent when it was not confirmed |
| `probe.renderer` | WebGL's unmasked renderer |
| `probe.gpu`, `probe.videoDecode`, `probe.hevc` | The capabilities |
| `probe.fingerprint` | The browser's version and each GPU's vendor, device and driver version |
| `probe.inconclusive` | `true` when the probe timed out before it confirmed the GPU, and no earlier probe had found the same browser; absent otherwise |
| `probe.checkedAt` | When the probe ended |
| `probe.error` | Why the probe failed, or the probe page's error |
| `supported` | The capability sets the probe supports: `generic` when it found a browser, then `gpu`, `videoDecode` and `hevc` when every capability of the set was detected |
| `counts` | `config.json`'s [`browsers`](config.md#browsers) block |
| `offered` | The browsers offered: the counts of the supported sets |

## Artifacts

### `GET /v1/devices/{id}/artifacts`

The attached session's report directory: screenshots, `outputs/`,
recordings, hierarchy dumps, the report files. Uploaded inputs (`blobs/`)
are left out.

```json
{ "ok": true, "exitCode": 0, "device": "…", "reportDir": "…",
  "artifacts": [ { "path": "outputs/3f2a91c0/photos.png", "size": 81234, "modTime": "2026-11-08T20:01:02Z" }, … ] }
```

### `GET /v1/devices/{id}/artifacts/{path…}`

One file's bytes. `path` is relative to the report directory, as the
listing and `outputs` name it; an absolute path, a `..` element, or a
symlink that leads out of the directory is `FORBIDDEN`.

## Reading state

### `GET /v1/devices/{id}/screenshot`

PNG bytes (`Content-Type: image/png`), or JPEG on the
[computer device](../macos.md), or with `?format=json` /
`Accept: application/json` the envelope `{"ok": true, "data": "<base64>"}`.
`Accept` never picks the image type.

| query | |
| --- | --- |
| `image` | `jpeg` or `png` (default: `jpeg` on the computer, `png` on every other driver) |
| `quality` | JPEG quality, 1–100 (default 80) |
| `x`, `y`, `width`, `height` | all four or none: capture just that rectangle, in screen pixels; outside the screen is `USAGE` naming its size |

On a browser the PNG is the whole page at [the size it has
now](#the-browsers-viewport).

With no query a driver's PNG is answered as before, byte for byte. Otherwise
the computer captures just the rectangle, and any other driver's PNG is
decoded, cropped and re-encoded. Those answers carry `X-Maestro-Screen: W,H`
and `X-Maestro-Rect: x,y,w,h`.

```sh
curl -s -H "$H" $D/v1/devices/FAKEPIXEL0002/screenshot -o now.png
curl -s -H "$H" "$D/v1/devices/mac/screenshot?image=png&x=0&y=0&width=800&height=600" -o corner.png
```

### `GET /v1/devices/{id}/stream?fps=15&audio=false`

The device's live screen as fragmented MP4, until the client leaves. See
[streaming.md](streaming.md) for the platforms.

```sh
curl -sN -H "$H" "$D/v1/devices/EXAMPLE0001/stream?fps=30" -o screen.mp4   # Ctrl-C to stop
curl -sN -H "$H" "$D/v1/devices/EXAMPLE0001/stream" | ffplay -
```

| query | |
| --- | --- |
| `fps` | requested frame rate, an integer from 3 to 60 (default 15); anything else is `USAGE`. A ceiling where the device honours it, advisory where it picks its own rate |
| `audio` | `true` to include the device's audio (default `false`) |

The answer is `200` with `Content-Type: video/mp4`, `Cache-Control:
no-store`, `X-Content-Type-Options: nosniff`, no `Content-Length`
(chunked), and:

| header | |
| --- | --- |
| `X-Maestro-Fps` | the running frame rate, or `device` when the device picks it |
| `X-Maestro-Audio` | `true` when the stream has an audio track |
| `X-Maestro-Codecs` | the tracks' codecs for `MediaSource.isTypeSupported`: `avc3.640028`, `avc3.640028,mp4a.40.2` |

The body is an init segment, then one `moof`+`mdat` fragment per frame
(and per audio packet), each flushed as it is made. Parameter sets travel
in-band (`avc3`), so a rotation changes the size mid-stream without a new
init segment. A device's capture is shared: a second viewer joins the
running capture at its frame rate and starts where it joins (the frames
since the latest keyframe arrive first, a millisecond apart).

A live stream cannot know how long a sample lasts until the next one
arrives, so each fragment's duration is an estimate: the gap before it,
clamped to 1 ms–1 s. A player that reads `tfdt` (ffplay, a file player)
plays it as is. A Media Source Extensions consumer should retime it the
way the viewer does: hold each track's newest fragment until that track's
next one arrives and write the real gap as its duration, or a still
Android screen (no frames for seconds) is a discontinuity, after which the
browser drops frames until the next keyframe. See `makeRetimer` in
[`pkg/daemon/viewer.html`](../../pkg/daemon/viewer.html) and
[streaming.md](streaming.md#the-viewer). Recordings are written with the
real durations.

The route takes the device's lease on a hub, like every device route, but
not the device's step lock: steps run beside a stream. It answers
`DEVICE_NOT_ATTACHED` for an unattached device and `CAPTURE_UNAVAILABLE`
(`details.reason`) when the device has no capture or nothing arrives
within 10 s. Once the headers are sent, the body ends when the client
leaves, the device is detached, the daemon stops, the lease ends, the
client reads too slowly to keep up or stops reading (a write that cannot
drain within 10 s), or the capture fails; the daemon log
says which. A stream holds the daemon's idle timer while it runs.

### `GET /v1/viewer`

A page that plays a device's stream in Chrome, Safari or Edge (browsers
with H.264 in Media Source Extensions; Playwright's open-source Chromium
has none). It is the one route a TCP listener serves without the token,
at exactly `GET /v1/viewer`; it carries no device data. Everything it needs
is in the URL fragment, which the browser never sends to a server:

```
http://127.0.0.1:7788/v1/viewer#device=EXAMPLE0001&token=<token>&fps=15
```

`device`, `token`, `lease` (a hub lease id), `fps` and `audio=true`. See
[streaming.md](streaming.md#the-viewer).

### Screenshot comparison

`assertScreenshot` takes three options for unattended runs: `mask`, selectors whose
element bounds are left out of the comparison on both images, and which fail the step if
an element is missing or has empty bounds; `requireBaseline`, which fails with
`BASELINE_MISSING` instead of creating a missing reference (with `--update-screenshots`
it writes the missing reference instead); and `captureOut`, where the
settled frame is always written. With either of the last two, every result's `data`,
passing or failing, holds `code`, `matchPercentage`, `differingPixels`, `totalPixels`,
`diffPath` and `capturePath`. A screen that changed size always fails with code
`SIZE_MISMATCH`; it is compared on a common canvas only for its diff and numbers.
A step that compared nothing passes with code `BASELINE_CREATED` when it wrote a
missing reference, or `BASELINE_UPDATED` when it rewrote one under
`--update-screenshots`, and its match figures are zero; a comparison has no code.
Paths must sit inside the device's `flowDir`; a call's `cwd` does not apply to them.
`captureOut` is an output, like `takeScreenshot`'s path: a remote caller's lands in the
call's outputs directory and a client targeting a hub fetches it back. It may not name
the step's reference or its diff, which it would overwrite before the comparison.

`regions` limits the comparison to parts of the image, in the image's own pixels (the
screenshot as captured, before any scaling):

```json
{"path": "home.png", "thresholdPercentage": 99.9,
 "regions": {"include": [{"x": 0, "y": 140, "width": 1170, "height": 2300}],
             "exclude": [{"x": 0, "y": 0, "width": 1170, "height": 140}]}}
```

With no `include` box every pixel is kept, otherwise only those inside the union of the
include boxes; then every `exclude` box is dropped, inside or outside them, whatever the
order of the lists. Each list takes at most 64 boxes. A box reaching past the image is
clipped to it; a list of more than 64 boxes, a box wholly outside the image, a box whose width or height is not positive or whose far edge overflows an
integer, `regions` or `mask` with `cropOn`, and masks that keep no pixel answer `USAGE`.
Boxes that keep no pixel by themselves fail before any baseline is written. `regions` and `mask` are applied
in memory to both images for the comparison only: the reference, a `BASELINE_CREATED` or
`BASELINE_UPDATED` baseline and `captureOut` are stored raw, and only the diff image shows
the masked parts painted black. The match counts kept pixels only, so `totalPixels` is
the kept count and `matchPercentage` is over it; this holds for `mask` too, whose masked
pixels counted toward `totalPixels` before (EdgeApp/mason#45). With `regions` or `mask`, a
reference and capture of different sizes fail with code `SIZE_MISMATCH` and no diff,
since the boxes are in one image's pixels. The outcome's `appliedRegions` lists the boxes
applied, clipped to the image: `include`, then `exclude` with the element masks' boxes
(scaled to pixels) after the caller's. Like `totalPixels`, it is returned only when
`captureOut` or `requireBaseline` is set; otherwise the result's data is the raw PNG.

### `GET /v1/devices/{id}/hierarchy`

`{"ok": true, "data": {…}}` where `data` is the normalized tree
`maestro-runner hierarchy` prints — the same shape on every platform:

```json
{ "type": "FrameLayout", "bounds": {"x": 0, "y": 0, "width": 1080, "height": 2400},
  "children": [ { "type": "Button", "id": "login_btn", "text": "Login", "bounds": {…} }, … ] }
```

Nodes carry `type`, `id`, `text`, `bounds` and `children`; `enabled`
(false), `checked`, `selected` and `focused` (true) only when notable.
`?format=raw` returns the driver's own document (UIAutomator/WDA XML or
JSON) with its content type.

### `GET /v1/devices/{id}/state`

`{"ok": true, "data": {…}}` — `appState`, `foregroundApp` (the bundle or package id
in front), orientation and whatever else the platform reports. The foreground lookup
has a two-second limit; on timeout the two fields are absent and the rest still answer.
`appState` is `foreground` when the session's app (the one last launched) is in front
and `background` when another app is, which is also what a crashed app looks like;
WDA, which does not know the session's app, reports only `foregroundApp`.
`devicelab_ios` reports the state of the attached app itself, so a crashed app reads
`not_running`.

### `GET /v1/devices/{id}/info`

`{"ok": true, "data": {"platform": "android", "osVersion": "15", "deviceName": "Pixel 7", "deviceId": "FAKEPIXEL0002", "isSimulator": false, "screenWidth": 1080, "screenHeight": 2400, "appId": "co.edgesecure.app", "appVersion": "4.30.1", …}}`.

### `GET /v1/devices/{id}/vars`, `PUT|POST /v1/devices/{id}/vars`

Session variables: attach `env`, values set here, and `output.*` from
scripts and `copyTextFrom`. `PUT` merges the body — `{"USER": "alice"}` or
`{"vars": {"USER": "alice"}}`; values must be strings — and answers the full
set: `{"ok": true, "vars": {…}}`.

### `POST /v1/devices/{id}/eval`

```sh
curl -s -H "$H" $D/v1/devices/FAKEPIXEL0002/eval -d '{"script": "maestro.copiedText.length"}'
```

Runs JavaScript in the session's engine (same `maestro`, `output`,
variables and `http` as `evalScript`) and answers `{"ok": true, "value":
…}`. A thrown error is `COMMAND_FAILED`; an empty script `USAGE`.

## A whole session in curl

```sh
D=http://127.0.0.1:7788; H='Authorization: Bearer s3cret'
ID=FAKEPIXEL0002
maestro-d start --daemon api --http ${D#http://} --token s3cret

curl -sf -H "$H" $D/v1/devices/$ID/attach -d '{"appId":"co.edgesecure.app"}' >/dev/null
curl -sf -H "$H" $D/v1/devices/$ID/commands/launchApp -d '{"clearState":true}' >/dev/null
curl -sf -H "$H" $D/v1/devices/$ID/commands/tapOn -d '"Get started"' >/dev/null
curl -s  -H "$H" $D/v1/devices/$ID/screenshot -o step1.png
if ! curl -sf -H "$H" $D/v1/devices/$ID/commands/assertVisible -d '{"text":"Create account","timeout":5000}'; then
  echo "not there"
fi
curl -s -X POST -H "$H" $D/v1/shutdown
```

`curl -f` turns any non-2xx into exit 22, which is the shell equivalent of
the CLI's non-zero exit; drop it and read `.ok` / `.error.code` from the
body when the distinction matters.
