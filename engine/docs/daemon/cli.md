# CLI

`maestro-d` is `maestro-runner` with more commands. Everything upstream
has (`test`, `devices`, `doctor`, `hierarchy`, `screenshot`, `wda`, `lint`)
works unchanged; this page covers what the fork adds. `maestro-d --help`
lists it all, `maestro-d commands` lists the one-shot commands and
`maestro-d <command> --help` shows one command's fields.

## One-shot commands

Every YAML command is a subcommand. The positional argument is the bare value
the YAML would hold; `--<field> value` sets map fields.

```sh
maestro-d tapOn Login                     # - tapOn: Login
maestro-d tapOn --id submit --index 1     # - tapOn: {id: submit, index: 1}
maestro-d tapOn Login --optional          # - tapOn: {text: Login, optional: true}
maestro-d inputText "alice@example.com"
maestro-d swipe --direction UP --duration 400
maestro-d assertVisible Welcome --timeout 10000
maestro-d back                            # value-less commands take nothing
maestro-d launchApp co.edgesecure.app --clearState
maestro-d setLocation --latitude 37.77 --longitude -122.41
maestro-d setStatusBar demo --time 9:41 --battery 100   # live puts it back; UNSUPPORTED on a physical iPhone or iPad
maestro-d setTextSize accessibilityLarge             # iOS Dynamic Type; resetTextSize goes back to the starting size
maestro-d setDeviceEmulation --timezone Asia/Tokyo --mediaFeatures '{"prefers-reduced-motion": "reduce"}'   # the browser and Android; iOS takes mediaFeatures only
maestro-d setDeviceEmulation --touch.enabled true --safeAreaInsets.bottom 34
maestro-d setDeviceEmulation --locale de-DE --appId com.example.app   # Android 13+: one app's language
maestro-d getDeviceEmulation --json | jq .data
maestro-d resetDeviceEmulation --keys '[timezone]'   # or bare: everything
maestro-d setViewport --width 390 --height 844 --deviceScaleFactor 3 --mobile   # the browser only
maestro-d addInitScript --name mic --file "$PWD/fakeMic.js" --allFrames   # the browser only: runs before every document's own scripts, from the next one on
maestro-d addInitScript --name marker --script 'window.__marker = 1'
maestro-d removeInitScript mic
maestro-d switchFrame 'https://pay.example/card*'    # the browser: later steps work in that iframe; --top goes back to the page
maestro-d keyboardVisible --json | jq .data.visible
maestro-d startSampler memory --appId com.example.app --intervalMs 500
maestro-d stopSampler memory --json | jq .data.mean
maestro-d assertWithAI "A sign-in form with an email field is on screen" --json | jq .data.verdict
maestro-d assertWithAI --assertion "…" --thresholds.jevPass 1.0 --budgetUsd 0.25
maestro-d assertWithAI --assertion "the same rows and toggle states" --reference settings.png   # Claude compares the screen with settings.png
maestro-d assertNoDefectsWithAI --json
```

`assertWithAI` and `assertNoDefectsWithAI` exit 0 for every verdict
(`pass`, `fail` or `unsure`): read `data.verdict` from `--json`
([the AI checks](rest.md#ai-checks)). With `--reference` the Claude stages
compare the screen with that image and Jev is skipped (`reason:
unsupported`); with `--target-hub` the file is uploaded.

`addInitScript --script` takes the text as it is, also one that starts with
`{` or `[`, and expands no `${...}` in it. On a local daemon give `--file` an
absolute path: a relative one does not start from the shell's directory, and
neither does one in a step list that `run` takes
([init scripts](rest.md#init-scripts)). With `--target-hub` a relative `--file`
starts from the shell's directory, and the file is uploaded. In a flow file it
starts from the flow's directory.

`attach` and `lease` have no flag for init scripts: give the browser those that
its first page needs through REST or the JavaScript client. When a command
attaches the device again after a hub restart, it uploads the script files of
the attach on file. If that attach had scripts given as text, which
`leases.json` does not keep, the command is `USAGE` and names them.

**Holding a pointer or a key between commands** (the browser only). Every
gesture above is one command from press to release; `pointerDown` presses
and keeps the press, so the commands after it see the page mid-drag, until
`pointerUp` releases it:

```sh
maestro-d pointerDown "120, 340"                 # press the mouse there and hold (--pointerType touch for a touch)
maestro-d pointerMove --x 320 --y 340 --steps 10 # ten moves, the button still down
maestro-d assertVisible "Drop here"              # the page, mid-drag
maestro-d takeScreenshot mid-drag.png
maestro-d pointerUp                              # release where it is (or pointerUp "330, 350")
maestro-d keyDown shift                          # held until keyUp shift; its modifier goes with the pointer's events
maestro-d keyUp shift
```

A point is `"x, y"` in CSS pixels of the viewport (or `--x` and `--y`), or
`"x%, y%"`. A second `pointerDown` while one is held, and `pointerUp`,
`keyUp` with nothing held, fail the step (exit 1). Detaching releases
whatever is still held. Android and iOS answer `UNSUPPORTED` (exit 2)
naming the browser driver. See [the reference](rest.md#a-pointer-or-a-key-held-between-commands).

**Holding a request between commands** (the browser only). `holdNetwork` holds
the next request that matches, so the commands after it see the page while it
waits, until `releaseNetwork` settles it:

```sh
maestro-d holdNetwork --name save --url '*/api/items' --method POST
maestro-d tapOn Save
maestro-d waitForHeldRequest save --json | jq .data.postData
maestro-d assertVisible "Saving…"                # the page, while the request waits
maestro-d releaseNetwork save                    # it goes on to its server
maestro-d releaseNetwork --name save --action fail --reason ConnectionRefused              # or fails
maestro-d releaseNetwork --name save --action fulfill --response '{status: 503, body: busy}'   # or is answered
```

A release with nothing held fails the step (exit 1) and says why. A request goes
on by itself after `--holdTimeoutMs` (60000), and detaching fails what is still
held. See [the reference](rest.md#held-requests).

Rules:

- **Bare value → scalar field.** Which field is shown by `--help`
  ("A bare value sets `text`") and in [commands.md](commands.md). Commands
  without one (`setLocation`, `assertCondition`, …) take fields only.
- **No value at all** is allowed where YAML allows it: `launchApp`,
  `stopApp`, `killApp`, `clearState` (the attach `--app-id`),
  `takeScreenshot`, `scroll`, `eraseText`, `waitForAnimationToEnd`,
  `startRecording`, `stopRecording`, `setTrafficShape`,
  `resetDeviceEmulation`, `assertNoDefectsWithAI`, `getNetworkLog`,
  `waitForNetworkIdle`, `pointerUp`, and the commands that take no value
  (`back`, `clearNetworkLog`, …). Anything else without a value or field is
  `USAGE`.
- **True or false fields** need no value for true: `--clearState` is
  `--clearState true`. For false, `--entries false` or `--entries=false`.
  `--optional` works the same way. A bare value that is itself `true` or
  `false` goes before the flag: `assertTrue false --optional`.
- **Nested fields** use dots: `--childOf.id container`,
  `--visible.text "Loading"` (for `extendedWaitUntil`).
- **Lists and maps** are JSON or YAML in one argument:
  `--containsDescendants '[{"text":"A"},{"id":"b"}]'`,
  `--env '{USER: alice}'`.
- **Nested steps** (`repeat`, `retry`, `runFlow` with inline `commands`)
  come from `--yaml FILE` or `--yaml -` (stdin) holding the command's whole
  YAML value:

  ```sh
  maestro-d repeat --yaml - <<'EOF'
  times: 3
  commands:
    - tapOn: Next
    - waitForAnimationToEnd
  EOF
  ```

- **Every command** also takes `--optional`, `--label TEXT`, `--timeout MS`
  and `--platform android|ios|web` (skip the step on other platforms; on the
  first command for a device it also selects the platform to attach with).
- **Unknown fields are rejected** (`USAGE`, exit 2) before anything reaches
  the device.
- **`${VAR}`** expands from session variables (`-e`, `set`, `copyTextFrom`
  outputs) exactly as in a flow: `maestro-d assertTrue '${count > 3}'`.
  Quote it so the shell does not expand it first.

### Output

One human line per step on stdout, the JSON failure envelope on stderr:

```
$ maestro-d tapOn Login
✓ tapOn: text="Login" (312ms)
$ maestro-d assertVisible Nope --timeout 2000; echo "exit $?"
✗ assertVisible — Element not found: text="Nope" (timeout 2000ms) (2011ms)
  screenshot: assets/flow-000/cmd-004-after.png
Error: Element not found: text="Nope" (timeout 2000ms)
{ "ok": false, "exitCode": 1, "error": { "code": "COMMAND_FAILED", … } }
exit 1
```

`--json` prints the full result envelope on stdout instead (success or
failure — a failure that never reached a step, such as `DEVICE_IN_USE`,
puts the error envelope there), which is what scripts and agents should
parse:

```sh
maestro-d copyTextFrom --id balance --json | jq -r .data
```

Exit codes are in the [error table](README.md#errors-and-exit-codes).

### Which daemon, which device

Flags accepted by every command, anywhere on the line:

| flag | |
| --- | --- |
| `-n, --daemon NAME` | daemon name (default `$MAESTRO_D`, else `default`) |
| `--device, --udid ID` | device (default `$MAESTRO_DEVICE`, else the only attached device; otherwise exit 2 listing what is attached) |
| `--json` | full JSON result on stdout |
| `--verbose` | progress lines on stderr ("Starting daemon…", "Attaching…") |
| `--no-spawn` | fail (`DAEMON_UNAVAILABLE`) instead of starting the daemon |
| `--no-wait` | fail (`BUSY`) instead of queueing behind a step already running on the device |
| `--idle-timeout N`, `--http ADDR`, `--token T`, `--start-timeout N` | used only when this call spawns the daemon |
| attach flags (`--platform`, `--driver`, `--app-file`, `--app-id`, `--team-id`, `-e KEY=VALUE`, …) | used only when this call attaches the device; see `attach` below |

When a command has a field with the same name as one of these flags the
field wins — `openBrowser --url`, `openLink --browser`, `runFlow --env` — so
give the attach setting to `attach` instead. `--daemon`, `--device`, `--json`
and the other daemon flags never collide with a field (which is why the
daemon is `--daemon`, not `--name`: `tapOn --name` is the form-field
selector).

So the very first command on a fresh machine can be the whole setup:

```sh
maestro-d launchApp co.edgesecure.app \
  --device FAKE-IOS-UDID-0001 --platform ios --team-id G5LQ7MERPK
```

It spawns the daemon, attaches the iPhone (starting WebDriverAgent), runs the
step and leaves both in place for the next command. If the device is already
attached, attach flags are ignored (a warning goes to stderr when `--app-id`
differs from the one in effect; `detach` and `attach` again to change them).

### Another machine's daemon: `--target-hub`

Every client command — the one-shots, `run`, `device …`, `attach`,
`detach`, `get`, `set`, `eval`, `status`, `install`, `uninstall`, `lease`,
`renew` and `release` — also takes:

| flag | |
| --- | --- |
| `--target-hub[=HOST[:PORT]]` | talk to the daemon at `HOST:PORT` over TCP instead of the local one (default `$MAESTRO_D_HUB`). Bare means `localhost:7433`; the port defaults to 7433; `https://HOST[:PORT]` uses TLS |
| `--token T` | the bearer token it requires (default `$MAESTRO_D_TOKEN`) |
| `--ca FILE` | a PEM trust root for a daemon with a self-signed certificate (default `$MAESTRO_D_CA`) |

The value must be joined with `=`: the flag never takes the next word, so
in `maestro-d tapOn --target-hub Login`, `Login` is still the text to tap
(and the daemon is `localhost:7433`).

```sh
# on the device's machine
maestro-d-hub start --token "$T" --peer-token "$PEER_TOKEN"
# anywhere on the network
export MAESTRO_D_TOKEN=$T
maestro-d device list --target-hub=192.168.64.1
maestro-d lease --device "$UDID" --target-hub=192.168.64.1
maestro-d launchApp com.apple.Preferences --target-hub=192.168.64.1 --device "$UDID"
maestro-d get screenshot --target-hub=192.168.64.1 --device "$UDID" --out shot.png
```

A targeted command never starts a daemon; an unreachable one exits 3
(`DAEMON_UNAVAILABLE`), and a missing or wrong token exits 2 (`USAGE`).
It sends no working directory, because the daemon is on another machine.

**Whole flows run on the device's host.** `run FILE --target-hub…` packs the
file with everything it uses (`maestro-d pack --flow`, below), uploads the
files the daemon lacks, and posts the bundle: a file with a config header
runs as a flow (`POST …/flows {bundle, env}`), a step list step by step
(`POST …/steps {bundle, continueOnError}`, so `--continue-on-error` keeps
its meaning). The flow's `runFlow`, `retry`, hooks, JavaScript and
subflows all run on the daemon, with one request for the run. Its output
files come back beside the flow, where a local run writes them:
`takeScreenshot: x` in `sub/open.yaml` lands in `sub/x.png`. `run -` packs
stdin as a step list or flow sitting in the working directory. `--include
GLOB` adds files a flow opens dynamically. A path that cannot be packed — a
`${VAR}` no `-e` resolves, a missing file, an absolute path, an output path
that leaves the flow's directory — stops the run before any upload, naming
the step and field.

```sh
maestro-d run e2e/testdata/hub/main.yaml --target-hub=192.168.64.1 --device "$UDID"
```

A JSON or YAML value sets a nested field. `assertScreenshot`'s `regions` takes
include and exclude boxes in the screenshot's own pixels, here leaving the status
bar out of the comparison ([screenshot comparison](rest.md#screenshot-comparison)):

```sh
maestro-d assertScreenshot --path home.png --thresholdPercentage 99.9 \
  --regions '{"exclude":[{"x":0,"y":0,"width":1170,"height":140}]}' --captureOut home-now.png
```

**Files travel with the command.** A one-shot's input files — `addMedia`
files, a `runScript` ending in `.js`, an `assertScreenshot` reference, an
`assertWithAI` `--reference`, `runWebViewScript`/`runBrowserScript`, `addInitScript` `--file`, `uploadFile`, `loadAuthState`, and
`attach`'s `--app-file` — are packed (`maestro-d pack`),
uploaded only when the daemon lacks them (stderr says which), and sent as
`blob:` refs. A bare value counts: `addMedia photo.png` is uploaded like
`--files`. Its output files — `takeScreenshot --path`, `saveAuthState` —
are written on the daemon and fetched back to the path you gave
(`takeScreenshot --path name` writes `name.png`). An `assertScreenshot`
reference you do not have yet is a baseline the run writes and fetches
back; a mismatch fetches `<ref>_diff.png` beside your reference. A flow
file in `runFlow` (and its `else`) or `retry` is packed with its whole
closure into one bundle and sent as a `bundle:` ref, and the outputs its
subflow writes come back relative to that bundle's directory:
`runFlow sub/open.yaml` fetches `takeScreenshot: x` to `sub/x.png`. That daemon treats
a caller from beyond loopback as **remote**: `runShell` and host paths in
steps are refused with `FORBIDDEN` (exit 2) — see
[remote callers](rest.md#remote-callers). For the same reason a targeted
command refuses `--output-dir` and `--user-data-dir` (`USAGE`), and ignores
an `--output-dir` that came only from `MAESTRO_OUTPUT`, with a note on
stderr. It also refuses `--caps` or `APPIUM_CAPS` (`USAGE`) before sending:
a remote caller gets no Appium driver (`--driver appium` and
`--appium-url` are refused by the daemon with `FORBIDDEN`).

Over TCP every step-running request (and `install`) carries a request id, and the CLI
retries a dropped connection with the same id up to 3 times (0.5 s, 1 s,
2 s); the daemon runs each id once. `--verbose` prints each retry.

### Sharing devices: `hub start` and leases

Run `maestro-d-hub devices` on the device host. Every devices subcommand
accepts `--config FILE` and `--json`. It uses the hub's Unix socket when
running and works directly on the config file when the hub is stopped.
[Device config](config.md)

A **hub** is a daemon that shares this machine's devices with clients on the
network. It lends each device to one client at a time, with a **lease**.

```sh
# on the device host, list the device ID in config.json and use mode 0600 for the token files
maestro-d-hub start --token-file ~/.maestro-d/hub-token --peer-token-file ~/.maestro-d/peer-token
# anywhere on the network
export MAESTRO_D_TOKEN=$(cat hub-token)
maestro-d device list --target-hub=192.168.64.1          # LEASE: holder and time left, next reservation, or available
maestro-d lease --device "$UDID" --ttl 2h --target-hub=192.168.64.1   # leasing is always explicit
maestro-d tapOn General --target-hub=192.168.64.1 --device "$UDID"   # sends the lease on file
maestro-d renew --device "$UDID" --target-hub=192.168.64.1           # only renew moves the window's end
maestro-d release --device "$UDID" --target-hub=192.168.64.1
maestro-d reserve --device "$UDID" --start-at 2h --ttl 1h --target-hub=192.168.64.1   # a window that starts later
maestro-d claim --lease "$LEASE" --target-hub=192.168.64.1          # from its start, on any machine
```

| command | |
| --- | --- |
| `maestro-d-hub start [--name NAME] [--listen ADDR] [--advertise HOST:PORT] [--peer HOST[:PORT] …] [--no-mdns] --token T \| --token-file F --peer-token P \| --peer-token-file F [--tls-cert F --tls-key F] [--peer-ca F] [--lease-max [DEVICE=]DURATION …] [--reservation-lead DURATION] [--allow-remote-shell] [--pass-env NAME …] [--config F] [--foreground]` | start this machine’s hub in the background, with no idle timeout. `--name` is its name in the mesh (default: the short host name). `--listen` defaults to `:7433` and, unlike `--http`, binds every interface. Both tokens are required; the `-file` forms read a file only its owner can read, and the detached hub gets them through its environment, never its command line. At launch it advertises itself with mDNS, browses 3 s and dials every hub found plus every `--peer` (`--no-mdns` skips the LAN); it reports ready once every `--peer` answered, or after 10 s, and exits 5 when every `--peer` refused it (`HUB_NAME_TAKEN` for the peer's own name, `HUB_VERSION`). List each shared device's ID in [config.json](config.md). `--lease-max` sets the longest lease window: `DURATION` (`8h`, `90m`, or seconds) for the whole hub (default 8h), `DEVICE=DURATION` (repeatable) for one device by id or name. `--reservation-lead` is how far ahead a reservation may start (default 24h). `--config` names the [device config](config.md) (default `<home>/config.json`). `--foreground` runs it in this process, for a supervisor. See [hub.md](hub.md) |
| `maestro-d-hub devices [--json] [--config FILE]` | List configured devices with their descriptions, discovery and lease state. |
| `maestro-d-hub devices add ID [--description TEXT]` | Share a device, including a device currently offline. |
| `maestro-d-hub devices set ID --description TEXT` | Set the description. An empty string clears it. |
| `maestro-d-hub devices remove ID [--end-leases]` | Remove a device. Use `--end-leases` to end its grants and reservations. |
| `maestro-d-hub stop [--end-leases]` | stop the hub, detach drivers and close peer links. Active leases and their booted devices survive by default. Add `--end-leases` to end those leases. Future reservations survive either form |
| `maestro-d-hub status [--json]` | the hub's name, version and listener, and for each peer its address, link state, direction, RTT and device count (`GET /v1/hub`) |
| `maestro-d-hub service install [hub start flags]` / `uninstall [--purge]` / `status` | macOS: run the hub as the LaunchAgent `app.edge.maestro-d.hub` (one per machine; starts at login, restarts after a crash, not after `hub stop`; tokens in `<home>/hub/secrets`, never in the plist). While installed, `hub start` kickstarts it. `--purge` also deletes the tokens |
| `lease [--device ID \| --platform P --kind K --name N --os V --hub H [--boot]] [--ttl DURATION] [--holder H] [--description TEXT] [--forward] [--no-attach] [attach flags] [--json]` | lease a device, by id or by selector, and attach it (`--no-attach` only reserves it). `--ttl` is the window, a duration (`2h`, `90m`) or seconds; default 8h, or the device's maximum when that is shorter, and over the maximum is `USAGE` (exit 2) naming it. A selector takes the first free match: ready, neither leased nor attached; with `--boot`, else a shut-down simulator or AVD, which the hub boots and shuts down again when the lease ends. With `--device` while this client already holds a live lease on it, it prints that lease instead. `--json` prints `{lease: {id, device, holder, description?, startsAt, expiresAt, state, ttlSec, maxSec}, device}`. A reservation on file for the device does not stand in for a lease: the hub is asked, and a window that reaches a reservation is `DEVICE_IN_USE` naming `nextStartsAt`. `--forward` (Mason's engine) asks for a device whose node can forward ports (`require: ["portForward"]`): a selector passes over the others, and `--device` naming one that cannot, or one this client already holds under a lease taken without `--forward`, is `CAPABILITY_UNAVAILABLE` (exit 2) with the reason; a phone with no known address is passed over by a selector and leased by `--device`, for forwards toward the device only; only such a lease may add forwards ([Forwards](rest.md#forwards-masons-engine)) |
| `reserve (--device ID \| --platform P --kind K --name N --os V --os-min V --os-max V --hub H) --start-at TIME [--ttl DURATION] [--holder H] [--description TEXT] [--json]` | reserve a device for a window that starts later (`POST /v1/reservations`). `--start-at` is an RFC 3339 time or a duration from now (`90m`, `2h`), by this machine's clock, which must be within 60 s of the hub's (`USAGE` with `reason: clock-skew` otherwise); at most the hub's lead ahead (24h by default). `--ttl` as for `lease`. A selector takes the first device free for the whole window, ready now. The reservation is recorded in `leases.json`; before its start a command on the device is `LEASE_NOT_STARTED` (exit 5), and from it the command sends it and attaches the device. A hub that predates reservations is `USAGE` "does not take reservations" |
| `claim --lease ID [--no-attach] [attach flags] [--json]` | take a lease by its id, from any machine: a reservation once it has started, or a lease handed over. It records it in `leases.json` and attaches the device (`--no-attach` only records it). A reservation that has not started is `LEASE_NOT_STARTED` (exit 5), and nothing is recorded |
| `renew [--device ID \| --lease ID] [--ttl DURATION] [--holder H] [--json]` | renew this client's lease on a device, or one lease by its id, on file or not (with neither, every lease it holds on that hub that has started): its end moves to now plus `--ttl` (default the lease's own window). Over the device's maximum is `USAGE`, into the device's next reservation `DEVICE_IN_USE`; with no lease to renew, `LEASE_REQUIRED` (exit 5). With neither flag, a lease that has ended or is another holder's is reported and passed over ([Whose leases](#whose-leases-renew-and-release-act-on)) |
| `release --device ID \| --lease ID \| --all [--holder H] [--json]` | end this client's leases on a device, its reservations included (or one lease by id, which the hub is asked about even when it is not on file, or all of them on that hub: [Whose leases](#whose-leases-renew-and-release-act-on)); the hub detaches the device, and a reservation is cancelled without touching it. Against a daemon without leases it does nothing and exits 0 |

**A mesh of hubs.** Hubs link with each other ([hub.md](hub.md)), and any hub
serves every hub's devices. On a hub every device id is `<localId>@<hub>` and
every lease id `<uuid>@<hub>`; `device list` through any hub lists every hub's
devices (a hub that did not answer is named on stderr as `unreachable`, or as
`stale: hub <hub> (listed <age> ago; <error>)` when it is linked and its
devices are listed from its last good answer, up to 10 minutes old), and a
command for `<udid>@hub-a` sent to hub-b runs on hub-a. The last good answer is
one to the same caller: without one, a hub that does not answer is
`unreachable` and none of its devices are listed. An unqualified `--device`
resolves to the one hub that has it. `device catalog`, `device create` and
`device start` take `--hub NAME` to act on another hub's machine. A hub whose
link is down fails its devices' requests `PEER_UNAVAILABLE` (exit 3).

How leases work:

- **Every command that drives a device needs its lease.** That is attach,
  detach, every one-shot, `run`, `get`, `set`, `eval`, `install`,
  `uninstall` and the uploads. Without it the hub answers `LEASE_REQUIRED`;
  with a lease that has ended, `LEASE_EXPIRED` (both exit 5). `device list`
  and a device's own record stay open to every client. With a reservation
  that has not started, `LEASE_NOT_STARTED` (exit 5), naming its start.
- **Leasing is always explicit.** No command takes a lease on its own. A
  command that names a `--device` this client holds no lease on is sent
  without one, and the hub answers `LEASE_REQUIRED` (exit 5); the message
  says to run `maestro-d lease --device <id>`. `lease` itself fails
  `DEVICE_IN_USE` (exit 5), naming the holder, while another client holds
  the device.
- **leases.json.** The CLI keeps its leases in `<home>/leases.json`
  (`$MAESTRO_D_HOME`, else `~/.maestro-d`), keyed by the hub's address and
  the device id the hub returns, and sends the matching one with every
  request. Before it looks one up it normalizes `--device` through the
  hub's `GET /v1/devices/{id}`; an id the hub does not list is kept as
  given. A client may hold several leases on one device (a lease now and
  reservations later); a command sends the one that started last, else the
  reservation that starts first. An entry the hub reports expired is
  dropped; the next command then sends the device's next lease on file, or
  fails `LEASE_REQUIRED` until `maestro-d lease` takes a new one. A script
  using the JavaScript library in the same home finds these leases too.
  Processes that share the home (parallel shards) update
  it under an advisory lock on `leases.json.lock`, so none loses another's
  lease.
  A record names the holder session its lease was taken under; a command
  under another session passes it over, and `lease` never answers with it
  in place of a new lease, under another session or none.
- **A fixed window.** A lease lasts `--ttl` from its grant, used or not;
  using it never extends it. Only `maestro-d renew` moves its end. Each
  device has a maximum window (8 hours, or the hub's `--lease-max`);
  `device list --json` and the lease carry it as `maxSec`.
- **Expiry.** At the end of the window the hub ends the lease and detaches
  the device: a step still running is interrupted (`INTERRUPTED`), later
  commands with the lease fail `LEASE_EXPIRED`, a device the hub booted for
  the lease is shut down, and the device is listed as available again.
- **On a hub every TCP caller is remote**, loopback included — `runShell`
  (unless `--allow-remote-shell`) and host paths are `FORBIDDEN`, and
  sessions import none of the hub's environment except `--pass-env` names.
  Only the hub's unix socket is local; commands over it lease the same way.

```sh
LEASE=$(maestro-d lease --platform ios --kind simulator --ttl 30m --target-hub=hub.lan --json | jq -r .lease.id)
curl -H "Authorization: Bearer $T" -H "X-Maestro-Lease: $LEASE" \
  -X POST http://hub.lan:7433/v1/devices/$UDID/commands/tapOn -d '"General"'
```

#### Whose leases renew and release act on

`renew --device` and `release --device` ask the hub for this client's own
leases on the device (`GET /v1/leases?mine=1`, [rest.md](rest.md)) and join
them to the ones in `leases.json`, so a lease taken from another home or
process is found. Which leases are the client's own:

- On a `maestro-d-hub`, those taken with the same `--holder` text
  (default `user@host`). `renew` and `release` take `--holder` for a lease
  taken under another.
- On a Mason node (`mason --target`), those of the API key or account taken
  under the same **holder session**, or under none when the command runs
  under none. `MASON_HOLDER` names the session (`hs_` and 26 lowercase
  letters or digits; a malformed one is `USAGE`); without it, the command
  uses the session file, for that master and API key, of the nearest process
  above it that has one, in `~/.mason/holders/`. Every request then carries it
  in `X-Mason-Holder`, and no other session of the key can use, renew or
  release the lease.

`release --all`, and `renew` with neither `--device` nor `--lease`, act on
all of the holder session's leases, plus those in `leases.json` that belong
to no session: the home's reservations, the leases they started, and any
lease a command in the same home took under no session, a person's or
another agent's. Give agents that must not end each other's a session each,
or a `MAESTRO_D_HOME` each. Under no session they act on `leases.json`
alone, so one job's `release --all` never ends another's leases on the same
key. In these and in `release --device`, a lease that is another holder's is
reported and passed over; the command goes on with the rest, then exits with
`FORBIDDEN` (exit 2), whose `details` list the leases that were done and
`skipped`. A lease in `leases.json` that another API key took from the same home
is another holder's too. That goes for a key with `testDevices.manage` as well:
to end another holder's lease, name it with `release --lease`.

A hub that does not answer the listing is named on stderr (`unreachable: hub
bench (...)`), as `device list` names it, and the leases that were listed are
done. As the client may hold more there, the command then exits with
`PEER_UNAVAILABLE` (exit 3), whose `details` list the leases that were done and
the `unreachable` hubs: run it again. `renew --device` and `release --device`
do so only when that hub may hold the device's lease. A hub that was shut down
cleanly is not named, here or in `device list`; a lease on it is listed again
once it is back.

[`mason session`](#an-agents-holder-session-mason-session) starts a
session and keeps it alive.

A hub that predates `mine=1` lists every client's leases, and says nothing
of having filtered them; `leases.json` alone is used there. `release` then
cannot tell another API key's lease on file from this one's, nor can it with a
key that may not list leases: it warns on stderr and asks the hub to release it.

#### An agent's holder session: `mason session`

One API key often serves many agents. A **holder session** is one of them:
the leases and test machines it takes are its own, and when it dies, however
it dies, the master ends its leases and destroys its test machines. (Test
storage is kept for its own time.) An agent's first command:

```sh
eval "$(mason session start --target lab)"   # sets MASON_HOLDER
mason lease --platform ios --target lab      # taken under the session
mason session end --target lab               # frees everything it still holds
```

| command | |
| --- | --- |
| `mason session start [--pid PID] [--label TEXT] [--json]` | begin a session, watching the nearest process above the command that is not a shell or a wrapper (`sh`, `bash`, `zsh`, `dash`, `fish`, `ksh`, `env`, `timeout`, `nohup`, `script`), or `--pid`. A shell script is a shell, also when it is run by its own name: an agent that is one needs `--pid`. On Linux, stderr names each script skipped and the `--pid` that watches it, if the script's `#!` line names the shell itself: one with `#!/usr/bin/env bash` looks like any `bash`, as every script does on macOS. Prints `export MASON_HOLDER=<id>`, or `{ok, holder, pid, beater}` with `--json`, and names the watched process on stderr. The master must accept the first beat, else it fails and leaves nothing behind. Run again under the same process, it prints the session that process has at that master with that API key, whose label it changes only when `--label` is given. `--label` is the session's display name (default `user@host`) |
| `mason session status [--json]` | the session this command runs under, where it came from (`MASON_HOLDER` or a file), the watched process, whether the beater runs, and what the master says of it |
| `mason session end [--json]` | end it now, and print what was freed |

Each takes the usual `--target`, or `--url` with `--key-file` and `--pin`,
and needs a master's HTTPS address.

`start` leaves a background process, the beater, which beats the master as
often as the master asks (60 s) and looks at the watched process every 2 s.
When that process is gone it ends the session at once. If the beater dies
too, or this computer goes away, the master ends the session once two beats
are missed and the next is 15 s late, as it does when this computer sleeps that
long. When only the master's computer was asleep or down, that time is counted
from its return. A session the
master has ended stays ended. The agent's next `lease` or `machine create` is
then refused `HOLDER_ENDED` (exit 5), whether it runs under `MASON_HOLDER` or
the session's file: `eval "$(mason session start)"` again makes a new session.

The session is also written to a file under `~/.mason/holders/`, so every
`mason` command the watched process starts is under it, even when its
harness runs each one in a fresh shell that lost the variable. The
JavaScript client reads only `MASON_HOLDER`. The files are kept apart by
computer (by each boot of it) and by container, so a home that several share
serves each its own agents. A file names its API key by a SHA-256 hash alone. A
command in a container or sandbox with processes of its own does not see the
agent outside it: pass it `MASON_HOLDER`. Where there are files and the processes
cannot be read at all, or an ancestor's file cannot be read, a command stops
with a usage error rather than run under no session. The beater goes on beating
while it cannot read its session's file, and stops once the file is gone.

A session belongs to one master and one API key. An agent that uses several
starts a session with each: every command then goes under the session of the
master it talks to and the key it sends, and under none where the agent started
none. An agent whose key is replaced starts one with the new key; the master ends
the old one once its beats are refused. `MASON_HOLDER`, when set, is used at every
master with every key, so leave it unset there and let the files name the
sessions. A command to another address with the same key (a host of the master's
cluster, say) goes under the key's only session, and is a usage error when the
agent started several with that key.

Update every Mason host and worker before agents use sessions. One from before
them takes leases and test machines under none, and nothing ends those early when
the agent dies: `mason lease` and `mason machine create` then print a warning
that names what was taken under no session.

In a container the watched process can be process 1, when that is the agent itself
and not an init such as `tini`. A watched process that ends
with the command, such as `npx`, ends the session with it: name the agent
with `--pid`.

## Daemon lifecycle

| command | |
| --- | --- |
| `start [--http ADDR --token T] [--idle-timeout N] [attach flags]` | start the named daemon in the background if it is not running; with `--device` also attach |
| `serve [--http ADDR --token T] [--config F]` | Run the local daemon in the foreground. `--http` must name a loopback address. `--config` or `MAESTRO_D_CONFIG` selects the [device config](config.md), which defaults to `<home>/config.json`. |
| `status` | daemon pid, version, socket, report dir, idle deadline and its devices; exit 3 when not running |
| `ps` | every daemon of this user (running or stale) with the devices it holds |
| `stop [--all] [--timeout N]` | detach every device, shut down the simulators/emulators the daemon booted, exit |
| `gc [--dry-run] [--json] [--include-build-cache]` | run the housekeeping sweep every daemon runs half a minute after it starts and then hourly (old blobs, idle reports, dead daemons' run dirs, orphaned Chrome profiles and, on macOS, orphaned browser code-sign copies) without a daemon; `--include-build-cache` also prunes iOS runner builds unused for 30 days. See [What maestro-d keeps on disk](README.md#what-maestro-d-keeps-on-disk) |

```sh
maestro-d start --daemon ci --http 127.0.0.1:7788 --token "$TOKEN"
maestro-d ps
maestro-d stop --all
```

**Mason's engine.** `mason-engine serve`, which masond runs on each Mason
node, also takes `--forward-ports <lo>-<hi>` (environment
`MASON_FORWARD_PORTS`, default `41000-41999`): the ports its port
forwards listen on ([network](network.md#port-forwarding-listeners-masons-engine)).
A value that is not `<lo>-<hi>` is `USAGE` at start. masond sets it from
its own `--forward-ports`. The `mason` CLI adds and lists forwards with
`mason forward add|ls|rm|status` (Mason's docs/api.md, Port forwarding);
`mason forward add --to-device <target>` makes one toward the device, whose
node takes no port for it.

## Devices

| command | |
| --- | --- |
| `device list` (`ls`) `[--location local,mesh,cloud] [--provider P] [--kind K] [--name RE] [--os-min V] [--os-max V] [--available]` | connected devices, simulators (booted or not), running emulators under their AVD names, shut-down AVDs as `avd:<name>`, cloud devices, and on macOS the Mac itself as `mac` (the [computer device](../macos.md)), with attach state and a `LOCATION` column: `local`, `mesh (<machine>)` or `cloud (<provider>@<hub>)` relative to this computer (a `PROVIDER` column appears when a row is in the cloud); on a hub also a `LEASE` column: the holder and the time left, or `available`; with `--json` each entry also carries `location`, `machine`, and on a hub `maxSec` and `addresses`. The flags filter the list: `--name` is a case-insensitive regular expression on the name and id, `--os-min`/`--os-max` bound the OS version (`--os-max 17` admits 17.5), `--available` keeps devices a lease could take now. See [Cloud devices](cloud.md) |
| `device catalog [--platform ios\|android] [--available] [--hub NAME] [--location cloud] [--provider P] [--name RE] [--os-min V] [--os-max V]` | what `device create` can use: iOS runtimes and device types (simctl), Android system images (sdkmanager; `--available` adds downloadable ones) and hardware profiles (avdmanager). With `--location cloud`, the models a cloud provider can launch instead, one row each (PROVIDER, HUB, ID, PLATFORM, NAME, OS, FORM, AVAILABILITY), filtered by the other flags (`--available`: only models available now) and answered in a mesh by the hub that would launch them |
| `device create --platform ios --name N [--type T] [--runtime R] [--no-boot] [--hub NAME]` | create a simulator; defaults are the newest installed runtime and the newest iPhone it supports |
| `device create --platform android --name N [--image I] [--profile P] [--data-size S] [--install-image --accept-licenses] [--no-boot] [--hub NAME]` | create an AVD; defaults are the newest installed `google_apis` image for the host's ABI, `pixel_8` and a 6G data partition (at most 10G). With `--hub`, on that hub's machine, as for a simulator |
| `device start NAME [--platform ios\|android] [--boot-timeout N] [--hub NAME]` | boot a simulator (name or UDID) or emulator (AVD name or `avd:<name>`); recorded as daemon-owned. Without `--platform`, `avd:` means android and a listed name or UDID picks its platform |
| `device create --provider devicefarm --platform android\|ios [--name MODEL] [--os-version V \| --os-min V --os-max V] [--app FILE\|ARN] [--auxiliary-app …]… [--app-id ID] [--appium-version 2\|3] [--caps FILE] [--idle-release DUR] [--boot-timeout S]` | launch a real phone on AWS Device Farm with this daemon's own AWS credentials (direct mode); `--name` is the model (exact name, catalog id or regular expression), `--idle-release` (Go duration or seconds, default 10m, 60s–150m) releases it after that long without a request. Not on a hub: lease one (`lease --location cloud`). See [Cloud devices](cloud.md) |
| `device stop [ID] [--force] [--orphans [--devicefarm-credentials-file F \| --devicefarm-profile P]]` | shut a device down (detaching first); only daemon-booted ones without `--force`; a cloud device is released and the minutes it used printed. `--orphans` cleans up after dead daemons: it shuts down the simulators and emulators they booted and releases the cloud sessions the cloud ledger holds for them, with this shell's AWS credentials or the file or profile given; each session it releases is printed with its minutes, and one it cannot release is listed with its ARN, kept, and the command exits non-zero |
| `device delete ID\|NAME [--force]` | delete a simulator or AVD (by UDID, name, `avd:<name>` or a running emulator's serial), detaching and stopping it first; only ones `device create` made without `--force` (`DEVICE_EXTERNAL`). A cloud device is released, with its minutes |
| `lease --location cloud --platform ios\|android [--provider P] [--name MODEL] [--os-min V --os-max V] [--hub H] [--ttl D] [--idle-release D] [--appium-version 2\|3] [--attach]` | launch a cloud device for a lease on the hub that holds the provider's credentials (`hub start --devicefarm`), and attach it; the lease's end releases it, and `release` prints the device minutes. See [Cloud devices](cloud.md) |
| `devicefarm sessions [--hub NAME]` | the Device Farm project's remote access sessions: NAME (the device id), STATUS, RESULT, MODEL, MINUTES (the billed figure once the session has COMPLETED) |
| `devicefarm account [--hub NAME]` | the Device Farm account: trial minutes left of the total, the unmetered device slots and the job timeout |
| `devicefarm apps [--hub NAME]` | the project's uploaded apps: NAME (`maestro-d-<content hash>.apk\|.ipa`), TYPE, STATUS, CREATED, REF (the upload ARN) |
| `devicefarm upload FILE [--hub NAME]` | upload an `.apk` or `.ipa` from this machine and print its ARN, for `device create --app ARN`; an identical upload from the last 30 days is reused (`already uploaded (reused)`). Through a remote hub it is refused (`FORBIDDEN`): install the app on a leased cloud device instead |
| `attach --device ID [flags]` | open a driver on a device now rather than on the first command |
| `detach [--device ID \| --all]` | close the driver; the device stays as it is |

Attach flags map one to one onto maestro-runner's `test` flags:
`--platform`, `--driver`, `--app-file`, `--app-id`, `--url`, `--team-id`,
`--wda-bundle-id`, `--appium-url`, `--caps`, `-e/--env`, `--env-file`,
`--artifacts all|none|on-failure`, `--output-dir`, `--discard-reports`,
`--no-app-install`,
`--no-driver-install`, `--driver-start-timeout`, `--wait-for-idle-timeout`,
`--condition-timeout`, `--step-delay`, `--typing-frequency`,
`--command-timeout`, `--new-command-timeout`, `--alert-monitor[=false]`,
`--headed`, `--browser`, `--window-size`, `--browser-arg` (repeatable),
`--user-data-dir`,
`--android-tcp-forward`; and one of maestro-d's own, `--ai-keys-file FILE`:
a JSON file `{"jevKey": "…", "anthropicKey": "…"}` (either may be left
out), readable by its owner only (`chmod 600`; `USAGE` otherwise), whose
keys the session's `assertWithAI` and `assertNoDefectsWithAI` spend when
the daemon's own config.json has no `ai` block ([config.md](config.md#ai)).
The keys go in the attach body, never on a command line, and are never
printed. `--app-id` is the default app for `launchApp`, `stopApp`,
`killApp`, `clearState` and `setPermissions`, and the Android package a
custom-scheme `openLink` (`edge://…`) opens in when it names no `appId`.

`device create` records what it makes in `<home>/created.json`
(`$MAESTRO_D_HOME`, else `~/.maestro-d`), shared by every daemon of that
home and kept across restarts; `device delete` checks it. A new AVD's
`--data-size` is written to its `config.ini` as `disk.dataPartition.size`.
`--install-image` downloads a missing system image with `sdkmanager --install`
and needs `--accept-licenses`; without it, a missing image fails `USAGE` with
the `sdkmanager` command to run. The Android tools are looked up under
`ANDROID_HOME` / `ANDROID_SDK_ROOT`, then on `PATH`.

```sh
maestro-d device catalog --platform ios
udid=$(maestro-d device create --platform ios --name ci-phone --type "iPhone 16" --runtime iOS-26-5 --json | jq -r .device.id)
maestro-d device create --platform android --name ci-pixel --data-size 8G --no-boot   # → avd:ci-pixel
serial=$(maestro-d device start avd:ci-pixel --json | jq -r .device.id)
maestro-d device delete "$serial"                     # stops the emulator, deletes the AVD
udid=$(maestro-d device start "iPhone 16" --platform ios --json | jq -r .device.id)
maestro-d attach --device "$udid" --app-file build/Edge.app
maestro-d attach --device FAKEPIXEL0002 --app-file app-release.apk --app-id co.edgesecure.app
maestro-d attach --device mock-1 --platform mock      # a fake device for trying things out
```

## Batches, flows and state

| command | |
| --- | --- |
| `run FILE\|-  [-e K=V] [--continue-on-error]` | a file with a config header (`appId:` / `---`) runs as a flow, hooks and flow env included; a bare YAML list runs step by step in the session |
| `get screenshot [-o FILE\|-] [--image jpeg\|png] [--quality N] [--region x,y,w,h]` | PNG, or JPEG on the [computer device](../macos.md) (default `screenshot-<time>.png` or `.jpg`); `--image`, else `-o`'s extension, picks the type; `--region` captures just that rectangle, in screen pixels |
| `get hierarchy [--compact \| --find TEXT \| --raw]` | view hierarchy as the normalized JSON tree; `--compact` flat listing, `--find` matching elements (as `maestro-runner hierarchy`); `--raw` the driver's own XML/JSON |
| `get state` | foreground app, orientation, … |
| `get info` | platform, OS version, device name, app version |
| `get vars` | session variables |
| `stream [--fps N] [--audio] [--duration S] [-o FILE\|-]` | the device's live screen as fragmented MP4, to stdout (refused when stdout is a terminal) or a file, until Ctrl-C, `--duration` or the daemon ends it (exit 0 and a whole file); prints `stream: <codecs> fps=<fps> audio=<bool>` to stderr. See [streaming.md](streaming.md) |
| `get artifacts [-o DIR]` | the session's report files (screenshots, `outputs/`, recordings, report); `-o DIR` downloads them all into `DIR`, keeping their paths |
| `set KEY=VALUE …` | set session variables |
| `eval 'SCRIPT'` | run JavaScript in the session engine and print the value; `output.X` assignments persist |

```sh
printf -- '- launchApp\n- tapOn: Login\n' | maestro-d run -
maestro-d run flows/login.yaml -e USER=alice
maestro-d get hierarchy | jq '.. | .text? // empty'
maestro-d get hierarchy --find "Sign in"
maestro-d stream --fps 30 --duration 10 -o screen.mp4
maestro-d stream | ffplay -
maestro-d set USER=alice PIN=1234
maestro-d eval 'maestro.copiedText'
```

## Apps and files

| command | |
| --- | --- |
| `install FILE [--reinstall] [--platform P]` | install an `.apk`, `.app` or `.ipa` on `--device` without attaching, and print its app id when it can be read (an `.apk`'s needs `aapt2`); with `--target-hub` the file is uploaded first, unless the daemon has it. On a cloud device the app is installed into the running session, which keeps its id (`.apk` or `.ipa`) |
| `installApp --url URL --app-id ID [--headers-file FILE] [--reinstall] [--platform P]` | install a build the device's own daemon downloads from `URL` (`POST /v1/devices/{id}/apps` with `url`): on a hub, the hub the device is plugged into fetches it. `--headers-file` is a JSON object of request headers (`{"Authorization": "Bearer …"}`), readable by its owner only, so a key is never on a command line; the headers go to `URL` only, never to a redirect's target. The fetching daemon downloads only from the hosts its `config.json` lists in [`installApp.allowHosts`](config.md#installapp) (and a redirect to a DigitalOcean Space); any other host is `FORBIDDEN`, and without that block only a local caller may name a URL. Prints `Installed ID on DEVICE`, or `ID already installed on DEVICE (cached)` when the server's `ETag` matches the build installed last (`--reinstall` installs anyway); `--json` prints `{device, appId, cached, etag}`. The daemon keeps the build, which `clearState` on a physical iPhone or iPad reinstalls |
| `uninstall APP_ID` | remove an app by bundle id or package name; a cloud device refuses it (`USAGE`) |
| `shell QUERY [ARG]` | run a read-only query on the allowlist in the device's shell, under its lease on a hub (`POST /v1/devices/{id}/shell`); `ARG` fills the query's one argument. `shell packageInfo PACKAGE` prints an Android package's `versionName`, `versionCode`, `firstInstallTime` and `lastUpdateTime` (`--json`: `{device, data}`). A plain daemon answers `LEASE_REQUIRED`, a query off the allowlist `FORBIDDEN` |
| `pack PATH… [--json]` | print each file's upload unit: sha256, size and `blob:` ref. A directory (an iOS `.app`) is zipped with sorted entries and fixed timestamps, so it always hashes the same |
| `pack --flow FILE… [--base DIR] [-e K=V] [--include GLOB] [--json]` | pack flow files (the first is the root) with their dependency closure into one bundle: `runFlow` files and `else`, `retry` files, the `onFlowStart`/`onFlowComplete` hooks, `runScript` `.js` files, `addMedia`, existing `assertScreenshot` references, the other file inputs, and the root flow's `config.yaml`. `${VAR}` in a path is expanded from `-e`; an unresolvable or absolute path, or an output path with `..`, is `USAGE` naming the step. Prints the manifest `{root, files: {relPath: sha256}}`, relative to the files' common directory, and its sha256. `--base DIR` places the first file as if it sat in `DIR` (the JS library's inline steps) |

```sh
maestro-d install drivers/android/settings_apk-debug.apk --device emulator-5554
maestro-d install build/My.app --device "$UDID" --target-hub=192.168.64.1
maestro-d installApp --url https://builds.example/api/v2/builds/42/download \
  --headers-file ~/.config/builds/headers.json --app-id com.example.app --device R5CT1234567@hub-b
maestro-d uninstall io.appium.settings --device emulator-5554
maestro-d shell packageInfo com.android.chrome --device R5CT1234567@hub-b
maestro-d pack --flow e2e/testdata/hub/main.yaml --json
maestro-d get artifacts --device "$UDID" --target-hub=192.168.64.1 -o artifacts/
```

## Environment

| variable | |
| --- | --- |
| `MAESTRO_D` | default `--daemon` |
| `MAESTRO_DEVICE` | default `--device` |
| `MAESTRO_D_HOME` | run-file root: sockets, logs, reports (default `~/.maestro-d`) |
| `MAESTRO_D_BIN` | binary to spawn as the daemon (default: this executable) |
| `MAESTRO_D_HUB` | default `--target-hub` (a TCP daemon or hub to talk to instead of the local one) |
| `MAESTRO_D_TOKEN` | default `--token` |
| `MAESTRO_D_CA` | default `--ca` |
| `MASON_HOLDER` | the holder session `--target` requests are made under ([Whose leases](#whose-leases-renew-and-release-act-on)) |
| `MAESTRO_D_TLS_CERT`, `MAESTRO_D_TLS_KEY` | default `maestro-d-hub start` `--tls-cert`/`--tls-key` |
| `MAESTRO_D_LISTEN` | default `hub start --listen` |
| `MAESTRO_D_MOCK_DEVICES` | tests only: `mock-1,mock-2` lists those mock-driver devices as ready, so leases and selectors see them (the mock driver attaches any id but lists none) |
| `MAESTRO_D_HOUSEKEEPING_INTERVAL` | how often a running daemon sweeps its home (a Go duration, default `1h`) |
| `MAESTRO_D_CODE_SIGN_CLONE_ROOT` | macOS: the directory whose `org.chromium.Chromium.code_sign_clone` and `com.google.Chrome.code_sign_clone` the sweep cleans (default: `X` beside the directory `getconf DARWIN_USER_TEMP_DIR` prints). Set it to a scratch path in tests, so a sweep never removes real copies |
| `MAESTRO_D_BROWSER_JOB` | `off` in the daemon's environment launches its browsers directly on a Mac that coalesces its timers, rather than in a launchd job ([README.md](README.md#browsers-and-macos-timer-coalescing)) |
| `MAESTRO_D_ANDROID_TRACE` | `1` makes the Android drivers write a redacted, capped `client.log` into the report directory |
| `MAESTRO_RUNNER_HOME` | install home: `bin/`, `drivers/`, `cache/`, `browsers/` (default: the parent of the binary's `bin/`, i.e. `~/.maestro-d`). Upstream's variable, upstream's name |

## Recipes

**An agent driving one device.** Pick a name and a device once, then every
command is short:

```sh
export MAESTRO_D=task-1234 MAESTRO_DEVICE=FAKEPIXEL0002
maestro-d ps                                  # nobody else on that device?
maestro-d launchApp co.edgesecure.app --clearState
maestro-d tapOn "Get started"
maestro-d get screenshot -o step1.png
…
maestro-d stop
```

**Poll for something.**

```sh
until maestro-d assertVisible "Synced" --timeout 1000 2>/dev/null; do
  maestro-d swipe --direction DOWN
done
```

**Parse results.**

```sh
if ! out=$(maestro-d tapOn Login --json 2>&1); then
  echo "$out" | jq -r '.error.code + ": " + .error.message'
fi
```
