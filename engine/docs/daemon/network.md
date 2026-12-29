# Traffic shaping

maestro-d can degrade a device's network — cap its bandwidth, drop packets,
add latency and jitter — by calling a traffic shaper your lab already runs.
maestro-d knows nothing about that shaper. Each host is configured, per
device, with the HTTP call that sets a shape and the call that removes it,
and `setTrafficShape` / `resetTrafficShape` make exactly that call.

A device with no entry cannot be shaped, and otherwise works as before.

## The config file

Each device's calls live in its `trafficShaping` entry in the host's
[config.json](config.md), beside its description and whether the hub
shares it:

```json
{
  "hubDevices": [
    {
      "id": "00008110-EXAMPLE0001",
      "trafficShaping": {
        "setTrafficShape": {
          "method": "POST",
          "url": "https://shaper.example/v1/shape",
          "headers": { "Authorization": "Bearer EXAMPLE-TOKEN" },
          "body": { "ip": "192.0.2.15", "mbit": "${mbit}", "lossPct": "${lossPct}",
                    "latencyMs": "${latencyMs}", "jitterMs": "${jitterMs}", "direction": "${direction}" },
          "directionValues": { "download": "down", "upload": "up", "both": "both" },
          "insecureSkipVerify": true
        },
        "resetTrafficShape": {
          "method": "DELETE",
          "url": "https://shaper.example/v1/shape/192.0.2.15",
          "headers": { "Authorization": "Bearer EXAMPLE-TOKEN" },
          "insecureSkipVerify": true
        }
      }
    },
    {
      "id": "EXAMPLEPIXEL01",
      "trafficShaping": {
        "setTrafficShape": {
          "method": "PUT",
          "url": "http://other-shaper.example/devices/7?mbit=${mbit}&loss=${lossPct}&delay=${latencyMs}&jitter=${jitterMs}&dir=${direction}"
        },
        "resetTrafficShape": { "method": "DELETE", "url": "http://other-shaper.example/devices/7" }
      }
    }
  ]
}
```

- It is read on **every** call and every device listing, so an edit to the
  calls needs no restart.
- It must be readable by its owner only (`chmod 600`), because a call may
  carry credentials. Otherwise every shaping command answers `USAGE`.
- A device with no `trafficShaping` cannot be shaped. A config that cannot
  be used answers `USAGE`, naming the file, the device and the problem;
  device listings log it and report no device as shapeable.

Anything device-specific the shaper needs — an IP address, its own device
number — is written into that device's calls; maestro-d never looks
anything up. Where the file is read, and its other keys, are in
[config.md](config.md).

### A call

| Key | | Meaning |
| --- | --- | --- |
| `method` | required | `GET`, `POST`, `PUT`, `PATCH` or `DELETE` |
| `url` | required | An absolute `http://` or `https://` URL |
| `headers` | optional | Header names and values |
| `body` | optional | Any JSON value, sent as `Content-Type: application/json`. Not on `GET` or `DELETE` |
| `directionValues` | optional, `setTrafficShape` only | Your shaper's word for `download`, `upload` and `both` |
| `insecureSkipVerify` | optional | Accept a self-signed certificate |

### Placeholders

maestro-d fills six placeholders, in the URL's path or query string, a
header value or the body. Any other `${…}`, or one in the URL's host, is a
config error.

| Placeholder | Value | Default |
| --- | --- | --- |
| `${mbit}` | bandwidth cap in megabits per second; `0` = no cap | `0` |
| `${lossPct}` | random packet loss, 0–100 | `0` |
| `${latencyMs}` | added one-way latency in milliseconds | `0` |
| `${jitterMs}` | latency jitter in milliseconds | `0` |
| `${direction}` | `download`, `upload` or `both`, or its `directionValues` word | `both` |
| `${deviceId}` | the device's id | — |

- **Every placeholder is always filled.** A value the command does not give
  takes its default, so every `setTrafficShape` sets the device's whole
  shape: a value left out is reset, not kept.
- **Typed body values:** a JSON string that is exactly one placeholder,
  `"${mbit}"`, becomes the value with its own JSON type — the shaper
  receives `"mbit": 1.5`, not `"1.5"`. Inside a longer string, a header or
  the URL, the value is text; in the URL it is path-escaped in the path
  and query-escaped in the query string.
- A number written in a body is sent exactly as written.
- Numbers are written in their shortest form: `1.5`, `0`, `100`.

## Commands

| Command | Fields | Configured device | Unconfigured device |
| --- | --- | --- | --- |
| `setTrafficShape` | `mbit`, `lossPct` (0–100), `latencyMs`, `jitterMs`: numbers ≥ 0, each optional, default 0. `direction`: `download`, `upload` or `both`, default `both`; it may be a `${VAR}` | One call, with every placeholder filled | `UNSUPPORTED`: "no traffic shaper is configured for <id> on this host" |
| `resetTrafficShape` | — | One call | `UNSUPPORTED` |

```sh
maestro-d setTrafficShape --device EXAMPLEPIXEL01 --mbit 1.5 --latencyMs 100
maestro-d setTrafficShape --device EXAMPLEPIXEL01 --lossPct 100 --direction upload
maestro-d resetTrafficShape --device EXAMPLEPIXEL01
```

```js
await device.setTrafficShape({ mbit: 1, latencyMs: 150, jitterMs: 30 })
await device.resetTrafficShape()
```

```yaml
- setTrafficShape:
    latencyMs: 250
    direction: download
```

- Different upload and download shapes take two calls, one per direction.
  What the second does to the other direction is up to the shaper:
  maestro-d sends one call per command and nothing else.
- A negative number, `lossPct` over 100, an unknown direction or an
  unknown field is `USAGE`, before any call is made.
- They run in a daemon session: a one-shot command, REST, the JS client or
  a flow sent to the daemon. `maestro-d test` does not shape traffic, and
  answers both with `UNSUPPORTED`.
- **The answer:** any `2xx` succeeds, and the step's `data` carries the
  status. Anything else, a refused connection, or no answer within 10 s
  fails the step with `COMMAND_FAILED`, the status and the first 2 KB of the
  answer. Redirects are not followed: a `3xx` fails like any other answer.

## Where the call is made

On the host the device is plugged into, with that host's config. Through a
[hub](hub.md), the command is routed to the owning hub under the device's
lease like any other device command, so a lease is all a caller needs.
Remote callers never see the config.

`GET /v1/devices` (and `device list --json`) shows `trafficShaping: true`
for a device whose host has both calls configured; a hub's merged listing
carries each hub's own answer.

On Mason's engine each shared physical phone's listing also carries its
own Wi-Fi `address` (`ipv4`, and on Android `mac`), read over its debug
connection when the phone is prepared and again while nobody drives it
([Device preparation](hub.md#device-preparation-masons-engine)). Mason's
UDM conditioner shapes a phone by that address; a phone without one is
leasable but cannot be shaped that way. Calls whose `trafficShaping` entry
has `"needsAddress": true` shape by that address, so for such a device
`trafficShaping` means it can be shaped now: `true` only while the phone
has an `address` and is neither `preparing` nor `failed`. Otherwise it is
left out and `trafficShapingReason` says why (`preparing (address)`, `not
ready: <reason>`, `no Wi-Fi IPv4 address; join the test network`). That
is a report, not a gate: a `setTrafficShape` call still goes out, and
masond's relay does not refuse it because of the preparation state, so a
phone with a usable address is shaped even while it prepares again. The
relay refuses (409) when it has no usable address for the phone, the phone
left the conditioner's network or the gateway does not know it, the
gateway answers with a warning for the phone's address (`No free slot for
<ip>`), the device has no conditioner, or the conditioner is not paired
for the node. Calls without it
stay `trafficShaping: true` whatever the phone's state. A device the master sets to
`{"conditioner": <id>}` gets ordinary calls in `config.json`: `POST` and
`DELETE http://127.0.0.1:<port>/conditioners/<id>/devices/${deviceId}/shape`
to masond's loopback relay, with `Authorization: Bearer
{{secret:CONDITIONER_RELAY}}` filled from `secretsFile` and
`"needsAddress": true`. The relay signs a
`merge` shape for the device's address, so the engine needs nothing more
than its usual calls and session-end reset (Mason's docs/api.md, Node
device configuration).

## Cleanup at session end

A shaper has no expiry, so maestro-d undoes what a session set. When the
session that sent a `setTrafficShape` ends — `detach`, `device stop`, the
lease's release or expiry, a hub or daemon shutting down — maestro-d sends
that device's `resetTrafficShape` call. A session whose last shaping
command was `resetTrafficShape` sends nothing more. The same goes for
Android airplane mode: a session that ran `setAirplaneMode` or
`toggleAirplaneMode` turns it off as it ends.

Each undo is bounded at 4 s and logged in the daemon log; one that fails
or does not answer is logged and never holds up the rest of the teardown.

## Simulating a lost network on iOS

iOS has no airplane mode in maestro-d: `setAirplaneMode` and
`toggleAirplaneMode` answer `UNSUPPORTED` on every iOS and tvOS device,
because turning the radios off would break the driver's own connection.
Drop every packet instead:

```sh
maestro-d setTrafficShape --device 00008110-EXAMPLE0001 --lossPct 100
```

WebDriverAgent keeps working, because it talks to a physical device over
USB. Android keeps its real airplane mode (adb).

## Port forwarding listeners (Mason's engine)

A forward toward the agent ([rest.md](rest.md#forwards-masons-engine)) opens a TCP
listener on the leased device's node, which the app on the device
connects to at the answer's `deviceHost:devicePort`. Each connection is
carried to the lessee's machine; the node never parses or logs the bytes.
A forward toward the device opens no listener on the node and takes no
port from the range: [below](#connections-toward-the-device).

**Ports.** `devicePort` comes from `mason-engine serve --forward-ports
<lo>-<hi>` (environment `MASON_FORWARD_PORTS`, default `41000-41999`),
not from `config.json`. On a Mason node masond passes its own
`--forward-ports` to the engine, which is the only way a node sets the
range (Mason's docs/api.md, Port forwarding). A range that is not
`<lo>-<hi>` is `USAGE` at start. A port is unique on the node. The default
range lies inside Linux's ephemeral range, so the engine test-binds each
candidate and skips one in use, or one where a service on every address
already answers (macOS would bind beside it); it does not overlap WebDriverAgent
(8100–9099) or UIAutomator2 (6001–7001). A range with no free port
refuses the forward `NO_FORWARD_PORT`.

| Device kind | Listener binds | `deviceHost` | Accepts |
| --- | --- | --- | --- |
| Physical phone or tablet | the node's LAN address on the route to the device | that address | only connections from the device's `address.ipv4`; any other is closed at accept |
| iOS simulator | `127.0.0.1` | `127.0.0.1` | loopback connections whose peer process belongs to that simulator |
| Android emulator | `127.0.0.1` | `10.0.2.2` | loopback connections whose peer process is that emulator |
| Browser on the node | `127.0.0.1` | `127.0.0.1` | loopback connections whose peer process belongs to that browser's process tree, or that its lease's network guard made |

Cloud devices, Apple TVs, the computer device and a physical phone with
no known address cannot forward toward the agent (`portForward: false`).

**The loopback peer check.** Every process on the node can reach a
loopback listener, another lease's simulator or browser included, so the
node accepts a loopback connection only when its peer socket belongs to
the leased device's processes, or, on a browser's forward, when that
lease's network guard recorded making it (below):

- When the forward is created the node resolves the device's pid set:
  the browser's pid and its descendants, the emulator's `qemu` pid, or the
  simulator's `launchd_sim` and its descendants.
- For each accepted connection it looks for the peer port among the
  sockets of those pids only, never over every process on the node: on
  macOS with `proc_pidinfo` per pid, on Linux with one `SOCK_DIAG` lookup
  of the connection's exact address pair and then a search of those pids'
  `/proc/<pid>/fd`. The cost grows with the leased device's process count,
  not with how many devices the node runs.
  macOS's search is by the two port numbers.
- On a miss the set is resolved once more (the device may have started a
  process since) and the search repeated; a second miss closes the
  connection, as does a connection whose owner cannot be found, unless
  the browser's guard recorded it. That
  reads the node's process table, so one read runs at a time, for every
  connection waiting for it.
- The check runs off the accept loop, one goroutine per connection, under
  a 250 ms deadline; one that runs out closes the connection.
- The device's process must still hold the connection then. One that
  connects, writes and closes at once is usually gone before the check
  and is closed with its data, although its write succeeded. On a
  simulator, an emulator or a browser with no guard, keep a connection
  open until the service has answered, or keep one open for every line
  (a log sink, say).

**A browser's network guard.** A remote caller's browser may not reach
the node's loopback ([hub.md](hub.md#browser-devices)). Each forward on a
browser adds an allow for exactly `127.0.0.1:<devicePort>` of that
lease's forwards, removed with the forward. The guard makes the browser's
connections itself, inside the engine, so no browser process holds them:
it records the local port of each one it makes to a forward, under its
lease, and the forward accepts a connection from a recorded port, once. A
browser with no guard (a local caller's) is accepted by its processes
alone. Simulators and emulators are
not guarded.

**A physical phone's address.** The listener binds for the address the
node holds for the device ([Device preparation](hub.md#device-preparation-masons-engine)).
For an Android phone the node reads the address again as the forward is
created: a read that finds one stores it and the forward binds for it; a
read that finds none clears the stored address and refuses the forward
`CAPABILITY_UNAVAILABLE` ("<device> cannot forward ports: no known address"), and the phone
reports `portForward: false` until a read finds one; when a read or
preparation is already running on the phone, the forward uses the stored
address without waiting, and the running read is left alone. An iPhone's
address is read only while it is idle, so its stored address is used.
A phone whose address changes during the lease has its connections closed,
each with a line in the engine's log, until the node reads the new
address: an Android phone's when its next forward is created.

### Connections toward the device

On a forward toward the device the lessee's broker listens, on
`127.0.0.1` of the lessee's machine, and the node connects each
connection made there to the forward's target within 10 s. How depends on
the device:

| Device kind | Target | The node connects |
| --- | --- | --- |
| Android phone or emulator | `tcp:<port>`, `localabstract:<name>` | through its adb server, with no `adb forward` listener: the server `ADB_SERVER_SOCKET` (`tcp:<host>:<port>`) names, else `ANDROID_ADB_SERVER_ADDRESS` and `ANDROID_ADB_SERVER_PORT`, else `127.0.0.1:5037` |
| Physical iPhone or iPad | `tcp:<port>` | through usbmux; when usbmux does not have the phone, the go-ios tunnel, then the CoreDevice tunnel, the order WebDriverAgent is reached in; one that hangs is given up after 3 s. The path found is kept for the forward's life and looked for again when it fails, but for a go-ios tunnel in userspace, whose failure does not show: over one, each connection tries usbmux first; usbmuxd's id of the phone is asked for on each connection |
| iOS simulator | `tcp:<port>` | to the node's own `127.0.0.1` or `[::1]`, after the check below |
| Browser on the node | `devtools` | to nothing: the engine serves it ([hub.md](hub.md#devtools-of-a-leased-browser)) |

None of these needs the phone's Wi-Fi address.

**The simulator's port check.** A simulator shares the node's loopback, so
a port there may belong to the node itself, to another lease's simulator
or to another agent's server. The node therefore connects only where one
of the leased simulator's own processes (the pid set of the loopback peer
check above) listens, on the address family it listens on. It checks when
the forward is made and again for each connection, within 250 ms
("nothing in <simulator> listens on port <port>").

Another process may still listen on `127.0.0.1` at the same port beside an
app that listens on every address, and macOS gives it the connection. So
after connecting, the node looks every 50 ms for the accepted end among
the simulator's processes, and passes no byte before it is found. When it
is not found within the 10 s, because another process took the connection
or the app has not accepted it, the connection is closed ("no process of
<simulator> accepted the connection on port <port>").

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `UNSUPPORTED: no traffic shaper is configured for <id> on this host` | No entry for that exact id in this host's file, or no file. Check `maestro-d devices` for the id and which host owns the device |
| `USAGE: network config …: mode 0644 is readable by others` | `chmod 600` the file |
| `USAGE: network config …: device <id>: …` | That device's calls fail validation; the message names the key |
| `COMMAND_FAILED: setTrafficShape: POST … answered 4xx/5xx: …` | The shaper refused the call; its answer follows |
| The call succeeds but nothing changes on the device | The shaper accepted it but does not see the device's traffic — check the shaper's own view of the device |

Every call is logged in the daemon log (`<home>/run/<daemon>/daemon.log`)
with the device, the command, the method, the URL, the status and the
time. Header values, any user-info in the URL and its query string are
written as `[redacted]`, in the log and in a failed step's message; bodies
are not logged.
