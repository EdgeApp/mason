# JavaScript library

The `maestro-d` npm package is a thin client for the [REST API](rest.md):
one method per YAML command, `MaestroError` for every failure, and the same
daemon the CLI uses, so a script and a shell can share a session.

```js
import { MaestroD } from 'maestro-d'

const m = await MaestroD.attach({ device: 'FAKEPIXEL0002', appId: 'co.edgesecure.app' })
await m.launchApp({ clearState: true })
await m.tapOn({ text: 'Get started' })
try {
  await m.assertVisible({ text: 'Create account', timeout: 5_000 })
} catch (e) {
  if (e.code !== 'COMMAND_FAILED') throw e
  console.log('not there', e.result?.artifacts.screenshotAfter)
}
await m.detach()
```

The package's own [README](../../npm/maestro-d/README.md) is the
reference: installation, the `MaestroD` / `MaestroDevice` API, result
and error shapes, `CallOptions` (`signal`, `wait`, `cwd`), events and
recipes. This page covers how it fits with the rest of the fork.

`MaestroD.connect({hub: 'host[:port]' | true, token, ca})` (or
`$MAESTRO_D_HUB`, `$MAESTRO_D_TOKEN`, `$MAESTRO_D_CA`) talks to a daemon
on another machine over TCP or TLS, the counterpart of the CLI's
`--target-hub`: nothing is spawned, no working directory is sent, and the
daemon applies its [remote-caller](rest.md#remote-callers) rules. Over TCP
step-running calls carry request ids and are retried with the same id
after a dropped connection; see
[request ids](rest.md#request-ids-and-retries).

`assertScreenshot`'s `regions` (`ScreenshotRegions`, boxes in the screenshot's own
pixels) limits the comparison, here to everything below the status bar
([screenshot comparison](rest.md#screenshot-comparison)):

```js
const outcome = await device.assertScreenshot({
  path: 'home.png',
  thresholdPercentage: 99.9,
  captureOut: 'home-now.png', // the data is the outcome, with appliedRegions
  regions: { exclude: [{ x: 0, y: 0, width: 1170, height: 140 }] },
})
```

`assertWithAI`'s `reference` is an image the Claude stages compare the
screen with ([comparing with a reference](rest.md#ai-checks)); Jev is
skipped, so `escalations[0]` is `{model: 'jev-1.14.0', reason:
'unsupported', costUsd: 0}`:

```js
const { data } = await device.assertWithAI({
  assertion: 'the same Settings rows in the same order and with the same toggle states',
  reference: 'settings.png', // uploaded to a hub like any input file
  budgetUsd: 0.25,
})
```

On a hub, files travel with the calls, as they do for the CLI: a command's
input files (`addMedia`, a `runScript` ending in `.js`, an
`assertScreenshot` reference, an `assertWithAI` reference, …), `attach({appFile})`
and the files of `extra.initScripts` are packed by the bundled binary (`maestro-d pack`, so both clients pack
identically; `$MAESTRO_D_BIN` names it when no platform package is
installed), uploaded when the hub lacks them, and sent as `blob:` refs. A
hub attaches no Appium driver for a script: `driver: 'appium'`,
`appiumUrl` and `extra.capsFile` are refused `FORBIDDEN`. A
bare value counts: `device.addMedia('photo.png')`. Output files
(`takeScreenshot({path})`, a missing `assertScreenshot` baseline, a
mismatch's `_diff.png`) are fetched back to the path you gave, resolved
against `cwd` (default `process.cwd()`), so a script that writes a
screenshot and reads it back runs unchanged. `device.installApp(file)`,
`device.uninstallApp(appId)`, `device.artifacts()` and
`device.artifact(path)` are `POST/DELETE …/apps` and `GET …/artifacts`.
`device.shell(query, args)` runs a read-only query on the allowlist in the
device's shell under its lease on a hub ([`POST …/shell`](rest.md#post-v1devicesidshell)):
`await device.shell('packageInfo', {package: 'com.android.chrome'})` resolves
a `DeviceShellResult`, `{query, package, versionName, versionCode, firstInstallTime, lastUpdateTime}`.
Those artifacts are fetchable while the device is attached. The report
directory stays after `detach()` for local readers and is swept 3 days after
its last write; `attach({…, discardReports: true})` deletes it at detach
instead.

`device.screenshot({image, quality, region})` resolves a `Buffer`: PNG, or
JPEG on the [computer device](../macos.md), unless `image` asks for
`'jpeg'` or `'png'`; `quality` is JPEG's 1–100 (default 80) and `region:
{x, y, width, height}` captures just that rectangle in screen pixels
([`GET …/screenshot`](rest.md#get-v1devicesidscreenshot)). With no options a
phone's PNG is byte for byte what it was before.

`device.stream({fps, audio, signal})` resolves a `VideoStream`
(`{fps: number | 'device', audio, codecs, body: ReadableStream<Uint8Array>}`):
the device's live screen as fragmented MP4 from
[`GET …/stream`](rest.md#get-v1devicesidstreamfps15audiofalse), on a
socket of its own (as `events()` is) and with the handle's lease on a hub.
Aborting `signal` ends `body` cleanly, after the last whole fragment (the
body only ever holds whole MP4 boxes, a `moof` with its `mdat`, as
`maestro-d stream -o` writes them). Cancelling `body` (`body.cancel()`,
a `break` out of a `for await` over it, or a `pipeline` that fails)
closes the connection. Each fragment's duration is an estimate, the gap
before it (a live stream cannot know the gap after it yet): a consumer
that feeds Media Source Extensions should retime the fragments as the
viewer does (`makeRetimer` in `pkg/daemon/viewer.html`, described under
[the viewer](streaming.md#the-viewer)), or a still Android screen gives a
discontinuity and the browser drops frames until the next keyframe. A
device without screen capture
rejects with `CAPTURE_UNAVAILABLE` and `details.reason`. It is never
retried. See [streaming.md](streaming.md).

Whole flows and step lists run on the hub as
[flow bundles](rest.md#flow-bundles). `device.flow({file})` packs the file
with its dependency closure (`maestro-d pack --flow`), uploads what the hub
lacks and posts `/flows {bundle, env}`. `run(steps)`, `runYaml(yaml)` and
`flow({yaml})` write the steps or YAML to a temporary root file, pack it
with `--base <cwd>` so its relative references resolve here as they would
locally, and post `/steps {bundle, continueOnError}` or `/flows {bundle}`.
A flow field of a command — `runFlow`'s file or `else`, `retry`'s file —
goes as a `bundle:` ref. Afterwards every file the result lists in
`outputs` is fetched to the same place relative to the bundle's directory:
the flow file's (common) directory, or `cwd` for inline steps. `include`
adds files a flow opens dynamically; a path that cannot be packed rejects
with `USAGE` naming the step, before anything is sent. `packFlow()`,
`uploadBundle()` and `fetchBundleOutputs()` are exported for REST callers.

To edit this machine's device pool, connect through its hub socket:

```js
const hub = await MaestroD.connect({ hubSocket: true })
try {
  const { path, devices, configError } = await hub.hubDevices()
  console.log(path, configError ?? devices)
  const device = await hub.setHubDevice('avd:ci-pixel', { description: 'CI phone' })
  await hub.removeHubDevice(device.id)
} finally {
  await hub.close()
}
```

`hubDevices()` lists configured devices in file order and includes offline
entries with `listed: false`. `setHubDevice(id)` adds a device, keeping any
existing description. Pass `{description: ''}` to clear it.
`removeHubDevice(id, {endLeases: true})` ends that device's lease and
reservations before removal. Over a TCP connection these methods reject
with a `MaestroError` whose code is `FORBIDDEN` and HTTP status is 403.

On a hub (`info.hub`, from `maestro-d-hub start`) devices are
[leased](rest.md#leases-hubs), and leasing is always explicit: the library
never takes a lease on its own. `md.lease({device | select, ttlSec, description, attach})`
normalizes the id through `GET /v1/devices/{id}` (keeping an unlisted one,
which the hub then refuses with `DEVICE_NOT_FOUND`), takes the lease and
returns the device's handle, attached unless `attach: false`; the handle
sends `X-Maestro-Lease` on every request. The
lease is a fixed window (`ttlSec`, default 8 hours or the device's
`maxSec` when that is shorter; over the maximum rejects with `USAGE`):
nothing renews it on its own, and `device.renew({ttlSec})` restarts it
explicitly. `md.lease()` records the lease in `<home>/leases.json`, the
file `maestro-d lease` writes. `md.attach(…)` and `MaestroD.attach(…)` on a
hub use a lease the client holds — one taken in this process, or one in
`leases.json` for that hub and device — and never take one: with none,
they reject with `LEASE_REQUIRED`, whose message names `md.lease()` and
`maestro-d lease --device <id>`. So `e2e/iosLandscape.e2e.ts` runs against a
hub unchanged once `maestro-d lease --device <id>` has run in the same home.
`device.release()` ends a lease, and `md.close()` ends the leases this
process took (a shell's lease from `leases.json` stays); against a daemon
that is not a hub, `release()` does nothing.

`md.shutdown()` asks the hub to stop and keeps this client’s lease records.
Use its local Unix socket for shutdown. A TCP refusal leaves the connection
and its leased devices usable. After restart, a leased device can re-attach
with its original options and retry a command once. Keep any local app
file available at the path used for attach. Emulator handles resolve their
grant by ID before addressing the device, including after a serial change.

**Reservations.** `md.reserve({device | select, startAt, ttlSec, holder, description})`
reserves a device for a window that starts later
([`POST /v1/reservations`](rest.md#post-v1reservations)) and resolves with
the lease, in `state: 'scheduled'`; `startAt` is a `Date` or an RFC 3339
string, and this machine's clock goes with it as `clientTime` (the hub
refuses one more than 60 s off its own). Nothing is attached and nothing
waits for the start: keep `lease.id`, and from the start take the device
with `md.claim(lease.id, {attach})`, in this process or any other, on any
machine. `claim()` returns the device's handle, attached unless
`attach: false`, recorded in `leases.json` and released by `release()` or
`close()` as a `lease()` handle is; before the start it rejects
`LEASE_NOT_STARTED` with `details.startsAt` and holds nothing. A request
under a reservation before its start rejects `LEASE_NOT_STARTED` too, and
the lease stays on file. A hub that predates reservations rejects `USAGE`
"does not take reservations" (`details.reason: 'reservations-unsupported'`).
`leases.json` may hold several leases for one device (a lease now and
reservations later): `attach()` sends the one that started last, else the
reservation that starts first. Every `Lease` carries `startsAt` and
`state`, each `DeviceInfo` on a hub its `reservations`, and `hubStatus()`
the hub's `reservationLeadSec`.

The library uses the local `maestro-d` binary to update `leases.json`.
It holds the same `leases.json.lock` as the CLI from the read through the
atomic rename, so concurrent scripts and CLI commands retain each other's
lease records.

On a hub each `DeviceInfo` also carries `maxSec`, and `machine` and
`addresses`: the owning machine's host name, and its hub's advertised
address plus its non-loopback IPs, so a script can find the devices
attached to its own machine.

Hubs form a mesh ([hub.md](hub.md)): connect to any hub and every hub's
devices are there, with qualified ids (`id` is `<localId>@<hub>`, and
`DeviceInfo` carries `hub` and `localId`; lease ids are `<uuid>@<hub>`).
`md.lease({device: '<udid>@hub-a'})` through hub-b leases hub-a's device and
every call on the handle runs there; an unqualified id resolves to the one
hub that has it. `md.hubStatus()` returns `GET /v1/hub`: the hub's name and
version, and each peer's address, link state, RTT and device count.

Device management maps one to one onto the REST routes: `catalog()` is
`GET /v1/catalog`, `createDevice()` is `POST /v1/devices` with `create`,
`startDevice()` (whose `platform` may be left out for `avd:<name>` and for
a listed name or UDID) is `POST /v1/devices`, and `deleteDevice()` is
`DELETE /v1/devices/{id}?delete=true`. `e2e/deviceManagement.e2e.ts` runs
the whole lifecycle on a real simulator and emulator.

`md.devices(query)` filters the listing as `GET /v1/devices` does and every
entry carries `location` (`local`, `mesh` or `cloud`) relative to this
computer: `md.devices({location: ['local']})`, `md.devices({platform:
'ios', osVersionMin: '17', available: true})`, `md.devices({location:
'cloud', provider: 'devicefarm'})`. `md.catalog({location: 'cloud',
platform: 'android', osVersionMin: '13', available: true})` lists the
models a cloud provider can launch in `cloud`, and `hub` names the hub
that answers. Every request sends `X-Maestro-Client-Machine` with
`machineName()` (the host name). See [Cloud devices](cloud.md).

`md.createDevice({cloud: {provider: 'devicefarm', platform: 'android', name:
'Google Pixel 8', app: '/path/app.apk', appId: 'org.example', idleReleaseSec:
1800}})` launches a cloud device on this computer's own daemon (direct mode)
and resolves with it; `md.attach({device: dev.id})` drives it like any other
device. `md.stopDevice(id)` resolves with `{deviceMinutes}` for a cloud
device, and `md.deleteDevice(id)`'s device carries `deviceMinutes`.
Through a hub, `md.lease({select: {location: 'cloud', platform: 'ios', name:
'Apple iPhone 15'}, ttlSec: 1800, cloud: {idleReleaseSec: 900}, attach: {}})`
launches a cloud device on the hub that holds the credentials and resolves
with its leased handle; `dev.release()` resolves with `{deviceMinutes}`.
`dev.installApp(file)` on a cloud device installs into the running session,
which keeps its id; `dev.uninstallApp()` rejects with `USAGE` there.

`device.installApp({url, headers, appId})` installs a build the device's
own daemon downloads (a hub routes it to the hub the device is plugged
into, which fetches it), with `headers` such as a bearer key sent to `url`
only, never to a redirect's target; it resolves `{appId, cached, etag}`,
`cached` when the server's `ETag` matches the build installed last
([`POST …/apps`](rest.md#post-v1devicesidapps)). The device's daemon keeps
that build, and `clearState` on a physical iPhone or iPad reinstalls it. `md.attach({…, ai:
{jevKey, anthropicKey}})` (and `lease({attach: {ai}})`) gives the
session the keys its AI checks spend when the daemon has no `ai` block of
its own ([config.md](config.md#ai)); the keys are sent, never kept on the
handle or its `info`. Device records carry `capabilities`, the JSON their
host's config.json gives them, with [the features a physical phone or
tablet has by its kind](config.md#features-mason-adds) added. `createDevice({platform:
'android', name, hub})` makes an AVD on another hub's machine, as it does a
simulator.

The commands that answer data resolve a `StepResult` whose `data` is
typed by the exported result types: `keyboardVisible()` gives
`KeyboardVisibleResult` (`{visible, state?, frame?, bottomInset?}`;
`state`, `frame` and `bottomInset` on Android only), `startSampler(kind)` gives
`SamplerStarted` and `stopSampler(kind)` `SamplerResult` (`{kind, unit,
appId, intervalMs, durationMs, count, min, max, mean, samples}`), `setTextSize(size)` and
`resetTextSize()` give `TextSizeResult` (`{size, previous, scope, appId?}`;
iOS only, see [rest.md](rest.md)), and
`assertWithAI(assertion)` and `assertNoDefectsWithAI()` give
`AICheckResult` (`{verdict, confidence, model, escalations, observed,
costUsd}`): every verdict resolves, so read `data.verdict` rather than
catching. On the browser, `javascriptDialog()` gives
`JavascriptDialogResult` (`{type, message, defaultPrompt, url}`) for the
dialog open on the current tab, and `answerJavascriptDialog({accept,
promptText})` (or `'accept'`, `'dismiss'`) answers it; other devices reject
both with `UNSUPPORTED`. `setStatusBar({mode: 'demo'})` rejects with
`UNSUPPORTED` on a physical iPhone or iPad; `device.supportsStatusBar()` (or the exported
`supportsStatusBar(info)`) tells ahead, so a rig can mask the status bar
there instead.

The browser records its session's network traffic, so a test reads what an
action sent after it. `getNetworkLog()` gives `NetworkLogResult`
(`{entries, nextSeq, dropped, more?}`, [the entries](rest.md#network-log)),
and `clearNetworkLog()` empties the log:

```js
const mark = (await dev.getNetworkLog({ entries: false })).data.nextSeq
await dev.tapOn('Save')
const { entries } = (await dev.getNetworkLog({ since: mark, url: '*/api/*' })).data
```

`waitForResponse` waits for the answer to a request made since the mark, sent
already or still to come, and gives `NetworkResponseResult` (`{request,
response}`). `waitForNetworkIdle()` waits until nothing has been running for
500 ms and gives `NetworkIdleResult`:

```js
const { response } = (await dev.waitForResponse({ since: mark, url: '*/api/items', method: 'POST' })).data
assert.equal(response.status, 201)
await dev.waitForNetworkIdle({ ignore: ['*/poll'] })
```

The attach's `extra: { networkLog: { bodies: true } }` (`NetworkLogOptions`)
also keeps response bodies. The entries hold cookies and tokens as sent.

`holdNetwork` holds a request on the browser, so a test can check what the page
shows while it waits. `waitForHeldRequest` gives the request (`HeldRequest`), and
`releaseNetwork` lets it go on, answers it or fails it, and gives
`NetworkReleaseResult` (`{released}`); other devices reject all three with
`UNSUPPORTED` ([held requests](rest.md#held-requests)):

```js
await dev.holdNetwork({ name: 'save', url: '*/api/items', method: 'POST' })
await dev.tapOn('Save')
const { postData } = (await dev.waitForHeldRequest('save')).data
await dev.assertVisible('Saving…')
await dev.releaseNetwork('save') // the request goes on to its server
await dev.assertVisible('Saved')
```

To test an error, release the request with one of these instead:

```js
await dev.releaseNetwork({ name: 'save', action: 'fail', reason: 'ConnectionRefused' })
await dev.releaseNetwork({ name: 'save', action: 'fulfill', response: { status: 503, body: 'busy' } })
```

A request held for `holdTimeoutMs` (60 s by default) goes on by itself, and
`detach()` fails what is still held.

`setDeviceEmulation` emulates reduced motion, contrast, a time zone, a
locale and more, and resolves, as `resetDeviceEmulation` and
`getDeviceEmulation` do, with the emulation in force
(`DeviceEmulationState`) in `data`. The browser takes every key,
Android and iOS some of them, as the device's own settings; a call that names a key
the device cannot emulate rejects with `UNSUPPORTED`
([the keys](rest.md#device-emulation)):

```js
await dev.setDeviceEmulation({
  timezone: 'America/New_York',
  locale: 'en-GB',
  mediaFeatures: { 'prefers-reduced-motion': 'reduce', 'forced-colors': 'active' },
  touch: { enabled: true },
  safeAreaInsets: { top: 59, bottom: 34 },
})
await dev.resetDeviceEmulation({ keys: ['timezone', 'forced-colors'] })
const { data } = await dev.resetDeviceEmulation() // {mediaFeatures: {}}
```

`setViewport` resizes a browser session's pages, on a leased browser too; other
devices reject it with `UNSUPPORTED` ([the browser's
viewport](rest.md#the-browsers-viewport)):

```js
await dev.setViewport({ width: 1440, height: 900 })
await dev.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, mobile: true })
```

`extra.initScripts` (a list of `InitScriptOptions`) gives a browser scripts to
run in every document before the page's own, from the start URL on
([init scripts](rest.md#init-scripts)). A fake microphone, in `fakeMic.js`:

```js
const audio = new AudioContext()
const tone = audio.createOscillator()
const out = audio.createMediaStreamDestination()
tone.connect(out)
tone.start()
// On a plain http page that is not on localhost Chrome has no
// navigator.mediaDevices: define it there with Object.defineProperty.
navigator.mediaDevices.getUserMedia = async () => out.stream
```

The page's first call then gets the tone:

```js
const dev = await md.attach({
  device: 'web-1',
  platform: 'web',
  appId: 'http://localhost:8080/',
  extra: { initScripts: [{ name: 'mic', file: 'fakeMic.js' }] },
})
await dev.addInitScript({ name: 'marker', script: 'window.__marker = 1' }) // from the next document
await dev.removeInitScript('mic')
```

A relative `file` in the attach starts from its `flowDir`, else from this
process's working directory. On a browser leased from a hub over TCP it always
starts from the working directory: a hub refuses `flowDir` from a remote
caller, and `lease()`, `attach()` and `claim()` reject it with `FORBIDDEN`
before they lease, upload or attach anything.
The client uploads the files itself, and sends an attach that has a `source` or
a local file after the lease, not in the lease request. An
`addInitScript({ file })` is uploaded to a hub too, from `cwd`; on a local
daemon give it an absolute path, since `cwd` is not its base there
([a step's relative `file`](rest.md#init-scripts)).

After a hub restart every handle of the lease attaches again with the scripts of
the last attach this client made that opened the driver. Scripts given as
`source` are kept in this client's memory only, and an attach another process
made under the lease does not change that copy. Scripts `addInitScript` added
are not brought back.

On the browser `switchFrame` selects an iframe, cross-origin, sandboxed or
nested ones included, and the steps after it find, act and run scripts in
that frame until `switchFrame({ top: true })` or a step that opens a page
or changes the tab ([the details](rest.md#frames)):

```js
await dev.switchFrame({ url: 'https://pay.example/card*' })
await dev.assertVisible('Card number')
await dev.tapOn('Pay')
const { data } = await dev.evalBrowserScript({ script: 'return document.title' })
await dev.switchFrame({ top: true })
```

On the browser a press can span several calls. `pointerDown`,
`pointerMove` and `pointerUp` keep the pointer down between them, so the
calls in between read the page mid-drag; `keyDown` and `keyUp` hold a key
the same way ([the commands and their CDP events](rest.md#a-pointer-or-a-key-held-between-commands)):

```js
await dev.pointerDown({ x: 120, y: 340 })            // or '120, 340', '10%, 40%'; pointerType: 'touch' for a touch
await dev.pointerMove({ x: 320, y: 340, steps: 10 }) // ten mouseMoved events with the button held
await dev.assertVisible({ id: 'drop-target-active' }) // the page, mid-drag
const shot = await dev.screenshot()
await dev.pointerUp()                                 // where it is, or pointerUp({ x: 330, y: 350 })
```

A second `pointerDown` while one is held, and `pointerUp` with nothing
held, reject with `COMMAND_FAILED`; Android and iOS reject with
`UNSUPPORTED`. `detach()` releases whatever is still held; a rig that
keeps its attachment across tests can end each one with
`await dev.pointerUp().catch(() => {})`, so a failed assertion mid-drag
does not leave the next test's `pointerDown` refused.

`md.devicefarm` reaches Device Farm without a device: `account()` (trial
minutes and unmetered slots), `apps()` (the project's uploads),
`sessions()` (its remote access sessions, each named with its device id)
and `upload(file)` (an `.apk` or `.ipa` from the daemon's machine, reused
when an identical one went up in the last 30 days; through a hub it rejects
with `FORBIDDEN`). Each takes `{hub}` to name the hub that answers.
`e2e/devicefarm.e2e.ts` runs the whole lifecycle on live Device Farm, in
direct mode and through a hub, including an install into the running
session.

## Only in `@edge.app/mason`

This section describes Mason's own client, `@edge.app/mason`
([moving to it](../../../docs/migrating-to-mason.md)). `maestro-d` has none
of what is here.

### Holder sessions

A holder session is one agent under a shared API key. A connection to a Mason
master, `Mason.connect({url: 'https://<origin>/api/v2/test-devices', token})` or
`MasonMaster.connect({url, token})`, takes leases and test machines under one.
All of a process's connections to one master with one key share a session, and
`mason.holderSession` is its id (`hs_…`), known from the start.

The session begins at the first request that can take something: `lease()`, or
`testMachines.create()`. From then on the process beats the master every 60 s (or
as often as the master asks) and sends the id as `X-Mason-Holder` with every
request. A client that only reads begins no session, so it beats nothing and its
`close()` ends nothing. The beats come from a worker thread, so they go on while
the script's own thread is blocked, by `execFileSync` of a test run or at a
breakpoint. The thread never keeps a finished script running, and dies with the
process. A process that may start no thread (Node's `--permission` without
`--allow-worker`) is refused `UNSUPPORTED` at its first lease or test machine.

- A lease taken under a session (`lease.holderId`) can be used, renewed and
  released only under it. Another holder of the same key is refused
  `FORBIDDEN`.
- The last `close()` ends the session. The master then ends its leases and
  destroys the test machines made under it (`machine.holder`). When the process
  dies instead, `kill -9` included, its beats stop and the master does the same
  within 3 minutes. A script that ends without `close()` counts as dead.
- Once the master has ended a session (after a laptop's sleep, say), the process
  hears of it at its next lease, test machine or beat. That call, and every later
  one of the session's connections, rejects `HOLDER_ENDED`, but for those that only
  free or keep what the process has: `release()`, `renew()`, and a test machine's
  `delete()` and `keep()`. A claimed reservation is no session's, so it goes on:
  it can still be renewed and released, and `close()` releases it. Connect again
  for a new session, with or without closing the old connections first.

`$MASON_HOLDER`, which `mason session start` prints, names the session instead:
the process sends it and neither beats nor ends it, since the command line's
beater does. Once that session has ended, a lease or a new test machine rejects
`HOLDER_ENDED`: run `mason session start` again. A malformed one is `USAGE`. The `holderSession`
option of both `connect`s goes before it:

- `holderSession: '<id>'` joins that session and beats it from the start, and ends
  it only when this process began it. The connection fails when the master refuses
  the id. To give child processes a session before this one has taken anything,
  name it this way.
- `holderSession: false` connects under none. Leases taken then are open to every
  caller of the key, and nothing ends them or the test machines early.

With a key that may lease neither devices nor machines, or a master from before
holder sessions, the process goes on without one. When the first beat fails any
other way (the master is down, or a Mason host cannot reach it), the lease or the
test machine that needed it rejects, and the next one tries again:
`holderSession: false` still leases a host's own devices then.

A Mason host or worker from before holder sessions takes leases and test machines
under none, though the master knows the session: update every node first. Then
`lease.holderId`, or `machine.holder`, is missing from what the process took, and
if the process dies the lease lasts its whole window and the machine its
`ttlMinutes`. `close()` still releases the leases, but such a machine goes on: delete
it with `testMachines.delete()`.

**What outlives the process.** A reservation, and the lease it starts, belongs to
no session: `reserve()` in one process and `claim(lease.id)` in another work as
they are. For anything else a later process takes over, connect with
`holderSession: false`: a lease handed over by its id (`claim()` of one taken
under a session is `FORBIDDEN`), or a test machine that a later step uses, which
then lives to its `ttlMinutes`.

### Lease request ids, renew and release by id

`mason.lease({requestId})` names one attempt to get a lease, so a call whose
answer was lost can be made again to learn its outcome, and `mason.release(leaseId)` ends a lease without a device handle:

```js
import { randomUUID } from 'node:crypto'
import { Mason } from '@edge.app/mason'

const mason = await Mason.connect({ url, token, pin })
const ask = { device: 'R5CT10ABCDE', ttlSec: 600, requestId: randomUUID(), attach: false }
const first = await mason.lease(ask)
const again = await mason.lease(ask) // the same lease: again.lease.id === first.lease.id
await mason.release(first.lease.id) // clears first.lease and again.lease
await mason.close()
```

The engine answers a repeated id with the first call's answer for up to 10
minutes. A grant is repeated even after its lease was released, and a refusal
such as `DEVICE_IN_USE` can be repeated even when the second call names
another device. A repeated grant is the first call's: another `ttlSec` does
not change it, and another `attach` may not take effect. So repeat an id, with
the same options, only to learn the outcome of a call whose answer was lost: a
new lease, another device, other options, or another try after a refusal needs
a new id. (A repeated `HOLDER_ENDED` names in `details.holderId` the session it
was refused under; a newer session that repeats the id goes on.) Without `requestId` each call over TCP sends
a fresh UUID, which the client's own retries of that call keep. A `requestId`
that is empty or only whitespace, or that a header cannot carry, is a
`TypeError`.

A repeated grant is looked up first (`GET /v1/leases/{id}`). When its lease
has ended the call rejects `LEASE_EXPIRED`, and a newer lease on the device
stays as it was. The repeated call takes the lease over, as `claim()` does, so
`release()` or `close()` on either client ends it for both.

Request ids are the API key's, while a lease is its
[holder session](#holder-sessions)'s. A repeated grant that another session took,
as when a script crashed and its replacement repeats the id, rejects `FORBIDDEN`
with `details.lease` and `details.holderId`: the crashed script's lease ends within
3 minutes, and a new id leases afresh. To repeat an id from another process, give
both the same `holderSession`, or `false`.

A failed `lease()` releases the lease it took, except a repeated grant. When
its lookup or the attach of its device fails, the lease stays held, since
another handle or process may be using it, and the error's `details.lease` is
its id: end it with `mason.release(err.details.lease)`, or repeat the id. That
includes a call whose first answer was lost on the way and whose own retry
collected the grant, because the client cannot tell the two apart.

`mason.release(leaseId)` sends `DELETE /v1/leases/{id}` and resolves with
`{deviceMinutes}` for a cloud device, else `{}`, as `device.release()` does.
It also resolves when the lease is already gone (`LEASE_EXPIRED` or
`LEASE_NOT_FOUND`). The client then forgets the lease: in `leases.json`, and
on every device handle it has bound to it. Any other failure rejects with its
`MasonError` and keeps the lease on file, so it can be released again.

`mason.renew(leaseId, {ttlSec, signal})` renews a lease without a device handle
(`POST /v1/leases/{id}/renew`) and resolves with it: the window starts again now
and lasts `ttlSec` seconds, by default the lease's own window. Every handle bound
to the lease, and its entry in `leases.json`, take the new window. An id the hub
does not know, or a lease that has ended, rejects `LEASE_EXPIRED` and is
forgotten as `release()` forgets one.

### MasonMaster

`MasonMaster` calls the master's own API (`/api/v2/…`,
[api.md](../../../docs/api.md)), where `Mason` drives its devices:

```js
import { MasonMaster } from '@edge.app/mason'

const master = MasonMaster.connect({ url: 'https://mason.example.com', token })
const run = await master.runs.request({ project: 'phones', branch: 'develop' })
const [build] = await master.builds.list({ project: 'phones', latest: true })
await master.builds.download(build.id, '/tmp/app.apk')
await master.close()
```

`connect({url, token, pin?, ca?, signal?, retryDelays?, holderSession?})` returns
the client at once and sends nothing: the first call is the first connection.
`testMachines.create` begins the [holder session](#holder-sessions), and any call
begins one that `holderSession` names. `url` is
the master's origin, with no path. A master with a certificate of its own
needs the `pin` that `mason status` prints, which is checked before any byte
is sent, or its `ca` (PEM text, a Buffer or a file's path), but not both. The
only environment variable read is `$MASON_HOLDER`. Bad options throw a `USAGE` `MasonError`.

| Method | Answers |
| --- | --- |
| `runs.request(body, {requestId?, signal?})` | the new `Run` |
| `runs.get(id)`, `runs.list({project?, workflow?, branch?, status?, limit?})` | `Run`, `Run[]` |
| `builds.list({project?, app?, branch?, platform?, variant?, run?, latest?, limit?})` | `Build[]`; `variant: ''` is the default variant |
| `builds.download(id, path, {stallMs?, signal?})` | `{path, bytes}` |
| `projects.list()` | `Project[]` |
| `secrets.list(project)`, `secrets.get(project, id)` | `SecretVariant[]`, `Secret` |
| `testMachines.create(body)`, `.get(id)`, `.list()`, `.delete(id)` | `TestMachine`, or a list of them |
| `testMachines.logs(id, {after?, signal?})` | one page, `TestMachineLogs` |
| `testMachines.snapshot(id, body?)` | `Snapshot` |
| `addresses.list({available?, signal?})` | `AddressPair[]` |
| `snapshots.get(name)` | `Snapshot` |

Every method takes a `signal`, in its last argument. The types are exported
by `@edge.app/mason` and by `@edge.app/mason-types/master`. The types of both
packages need TypeScript 5.0 or later.

- **`testMachines.logs`** answers at most 1000 chunks after chunk number
  `after` (default 0). Pass the last chunk's `seq` as the next `after`.
  `done` is true only on the last page of a script that has ended, so a loop
  that never passes `after` can wait on it forever.
- **`testMachines.list`** includes destroyed machines and grows for the key's
  life. To follow one machine, poll `testMachines.get(id)`.

**Retries.** A read is sent again after a dropped or refused connection and
after a 502 or 504, three times by default. `runs.request` is sent
again only when the connection was refused, with the same request id: the
master does not answer a repeated id with the first run. After a call that
ended with no answer from the master (the 120 s limit, a dropped link, a
gateway's 502 or 504, an abort), the master may still create the run. It does
so only once its git fetch of the repository ends: up to 30 minutes, longer
behind another fetch of that repository, or never when the fetch fails or the
master refuses the run. So an empty `runs.list` just after does not show that
there is no run: keep looking for it there, since requesting again can start a
second one.

`testMachines.create`, `.delete` and `.snapshot` are never sent again. After
one that ended with no answer from the master:

- **`create`**: the master may still make the machine, and lists it only once
  it has read the budget and the providers' catalogs. So a machine missing
  from `testMachines.list` may still appear, and creating again can make a
  second one. Give each request a label or `purpose` of its own, to recognise
  its machine by.
- **`snapshot`**: repeat it with the same `name`, so give each one a name of
  its own. While the first is being taken or available the repeat is refused
  with a 409, and `snapshots.get(name)` answers it. Without a name, a repeat
  can take a second one.
- **`delete`**: repeat it. Deleting a machine again only answers it.

**Errors.** Every failure is a `MasonError` with the master's message as its
`reason` and the status it answered as `httpStatus` (a 401 is code `USAGE`,
`httpStatus` 401). The other fields of the master's answer are its `details`,
as `failed` of a refused `testMachines.create`. A 502, 503 or 504, no answer, or 120 s with nothing sent or
received is `DAEMON_UNAVAILABLE`; an abort is `INTERRUPTED`. After `close()`,
calls in progress and later ones reject `DAEMON_UNAVAILABLE`; it returns a promise
that resolves once the holder session, when this was its last connection, has
ended. A bad argument
is the exception: an id that is empty, `.` or `..`, a `requestId` that is
empty or only whitespace or that a header cannot carry, and a `stallMs` not
above 0 reject with a `TypeError`, and nothing is sent.

**A call the master does not have.** The error's `reason` ends with the
version of each side, whether the call was `MasonMaster`'s or a device's at
a `url` with a path: `Not found (https://mason.example:9300 runs Mason 2.13.2;
@edge.app/mason is 2.18.0)`. The client reads the master's from `GET
/api/v2/node`, once and without the API key; when that fails, and for a hub's
bare `url`, only the client is named. The code, status and `details` are the
refusal's own.

**Downloads.** `builds.download` follows the master's one redirect to its
storage, which gets neither the API key nor the pin: it is trusted by the
system's roots, and by `ca` when one was given. The body goes to a part file
beside `path` and is renamed once whole, so a failure leaves an existing file
as it was. The finished file has mode 0600 whatever it replaces: change its
mode for other users to read it. With nothing received for `stallMs` (default 120,000) it rejects
`DOWNLOAD_STALLED`, or with the master's status once the master has refused;
a body that breaks off is `DAEMON_UNAVAILABLE` and is not resumed; a file that
cannot be written is `INTERNAL` with its errno. The file is not hashed:
compare it with the build's `digest`, a SHA-256. No error holds the signed
URL.

## How the package is built

`npm/maestro-d/` holds the library (TypeScript, no runtime
dependencies, ESM + CommonJS). The command methods come from
`src/generated/commands.ts`, which `make gen` writes from the flow parser's
step structs together with the Go table (`pkg/daemon/commands_gen.go`) and
[commands.md](commands.md) — so a new upstream command shows up in all three
after regenerating, and `make gen-check` (run by CI) fails when they drift.

The binary ships as an optional dependency per platform
(`maestro-d-darwin-arm64`, `-darwin-x64`, `-linux-arm64`, `-linux-x64`),
each package being a maestro-runner-style home: `bin/maestro-d`,
`drivers/`, `LICENSE`. `npm/build-maestro-d-npm.sh` cross-compiles and packs
them all:

```sh
VERSION=0.1.0 ./npm/build-maestro-d-npm.sh                       # every platform
VERSION=0.1.0 ./npm/build-maestro-d-npm.sh --targets darwin/arm64  # just this one
```

Output is `npm/dist-maestro-d/<VERSION>/*.tgz`; the script prints the
`npm install` line to try them locally and the `npm publish` order
(platform packages first). The script is run by hand: no workflow builds
or publishes the packages, and a `maestro-d-v<VERSION>` tag publishes
nothing until Mason's release takes the engine over.

## Using a locally built binary

The library spawns the daemon from, in order, `$MAESTRO_D_BIN`, the
platform package's `bin/maestro-d`, then `maestro-d` on `PATH`.
After `make install-home` in a checkout:

```sh
export MAESTRO_D_BIN=$HOME/.maestro-d/bin/maestro-d
```

or, to keep the npm binary but reuse the drivers and caches of a `make
install-home` install, `export MAESTRO_RUNNER_HOME=$HOME/.maestro-d`.

## Development

```sh
cd npm/maestro-d
npm install
npm test            # tsc build, then test/e2e.test.mjs against the mock driver
```

The tests build the Go binary from the repository root into a temp
directory (`MAESTRO_D_TEST_BIN` to reuse one), run their own daemon
under a private `MAESTRO_D_HOME`, and cover every exported method —
including error codes, `AbortSignal`, events and shutdown — without a
device. Run them alongside `go test ./pkg/daemon/... ./pkg/cli/...` after
touching the protocol.
