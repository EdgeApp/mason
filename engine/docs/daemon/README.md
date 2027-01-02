# The maestro-d daemon

Mason 2.0 replaces standalone maestro-d: see [docs/migrating-to-mason.md](../../../docs/migrating-to-mason.md).

maestro-d is [maestro-runner](https://github.com/devicelab-dev/maestro-runner)
plus a persistent background process. maestro-runner runs a YAML flow file from
start to finish: it opens a driver on the device, executes the steps, writes a
report and closes the driver. That is the right shape for a test suite but the
wrong one for an agent or a script that wants to *drive* a device — tap,
look, decide, tap again — where writing a flow file per step and paying the
driver start-up (seconds on Android, tens of seconds for WebDriverAgent on a
physical iPhone) every time is unworkable.

The daemon keeps the driver open. Every YAML command becomes something you can
call one at a time:

| surface | example | docs |
| --- | --- | --- |
| CLI | `maestro-d tapOn Login --device FAKEPIXEL0002` | [cli.md](cli.md) |
| REST | `POST /v1/devices/FAKEPIXEL0002/commands/tapOn` with body `"Login"` | [rest.md](rest.md) |
| JavaScript | `await device.tapOn('Login')` | [js.md](js.md) |

The [command reference](commands.md) lists every command with its fields;
it is generated from the flow parser, so it cannot drift from what the
runner accepts. [network.md](network.md) covers traffic shaping through
each host's configured shaper calls. [streaming.md](streaming.md) covers live screen streams,
the browser viewer and recordings. [cloud.md](cloud.md) covers where each
device is (local, mesh or cloud), the listing filters, and real phones on
AWS Device Farm. [UPSTREAM.md](UPSTREAM.md) describes
how the fork tracks maestro-runner.

## How it works

```
maestro-d tapOn Login ──┐
node script (maestro-d) ─┼── unix socket ──▶ maestro-d serve ──▶ driver ──▶ device
curl http://127.0.0.1:7788 ──┘   (or TCP)         (one process per --daemon)
```

1. **First call spawns the daemon.** `maestro-d tapOn …`, `MaestroD.connect()`
   and `maestro-d start` all look for a daemon called `<name>` (`--daemon`,
   `$MAESTRO_D`, default `default`). If none is running they start
   `maestro-d serve --daemon <name>` detached, wait for it to write
   `daemon.json` and answer on its socket, then proceed. This is the
   Edge CLI engine pattern: the caller never manages the process.
2. **The daemon attaches devices.** Attaching opens a driver on a device
   (UIAutomator2, WebDriverAgent, Playwright, the computer device's VNC
   connection to its own Mac — [macos.md](../macos.md) — …) exactly as
   `maestro-runner test` would, using the same run configuration
   (`--platform`, `--team-id`, `--app-file`, …). A daemon can hold several
   devices; each has its own session — variables, JavaScript engine, report
   directory. Attaching never launches or restarts an app: the driver
   session it opens (WebDriverAgent's, on iOS) names no app, so whatever
   is on screen stays as it is, and `--app-id` only becomes the default
   for a later `launchApp`. An attach that cannot open that session fails
   with `DEVICE_ERROR` rather than leaving a device on which every tap
   would fail.
3. **Steps go through the runner unchanged.** A command arrives as the YAML
   value it would have in a flow file (`Login`, `{id: submit}`), is parsed by
   the flow parser and executed by the flow runner with the device's session.
   Screenshots, hierarchies and reports land where a flow run would put them.
   Steps on one device are serialised; steps on different devices run in
   parallel.
4. **The daemon goes away on its own.** After 30 minutes without a request
   (`--idle-timeout`; 0 disables) it detaches everything, shuts down any
   simulator or emulator *it* booted, and exits. `maestro-d stop` does
   the same immediately.

## Names, devices and sharing

- **One daemon per name, many devices per daemon.** Names are how
  independent processes stay out of each other's way: an agent working on a
  task uses `--daemon <task>` (or exports `MAESTRO_D=<task>`) and gets a
  daemon nobody else touches.
- **A device belongs to one daemon at a time.** Attaching a device another
  daemon holds fails with `DEVICE_IN_USE`. `maestro-d ps` shows every
  daemon of the current user and the devices each holds; check it before
  picking a device.
- **The daemon only stops what it started.** Devices and simulators that
  were running before the daemon attached are left running when it stops.
  Simulators/emulators booted through the daemon (`device start`,
  `POST /v1/devices`) are recorded in `devices.json` and shut down at exit;
  `device stop --force` overrides the rule for one device and
  `device stop --orphans` cleans up after a daemon that died. For a stopped
  hub it skips the devices its unfinished leases and boot duties still cover.

## Web pages on Android

Since Chrome 158 UiAutomator sees a web page as one empty view, unless an
accessibility service runs on the phone. With the default uiautomator2
driver the engine reads such a page itself, over the DevTools socket that
Chrome always has and that an app's WebView has once the app calls
`WebView.setWebContentsDebuggingEnabled(true)`. Its elements are put at their
place on the screen in the hierarchy, and every step finds them by `text`
(their text, accessible name or placeholder) or `id`:

- **The screen's own elements go first.** A match in a dialog or in Chrome's
  toolbar is used before one in the page. In a page, an element with exactly
  the `id` asked for is used before one whose `id` only contains it. Taps and
  typing are real input at the element's place.
- **Typed text goes in as key events**, so the phone's keyboard may capitalise
  or autocorrect it ("typed 123" becomes "Typed 123"). A field with
  `autocapitalize=off autocorrect=off` takes it exactly.
- **Only the page on screen is read**: the visible tab of the browser in
  front, or up to three WebViews of the app in front. No tab is opened,
  closed or switched to.
- **A page that cannot be read is not an empty one.** While one does not
  answer (its script is busy, an `alert()` is open) or is too large to read
  within 1 s, a step that finds nothing fails with that reason, and
  `assertNotVisible` and `waitUntil: notVisible` do not pass. The hierarchy is
  then the native one, with what could be read. Two browser windows side by
  side are not read either, as nothing says which tab is in which.
- **An app's WebView without `setWebContentsDebuggingEnabled(true)` is not
  covered.** Most release builds are like that. The engine cannot tell its page
  from an empty view: nothing in it is found, and `assertNotVisible` and
  `waitUntil: notVisible` pass over it, whatever it shows.
- **In split screen only a page of the app in focus is covered.** One in the
  other app's half is not read: nothing in it is found, and `assertNotVisible`
  and `waitUntil: notVisible` pass over it, whatever it shows. Tap in its half
  first.
- **`scrollUntilVisible`** goes on while more of the element is out of view in
  the scroll's direction than `visibilityPercentage` allows (nothing, by
  default). What is out of view at another edge, or cropped
  by a box that does not scroll, does not count.
- **Names** come from `aria-labelledby` (of controls and images),
  `aria-label`, `alt`, `title` and an SVG's `<title>`.
- **While a modal dialog is open** (`showModal()`), only the dialog is read.
- **What is not read:** a frame of another origin, a closed shadow root, and
  what is hidden, scrolled out of view or marked `aria-hidden`. Nothing in
  these is found, and `assertNotVisible` and `waitUntil: notVisible` pass over
  them, also when such a frame, a payment form for example, shows the text. A
  password field gives bullets in place of its value.

`evalWebViewScript` and `runWebViewScript` run in the same page.

While Chrome's data is new, or was cleared, Chrome shows a welcome screen
("Make Chrome your own") in place of the page, and then a dialog about
notifications over it. On a phone a hub shares, `openLink` and `openBrowser` of
an `http` or `https` link that opens in Chrome tap **Stay signed out** and **No
thanks**, and return once Chrome shows the page's view. That accepts Chrome's
terms of service and leaves its usage reports as Chrome sets them; it adds no
account and clears nothing. The step fails when one of the two does not go
within 10 s, or has no such button, as where a policy forces sign-in. In a new
window the page has to show for 1 s, since the dialog can come up after it, and
can come back days after it was declined. Once a page showed, no later link of
the session looks for them until a step stops Chrome or clears its data;
reinstalling Chrome in the session does not count as either. When something
else stays in front, such as the lock screen or an app the page hands over to,
the step waits 10 s, once until such a step, and passes. The uiautomator2
driver, the default, does this. `mason test`, a local daemon, and a hub with a
phone it does not share leave them alone: the phone may be somebody's own.

## Files

Everything lives under `~/.maestro-d/run/<name>/` (`$MAESTRO_D_HOME`
overrides the root):

| file | |
| --- | --- |
| `daemon.sock` | unix socket the CLI and library use |
| `daemon.json` | pid, version, socket path, TCP address, start time — removed on clean exit |
| `daemon.lock` | locked by the running daemon from before it binds the socket; a second start of the same name fails `DAEMON_UNAVAILABLE` instead of taking the socket (a hub writes `daemon.json` only once its mesh has started) |
| `devices.json` | devices this daemon booted (ownership survives a crash so `--orphans` can clean up) |
| `startup.log` | the spawned process's stdout/stderr until it was ready (shown when spawning fails) |
| `daemon.log` | the daemon's log |
| `reports/<device>/<timestamp>/` | report directory of each attach: `report.json`, `junit-report.xml`, `flows/`, `assets/` (failure screenshots, hierarchies), `outputs/`; and `client.log` with `MAESTRO_D_ANDROID_TRACE=1` |

Drivers, caches and downloaded browsers live in the same `~/.maestro-d`,
under `bin/`, `drivers/`, `cache/` and `browsers/`. The binary resolves that
home the way maestro-runner resolves its own: `$MAESTRO_RUNNER_HOME` (still
upstream's variable name), else the parent of its `bin/` directory — so
installing to `~/.maestro-d/bin/maestro-d` is all it takes. maestro-d
deliberately keeps its own home rather than sharing `~/.maestro-runner`, so
installing it cannot disturb an existing maestro-runner.

### What maestro-d keeps on disk

maestro-d keeps only what a later run reuses. Each daemon sweeps its home
half a minute after it starts and then hourly (`maestro-d gc` runs the same sweep on demand); the iOS
runners prune their build caches when they start.

| path | kept | removed |
| --- | --- | --- |
| `blobs/sha256/`, `blobs/partial/` | uploaded app packages, reused by later installs | when unused for 24 hours |
| `run/<name>/reports/<device>/<ts>/` | the session's report, after detach too | 3 days after its last write, unless a live daemon still lists it; at detach with `discardReports` |
| `run/<name>/reports/…/blobs/`, `bundles/` | while a session in that directory is attached | at detach of the last session using the directory |
| `run/<name>/` | while its daemon runs | 7 days after its last write, once the daemon is gone |
| `$TMPDIR/rod/user-data/<id>/` | while the web session runs | when the session closes; an orphan a day idle (a week where `ps` is unavailable) |
| `<per-user temp root>/X/{org.chromium.Chromium,com.google.Chrome}.code_sign_clone/code_sign_clone.<id>/` (macOS) | a copy of its app bundle that Chromium or Chrome makes as it starts, so an update cannot invalidate its signature while it runs. Mason's browsers make none; these come from other browsers, a person's own Chrome included, and from earlier versions of Mason | an orphan 24 hours after it was created. A running browser keeps every copy made since 10 minutes before it started, whoever started it; where `ps` is unavailable a copy goes after a week. A daemon removes at most 4,000 copies, for at most 2 minutes, per sweep and the next sweep continues; `maestro-d gc` removes them all in one run, which can take tens of minutes on a backlog of thousands. Their size is reported as 0, because a copy shares its blocks with the browser |
| `$TMPDIR/maestro-d-web-recording-<id>/` | a browser recording's frames while it runs ([streaming.md](streaming.md#recording-the-browser)) | at `stopRecording`, or when the web session closes |
| `cache/wda-builds/<config>/` | the WebDriverAgent build | unused for 30 days; a real-device build only once this host has compiled a build for its team since |
| `cache/wda-builds/<config>/results/` | the running test's result bundle | when the runner stops |
| `cache/devicelab-ios-runner-builds/`, `cache/embedded-runner-src/` | the runner build and source in use | unused for 30 days |
| `bin/`, `drivers/`, `browsers/`, `profiles/`, `hub/`, `leases.json` | always | never |
| `computer.json` (in `$MAESTRO_D_HOME`) | the computer device's Screen Sharing and macOS credentials, mode 0600 ([macos.md](../macos.md)) | never |
| `cache/text-helper/<hash>/MaestroDText` | the computer device's text-recognition helper, built on first use | when its source changes |
| `cache/windows-helper/<hash>/MaestroDWindows` | the browser driver's window-list helper for [stalls](rest.md#browser-stalls), built when a headed browser starts | when its source changes |

On Windows, where neither a daemon's lock nor its pid can be tested, the
sweep leaves report and run directories alone and deletes only blobs and
Chrome profiles.

The Android drivers trace nothing by default. With
`MAESTRO_D_ANDROID_TRACE=1` they write `client.log` into the session's
report directory, truncated at 50 MB, with typed and pasted text replaced
by `<redacted N chars>`.

## Browsers and macOS timer coalescing

macOS coalesces the timers of every process started from a launchd agent that
names no `ProcessType`, which is how many agents and scripts run: a 16 ms
sleep there takes about 80 ms, or 140 once the Mac is idle or locked. Chrome
paces its frames with such timers, so video in a page plays at a few frames a
second, and so does whatever records or streams that page.

A daemon times a few such sleeps before it starts a browser. Two of 45 ms or
more mean coalesced timers, which it then remembers; seven shorter ones mean
normal timers, and it checks again, for about 0.14 s, before the next browser.
When the timers are coalesced, it starts each local browser (a `--platform
web` attach, a hub's browser device) in a transient launchd job of its own
with `ProcessType` `Interactive`, which is free of it. Every other daemon
starts Chrome directly: one started from a terminal whose timers are normal, a
Mason node, and every daemon on Linux or Windows.

```sh
launchctl list | grep app.mason.browser-job   # one line per browser in a job
```

The daemon's log names each job. A job ends with its browser: at the detach,
when the daemon stops, and when the daemon crashes.

**When the job cannot run.** Nobody is logged in to the Mac's desktop (a
daemon started over SSH, a CI host), the daemon runs as root, or launchd or
the browser fails in the job. The browser is then launched directly, at the
low frame rate. One failure, such as a slow start on a busy Mac, does not
change where the next browser runs, however many browsers were starting at
that moment; after two launches in a row whose job failed, the daemon
launches every later one directly. The log names each failed job, and says
once per daemon when no job could be tried:

```
[browser] macOS is coalescing this daemon's timers, so video in its browsers plays at a few frames a second; the browser could not run in a launchd job: <reason>. Launching it directly
```

When the daemon stops using jobs it says so once, in the same words, with
`Launching it and every later one directly` at the end.

**Privacy prompts name the browser.** With a direct launch, macOS holds the
terminal or agent that started the daemon responsible for what Chrome does
under a privacy grant. In a job Chrome is responsible for itself, so macOS
asks in its name ("Google Chrome for Testing", "Chromium", "Google Chrome")
and lists it under that name in System Settings, Privacy & Security. A grant
the terminal or agent holds does not carry over. This covers:

- Local Network: a page's requests to hosts on the LAN;
- Camera and Microphone (`getUserMedia`);
- Screen Recording (`getDisplayMedia`);
- files in Desktop, Documents and Downloads (`uploadFile`, a `file:` page).

The first use asks, and the page's request waits until somebody answers on
that Mac's screen. The microphone asks twice the first time, once for the
browser's executable by its path and once for its bundle id
(`com.google.chrome.for.testing`); Downloads asks once. An answer lasts across
browser restarts, until that Chrome binary changes: Chrome for Testing and
Chromium are not signed by a developer macOS knows, so a new version asks
again. A browser device uses none of these grants.

**To keep Chrome out of a job**, for instance on a Mac where it must use the
grants of what started the daemon, start the daemon with
`MAESTRO_D_BROWSER_JOB=off`. Its browsers then keep the low frame rate.

Chrome itself can draw a page only once a second for about 4 s, starting
about 2 s after it loads, whatever its timers. Another automation client's
launches did this on one Mac; the daemon's own, measured beside them, did not.
A frame rate measured in the first seconds of a page is best taken again.

## Errors and exit codes

One table serves all three surfaces. The CLI exits with the code, the REST
API answers with the status and the JSON error body, the JavaScript library
throws a `MaestroError` carrying all of it.

| `error.code` | exit | HTTP | when |
| --- | --- | --- | --- |
| — | 0 | 200 | the step(s) succeeded |
| `COMMAND_FAILED` | 1 | 422 | the step ran and failed: element not found, assertion false, timeout, script threw |
| `USAGE` | 2 | 400 | unknown command, bad flag or field, unparsable YAML, no device given |
| `DEVICE_NOT_ATTACHED` | 2 | 404 | the device is known but has no driver open (attach first) |
| `DAEMON_UNAVAILABLE` | 3 | 503 | could not connect to or spawn the daemon; API version mismatch; daemon shutting down |
| `DEVICE_ERROR` | 4 | 502 | the driver failed: device disconnected, WDA/UIAutomator2 died, panic contained |
| `DEVICE_NOT_FOUND` | 4 | 404 | no such device id |
| `INTERNAL` | 4 | 500 | a daemon bug |
| `CAPTURE_UNAVAILABLE` | 4 | 503 | the device has no screen capture, or it failed or sent no frames; `details.reason` says why ([streaming](streaming.md#errors)) |
| `UNSUPPORTED` | 2 | 501 | this host or device cannot do it: `setTrafficShape`/`resetTrafficShape` on a device with no traffic shaper configured on its host ([network](network.md)), or airplane mode on iOS |
| `BUSY` | 5 | 409 | `--no-wait` and the device is running another step |
| `DEVICE_IN_USE` | 5 | 409 | another daemon holds the device |
| `DEVICE_EXTERNAL` | 5 | 409 | `device stop` on a device the daemon did not boot (use `--force`) |
| `INTERRUPTED` | 130 | 499 | Ctrl-C / `AbortSignal`; the in-flight step is cancelled on the device. Also a retry of a request that ran but whose answer was [not kept](rest.md#request-ids-and-retries) |
| `FORBIDDEN` | 2 | 403 | a remote caller (a TCP client from beyond loopback, or any TCP client of a hub) asked for the host: `runShell`, a host path, `cwd`, a web attach |
| `PEER_UNAVAILABLE` | 3 | 503 | hub mesh: the hub that owns the device is unreachable; clients retry it |
| `HUB_NAME_TAKEN`, `HUB_VERSION` | 5 | 409 | hub mesh: a joining hub's name is taken, or it speaks another API version |
| `LEASE_REQUIRED`, `LEASE_EXPIRED` | 5 | 409 | hub: a mutating request without the device's lease, or with an expired one |
| `LEASE_NOT_STARTED` | 5 | 409 | hub: the request's lease is a reservation whose window has not started (`details.startsAt`) |
| `CAPABILITY_UNAVAILABLE` | 2 | 501 | hub: the lease requires port forwarding and the device or its node cannot do it, a forward is asked for on a lease taken without it, or a forward toward the device names a target the device or its node cannot reach |
| `FORWARD_LIMIT` | 5 | 409 | hub: the lease already holds 6 port forwards, of both directions together |
| `NO_FORWARD_PORT` | 3 | 503 | hub: no port of the node's forward range is free |
| `HOLDER_ENDED` | 5 | 410 | Mason's engine: a lease asked for under a holder session that has ended |

Every failure is the same JSON, on stderr for the CLI and as the body for
REST:

```json
{
  "ok": false,
  "exitCode": 1,
  "error": {
    "code": "COMMAND_FAILED",
    "message": "Element not found: text=\"Login\" (timeout 15000ms)",
    "step": "tapOn: text=\"Login\"",
    "details": {
      "reportDir": "…/reports/FAKEPIXEL0002/20260910-101500",
      "screenshot": "assets/flow-000/cmd-003-after.png",
      "hierarchy": "assets/flow-000/cmd-003-hierarchy.xml"
    }
  }
}
```

A failed step marked `optional: true` is *not* a failure: the result has
`ok: true` and the `error` object attached for inspection.

## Install

```sh
git clone https://github.com/EdgeApp/maestro-d
cd maestro-d
make install-home   # → ~/.maestro-d/bin/maestro-d (and copies drivers/); make build only compiles
export PATH="$HOME/.maestro-d/bin:$PATH"
maestro-d doctor
```

Or from npm, which brings the binary along: `npm install maestro-d`
(see [js.md](js.md)).

## A first session

```sh
maestro-d devices                                   # what this machine can see
maestro-d attach --device FAKEPIXEL0002 --app-id co.edgesecure.app
maestro-d launchApp                                 # uses the attach --app-id
maestro-d tapOn "Get started"
maestro-d get screenshot -o now.png
maestro-d assertVisible "Create account" || echo "not there (exit $?)"
maestro-d stop
```

The same session from JavaScript:

```js
import { MaestroD } from 'maestro-d'
const m = await MaestroD.attach({ device: 'FAKEPIXEL0002', appId: 'co.edgesecure.app' })
await m.launchApp()
await m.tapOn('Get started')
await fs.promises.writeFile('now.png', await m.screenshot())
```
