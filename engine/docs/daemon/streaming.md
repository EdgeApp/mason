# Screen streaming and recording

maestro-d streams an attached device's screen as fragmented MP4 while the
device stays fully controllable: steps, screenshots and flows run beside a
stream. One per-device capture session fans out to every viewer and
recorder. The host never decodes or re-encodes a device's video: the
device's own H.264 samples (and its audio) are re-wrapped by a pure-Go
muxer. The browser, which sends JPEG frames, is the one exception: FFmpeg
encodes [its stream](#the-browsers-stream).

- [The stream API](#the-stream-api): REST, CLI, JavaScript
- [The viewer](#the-viewer): a page that plays a stream in Chrome
- [Recording](#recording): `startRecording` / `stopRecording`, `--record`, and [the browser's](#recording-the-browser)
- [Errors](#errors): `CAPTURE_UNAVAILABLE` and its reasons
- [Platforms](#platforms), and [the browser's stream](#the-browsers-stream)
- [Android](#android): scrcpy-server, audio, limits
- [iPhones and iPads](#iphones-and-ipads): the capture helper, Camera
  approval, USB re-enumeration, one capture-enabled process per Mac

## The stream API

All three surfaces sit on one route, `GET /v1/devices/{id}/stream`:

```sh
# REST: until the client leaves
curl -sN -H "Authorization: Bearer $T" -H 'X-Maestro-Api-Version: 1' \
  "http://127.0.0.1:7788/v1/devices/$ID/stream?fps=30&audio=true" -o screen.mp4

# CLI: stdout (refused when it is a terminal) or a file
maestro-d stream --device $ID --fps 30 --duration 10 -o screen.mp4
maestro-d stream --device $ID | ffplay -
```

```js
const video = await device.stream({ fps: 30, audio: true, signal })
// video.fps (number, or 'device'), video.audio, video.codecs, video.body (ReadableStream)
```

- **`fps`** is the requested frame rate, 3 to 60, default 15. Anything else
  is `USAGE`. It is a ceiling where the device honours it; where the device
  picks its own rate the stream says `X-Maestro-Fps: device`.
- **`audio=true`** asks for the device's audio. `X-Maestro-Audio` says
  whether the stream has an audio track.
- **Shared capture.** A device's capture runs once for all its viewers. The
  first viewer starts it at its `fps`; later viewers join at the running
  rate (`X-Maestro-Fps` reports it) and start where they join: the frames
  since the latest keyframe come first, a millisecond apart, so the
  picture is whole at once, and audio starts with the next live packet. An
  on-demand capture keeps running for 10 s after its last viewer leaves, so
  a quick reconnect does not restart it.
- **The body** is an init segment (`ftyp`, `moov`), then one `moof`+`mdat`
  fragment per frame and per audio packet, each flushed as it is made.
  A fragment's duration is an estimate, the gap before it (clamped to
  1 ms–1 s): the gap after it is not known yet. A Media Source Extensions
  consumer retimes it as [the viewer](#the-viewer) does.
  Video is `avc3`: parameter sets travel in-band, so a rotation changes
  the size mid-stream without a new init segment. `X-Maestro-Codecs` lists
  the tracks for `MediaSource.isTypeSupported`, e.g.
  `avc3.640028,mp4a.40.2`.
- **No step lock.** A stream never takes the device's step lock, so steps
  and screenshots run while it plays. It holds the daemon's idle timer.
- **The end.** The body ends when the client leaves, the device is
  detached, the daemon stops, a hub lease ends, the client reads too slowly
  to keep up (its queue of 512 packets fills) or stops reading (a write
  that cannot drain within 10 s ends it, "client too slow"), or the
  capture fails. The daemon log names the reason. `maestro-d stream` exits 0 on Ctrl-C,
  `--duration` or a daemon-ended stream, and its file always ends on a
  whole fragment, so it plays. The Go client (`Client.Stream`) does the
  same. After a hub restart, the CLI can reattach the held lease with its saved
  settings and retry the initial handshake once. A running stream ends on
  disconnect.
- **Hubs.** A stream passes through the hub mesh like any device route,
  with the device's lease, on a bulk link of its own that does not count
  against the four transfers per peer ([hub.md](hub.md#routing)). It
  never runs on a peer's control link: a stream to a peer the hub cannot
  dial (behind NAT, or its bulk dial failed) fails `PEER_UNAVAILABLE`
  with `details.reason: "peer-not-dialable"`; stream from that peer's hub
  directly.

## The viewer

`GET /v1/viewer` is a static page that plays a device's stream. Open it in
Google Chrome, Safari or Edge (a browser with H.264 in Media Source
Extensions; Playwright's open-source Chromium has none):

```
http://127.0.0.1:7788/v1/viewer#device=<id>&token=<token>&fps=15
https://hub-a.example:7433/v1/viewer#device=<id>@hub-b&token=<token>&lease=<lease id>&audio=true
```

- **Parameters** come from the URL fragment, which the browser never sends
  to a server, so the token stays out of every log: `device`, `token`,
  `lease` (a hub lease, sent as `X-Maestro-Lease`), `fps` and `audio=true`.
- **No token for the page.** `GET /v1/viewer` is the one route a TCP
  listener (a daemon's or a hub's) serves without the bearer token, at
  exactly that path. The page carries no device data; the stream it then
  fetches needs the token as every route does.
- **Playback.** The page checks the stream's codecs with
  `MediaSource.isTypeSupported` and appends it to a `SourceBuffer`, where
  each fragment plays at its own time, so playback keeps real time. It
  holds each track's newest fragment until the next one arrives and writes
  the real gap between them as its duration (one frame of delay). The
  daemon can only estimate a duration from the gap before a sample, and a
  sample that starts more than twice the previous one's duration later is
  a discontinuity to Media Source Extensions, after which the browser
  drops frames until the next keyframe, seconds away on Android. With real
  durations an Android screen that is not changing (no frames for seconds)
  plays as one long frame, with no hole and no freeze. Playback runs about
  half a second behind the newest frame (Chrome resumes after running dry
  only with that much buffered): more than a second behind, it plays at
  1.5× until it is within 0.6 s; more than 3 s behind (after a reconnect,
  or a still screen's single long frame), it seeks.
  When the stream's audio cannot play in a browser (iOS sends LPCM, `ipcm`
  or `fpcm`, on the QuickTime route and AAC-ELD, `mp4a.40.39`, on the
  CoreDevice route) it asks again without audio.
- **Audio.** The video starts muted, with `autoplay` and `playsinline`,
  which Chrome allows without a click. When the stream has audio the
  browser can play, an **Unmute** button turns it on.
- **The status line** reads
  `playing · <W>×<H> · <fps> fps · <frames> frames · <t> s · <muted|audio on|no audio>`,
  or `error: <reason>` (the `CAPTURE_UNAVAILABLE` reason, or the error
  code) when the stream is refused, and `error: playback failed: …` when
  the browser cannot play it (a decode error, or an append its buffer
  refuses).
- **Reconnects.** After a stream ends, is refused or fails to play the
  page tries again every 3 s. It cancels the old request first, so a
  reconnect never leaves a connection open.

## Recording

On a device with screen capture the executor records the
`startRecording` and `stopRecording` steps itself, from the device's
capture session, and the file lands with the report:

| where | file | the step's `data` |
| --- | --- | --- |
| a daemon session (CLI one-shot, REST, JS) | `<report dir>/recordings/<name>.mp4` | `recordings/<name>.mp4` |
| `maestro-d test` | `<report>/assets/<flow>/recordings/<name>.mp4` | `assets/<flow>/recordings/<name>.mp4` |

- `<name>` is a file name: a directory in it is dropped, `.mp4` is added
  when missing, and an empty name (`maestro-d startRecording` with no
  value) is `recording`.
- A recording never replaces an earlier one. When its name is already
  taken in the session (a second `startRecording` with no name, or
  `/sdcard/a/x.mp4` after `/sdcard/b/x.mp4`) or a file of that name is
  already there, it gets a numeric suffix: `recording-2.mp4`, `x-2.mp4`,
  and so on. The step's `data` names the file it wrote.
- One recording runs at a time: a second `startRecording` fails the step
  with "a recording is already running (<name>)".
- `stopRecording` finalizes the file; its `path` is ignored. A recording
  left running is finalized when the flow ends, the session ends or the
  device is detached.
- A recording that ended before its stop (it fell behind the stream, or
  the capture failed) is still saved, up to where it ended:
  `stopRecording` succeeds with a warning in its message ("Saved
  recording <path> (warning: capture: the recording ended early: …)"),
  and `--record` links the file in the report and logs the warning.
- In a daemon session `GET /v1/devices/{id}/artifacts/recordings/<name>.mp4`
  serves the file, to remote and hub callers too.
- `--record` / `--video` record through the same capture session into the
  flow's `recording.mp4`.
- **Android changed.** `startRecording` used to run `screenrecord` on the
  device and leave the file there (`/sdcard/recording.mp4`, or the step's
  `path`), and `--record` stopped at screenrecord's three-minute cap.
  Both now record on the host, as above, for as long as the flow runs,
  with the device's audio where it has any. A flow that pulled
  `/sdcard/recording.mp4` afterwards should read the step's `data`
  instead.
- The files are fragmented MP4 finalized with the recording's duration
  (`mehd`) and a keyframe index (`mfra`), so the HTML report's `<video>`
  knows its length and can seek. Unlike a live stream, each sample is
  written with its real duration (the recorder holds it until its
  track's next sample), so a still screen is one long frame.

Drivers without screen capture keep their own handling of these steps,
except the browser, below.

### Recording the browser

The browser (`cdp`, `--platform web`) records its own frames rather than
its capture session (which is [its live stream](#the-browsers-stream)):
`startRecording` and `stopRecording` take the same `path`, follow the
same name rules and write the same `recordings/<name>.mp4`, served by the
same artifacts route.

- `startRecording` starts the page's DevTools screencast
  (`Page.startScreencast`) at the viewport's size, JPEG at quality 80,
  and writes each frame with the time the browser drew it to
  `$TMPDIR/maestro-d-web-recording-<id>/`. Chrome sends a frame only
  when the page changes, so a still page is one long frame.
- A recording keeps at most 30 frames a second, however fast the page is
  drawn, and always the page's last picture. A minute of full-rate video at
  1280×800 is up to 1,800 frames, about 130 MB in `$TMPDIR` until the stop.
  On a Mac, a page that plays at a few frames a second is
  [timer coalescing](README.md#browsers-and-macos-timer-coalescing).
- `stopRecording` stops the screencast and has FFmpeg encode the frames
  into an H.264 MP4 (FFmpeg's default MP4 encoder; MPEG-4 Part 2 in a
  build without libx264; libx264 runs with the `veryfast` preset) of the
  viewport's size, rounded down to even,
  each frame shown until the next was drawn and the last until the stop.
  A page resized during the recording is fitted into the size it started
  at, between black bars; a recording started after the resize has the
  new size.
  Its `data` adds the video's length and frame count:
  `{"path": "recordings/<name>.mp4", "durationMs": 5004, "frames": 150}`.
  The message reads `Saved recording <path> (5.0 s, 150 frames)`.
- FFmpeg is the one on the daemon's `PATH`, else `/opt/homebrew/bin/ffmpeg`,
  `/usr/local/bin/ffmpeg` or `/usr/bin/ffmpeg` (a daemon launchd starts has
  a short `PATH`). With none, `startRecording` fails before recording:
  "startRecording: recording the browser needs FFmpeg, which was not found
  on PATH or in …".
- The screencast is of the current tab: `openTab`, `switchTab` and
  `closeTab` move it to the tab they leave current, during a recording
  and a live stream alike.
- The page runs one screencast, which the recording shares with a live
  stream: either may start first, and stopping one leaves the other
  running.
- A recording left running is encoded when the flow or session ends.
  `mason daemon stop` waits 30 s for that; give a long recording more with
  `--timeout`. The daemon finishes the file even when the command stops
  waiting. A flow that is interrupted, as by Ctrl-C in `mason test`, closes
  the browser before the flow ends, and the recording's frames are discarded.
- `--record` does not record the browser.

## Errors

`CAPTURE_UNAVAILABLE` (exit 4, HTTP 503) means the stream could not start;
`details.reason` says why. `X-Maestro-Error-Code: CAPTURE_UNAVAILABLE`
tells it from `DAEMON_UNAVAILABLE`'s 503.

```json
{
  "ok": false,
  "exitCode": 4,
  "error": {
    "code": "CAPTURE_UNAVAILABLE",
    "message": "screen capture unavailable (unsupported-platform): device cloud-pixel (appium driver) has no screen capture",
    "details": { "reason": "unsupported-platform" }
  }
}
```

| `details.reason` | meaning | what to do |
| --- | --- | --- |
| `unsupported-platform` | the driver has no screen capture (tvOS, Appium), or the browser's host has no FFmpeg | install FFmpeg on the browser's host |
| `simulator` | an iOS simulator | — |
| `not-macos` | iOS capture needs a macOS host | run the daemon on the Mac the device is plugged into |
| `camera-permission` | macOS denied the capture helper Camera access, or nobody approved the prompt within 120 s | [Camera approval](#camera-approval) |
| `no-capture-device` | the device's capture source was not found: it is not connected over USB (Wi-Fi or a CoreDevice network link only), it did not appear within 10 s, or nothing confirmed that the one with its name is its own ([finding the capture source](#the-capture-helper)) | [troubleshooting](#troubleshooting-ios-capture) |
| `ambiguous-device-name` | another iOS device on the Mac has the device's name, or may have it because it is a default one (`iPhone`, `iPad`), and macOS does not say which capture device has which UDID ([finding the capture source](#the-capture-helper)) | rename the device |
| `helper-failed` | the capture helper did not build, start or connect, or the device did not start capturing within 15 s of its capture device being opened | [troubleshooting](#troubleshooting-ios-capture) |
| `android-too-old` | Android below SDK 21 | — |
| `scrcpy-failed` | the Android capture server failed (its last log line is in the message) | see the daemon log's `[scrcpy <serial>]` lines |
| `capture-lost` | the capture stopped while the device was attached (on iOS the helper exited or the device's connection broke; the device re-enumerated, so WebDriverAgent is gone too) | detach and attach again |
| `no-frames` | no frames arrived within 10 s (a screen that is off, a capture that never started) | wake the device, then retry |

Through a hub, a stream to a peer the hub cannot open a bulk link to fails
`PEER_UNAVAILABLE` (exit 3, HTTP 503) with `details.reason:
"peer-not-dialable"` and `details.hub` ([hub.md](hub.md#routing)); stream
from that peer's hub directly, or give that hub an address the other can
reach (`--advertise`).

The `device.capture` event on `GET /v1/events` follows a device's capture:
`message` is `capturing`, `unavailable` or `lost`, `error` the reason. An
on-demand capture stopping because nobody watches is not published.

## Platforms

| driver | capture |
| --- | --- |
| `uiautomator2`, `devicelab` (Android devices and emulators) | [scrcpy-server](#android), on demand: H.264 at up to the requested `fps`, AAC audio on Android 11 and later |
| `mock` | an embedded 640×360 H.264 clip with AAC audio, looped at the requested `fps` (`FPS` is a ceiling); used by the tests and the viewer's checks |
| `wda`, a physical iPhone or iPad on iOS 27 or later on a macOS host, over USB or a network tunnel | The device's CoreDevice display stream ([below](#coredevice-display-stream-ios-27-and-later)): its own H.264 at the panel's size, about 50–60 fps while the screen changes and for about 7 s after, then nothing while it is still (`X-Maestro-Fps: device`; `fps` is advisory), and its audio as stereo AAC-ELD at 48 kHz (`mp4a.40.39`). On demand: it runs while a stream or recording needs it, and 10 s after the last one |
| `wda`, a physical iPhone or iPad below iOS 27 on a macOS host, over USB | Apple's QuickTime screen-capture channel through the capture helper ([below](#iphones-and-ipads)): the device's own H.264 at about 60 fps (`X-Maestro-Fps: device`; `fps` is advisory) and LPCM audio as the device delivers it (48 kHz, 2 channels, 16-bit integer as `ipcm` or 32-bit float as `fpcm`). Always on while the device is attached |
| `wda`, an iOS simulator | `CAPTURE_UNAVAILABLE` `simulator`; `--record` still records through `simctl io recordVideo`, and the recording steps stay unsupported |
| `wda` on tvOS; `devicelab` (iOS simulators), `appium` | `CAPTURE_UNAVAILABLE` `unsupported-platform` |
| `cdp` (web) | the page's screencast encoded by FFmpeg, on demand: H.264 at the requested `fps`, no audio ([below](#the-browsers-stream)); `CAPTURE_UNAVAILABLE` `unsupported-platform` without FFmpeg. The recording steps record the screencast's frames themselves ([Recording the browser](#recording-the-browser)) |
| `computer` (the Mac, [macos.md](../macos.md)) | `CAPTURE_UNAVAILABLE` `unsupported-platform`: Screen Sharing sends VNC clients pixels, never video |
| every other driver | `CAPTURE_UNAVAILABLE` `unsupported-platform` for now |

Measured on an M1 Max MacBook Pro (macOS 26) with an iPhone 13
Pro on iOS 26.6.1 and a Pixel 8 on Android 16, streaming at `fps=15`
while steps ran (the Pixel with the Clock stopwatch running, so its
screen changed all the time):

| | iPhone 13 Pro, QuickTime channel | Pixel 8, scrcpy |
| --- | --- | --- |
| video | H.264 (`avc3` on the wire), 1170×2532, about 60 fps whatever `fps` asks, about 2 keyframes a second | H.264 (`avc3`), 2400×1080 in landscape, at most `fps`, a keyframe about every 4 s while the screen changes and none while it is still |
| audio | LPCM 48 kHz, 2 ch, 16-bit integer (`ipcm`) or 32-bit float (`fpcm`) | AAC-LC 48 kHz, 2 ch, about 0.13 Mb/s |
| bitrate | about 3.2 (static screen) to 3.8 Mb/s (swiping) | video about 0.2 (mostly static screen) to 1.2 Mb/s (swiping) |
| host CPU | the capture helper about 4.6% of one core, maestro-d about 1.0% (attached with no viewer: 4.9% and 0.6%) | maestro-d about 0.7% of one core (attached with no viewer: 0.1%); no helper |
| device CPU | `airplayd` about 8% of one core (none without capture); Instruments' total load about 66% summed over the six cores, against 46% with no capture and WebDriverAgent stopped | the scrcpy server (`app_process`) about 30% of one core, the hardware encoder's service (`samsung.hardware.media.c2@1.2-service`) 11%, `media.swcodec` (AAC) 10%, `audioserver` 2%, `surfaceflinger` 42% against 32% without capture; `top`'s whole-device load 231% of 900% against 160% without capture |

### The browser's stream

The browser (`cdp`: a `--platform web` attach, and a hub's [browser
devices](hub.md#browser-devices), local or across the mesh) streams
through the same route, CLI and JavaScript call as a phone:

- **The source.** The page's DevTools screencast (`Page.startScreencast`,
  JPEG at quality 80, the viewport's size) is piped to FFmpeg, which
  encodes H.264 (`libx264`, `ultrafast`, `zerolatency`, no B-frames, a
  keyframe every two seconds) of the viewport's size, rounded down to
  even. The H.264 is re-wrapped like any device's.
- **The rate.** Chrome sends a frame only when the page changes, so the
  newest frame is fed to FFmpeg at the requested `fps`: `X-Maestro-Fps`
  is that rate, and a still page streams at it too. The first picture
  follows the stream's start by a fraction of a second.
- **No audio.** `audio=true` gets a stream without an audio track
  (`X-Maestro-Audio: false`).
- **One screencast.** The page runs one screencast, shared by the stream
  and a [recording](#recording-the-browser); every viewer shares one
  FFmpeg through the capture session, which the driver keeps until the
  browser is detached. A stream that joins the screencast while a
  recording runs (or a recording that joins a stream's) starts from its
  last frame, so a still page does not leave it without frames.
- **The tab.** The stream shows the current tab: `openTab`, `switchTab`
  and `closeTab` move its screencast, and the recording's with it, to
  the tab they leave current.
- **Resizing and rotation.** A stream's FFmpeg keeps the size the stream
  started at. Unlike a phone's, a running stream does not change size
  in-band: after `setOrientation` or `setViewport`, or after another DevTools client
  resized the page ([which size the page
  has](rest.md#the-browsers-viewport)), it shows the resized page fitted
  into the old frame, between black bars. FFmpeg starts again at the new
  size once every viewer has left and the capture session's 10 s linger
  has run out; a viewer that joins after that sees the page full-frame,
  and one that joins before it gets the old size.
- **FFmpeg.** It is found as the recording finds it (`PATH`, then
  `/opt/homebrew/bin/ffmpeg`, `/usr/local/bin/ffmpeg`, `/usr/bin/ffmpeg`)
  on the host the browser runs on. Without it the stream answers
  `CAPTURE_UNAVAILABLE` `unsupported-platform`: "the browser's stream
  needs FFmpeg on the device's host". An FFmpeg that exits mid-stream
  ends it with `capture-lost`; the next stream starts a new one.

```sh
maestro-d stream --device browser-gpu-1@b --fps 15 --duration 8 -o web.mp4
```

## Android

Android devices and emulators capture through
[scrcpy](https://github.com/Genymobile/scrcpy)'s server, pinned at 5.0.1
and shipped as `drivers/android/scrcpy-server-v5.0.1` (Apache-2.0,
`drivers/android/LICENSE-scrcpy`). Nothing is installed on the device
beyond that jar:

- **Start.** The first viewer or recorder starts the capture. maestro-d
  checks the jar's sha256 against the pinned one, pushes it to
  `/data/local/tmp/maestro-d-scrcpy-server.jar` when the device's copy
  differs (checked once per device per daemon, and again after a capture
  on that device fails, so a jar the device lost is pushed again),
  forwards a free local port to the server's socket, and starts the
  server over `adb shell`. Its output goes to the daemon log, each line
  prefixed `[scrcpy <serial>]`.
- **Stop.** The capture stops 10 s after its last viewer leaves (the shell
  and the forward go with it), and when the device is detached. The jar
  stays on the device for the next start.
- **Video.** H.264 from the device's encoder. Keyframes are seconds
  apart (about every 4 s on a Pixel 8 while the screen changes, none while
  it is still); a viewer or recording that joins between them still starts
  at once, because the frames since the last keyframe arrive first, a
  millisecond apart. `fps` is the encoder's `max_fps`, a ceiling: a static
  screen sends almost nothing, so a stream of an idle screen has few
  frames. After the screen stops changing the encoder repeats its last
  frame a few times, every 100 ms or, below 10 fps, once per frame
  interval (`repeat-previous-frame-after`), so the repeats stay under the
  ceiling too. A rotation changes the stream's size in-band.
- **Audio.** AAC, 48 kHz stereo, from Android 11 (SDK 30). On Android 13
  and later the capture always takes the device's audio, from the
  `playback` source with the device's speaker still playing. On Android 11
  and 12 it takes audio only when the viewer that starts the capture (or a
  recording) asks for it; a later viewer asking for audio then gets
  `X-Maestro-Audio: false`. Below Android 11 there is no audio.
- **Recording** (`--record`, `startRecording`) runs on the host through
  the same capture: no three-minute cap, audio where the device has it.

**Limits.**

- **`FLAG_SECURE`.** Windows that set it (banking and DRM screens) capture
  as black on Android 12 and later.
- **Android 11 unlock.** Audio capture on Android 11 needs the screen
  unlocked when the capture starts; otherwise the device disables audio
  and the stream has none (the daemon log says so).
- **Android 11–12 speaker.** Audio capture silences the device's speaker
  while it runs. That is why, on those versions, audio is captured only
  when the first viewer or a recording asks for it.
- **Android 13+ opt-out.** The `playback` source keeps the speaker
  playing, but captures only apps that allow their playback to be
  captured; an app can opt out, and its sound is then missing.
- **Old devices.** Below Android 5.0 (SDK 21) capture answers
  `CAPTURE_UNAVAILABLE` `android-too-old`.
- **Failures.** A server that does not start, or stops, answers
  `scrcpy-failed`; the message carries the server's last log line.

## iPhones and iPads

On a macOS host, each attach picks one of two routes for a physical
iPhone or iPad:

- **iOS 27 or later: the CoreDevice display stream.** The version comes
  from lockdown when the device is on USB, and from `devicectl` when it is
  not (or lockdown gives none). The attach checks that the device's
  display service answers and offers its primary display, and the daemon
  log says `capture <udid>: CoreDevice display stream (iOS 27.0)`. Nothing
  touches USB, the capture helper never starts, and the stream runs only
  while a stream or a recording needs it.
- **Below iOS 27, or with no version: the QuickTime channel**, as below.

A device on iOS 27 or later never takes the QuickTime channel, over USB
or not. When its CoreDevice route is not ready at the attach (no tunnel,
no display service, no answer within 10 s), the device attaches without a
running capture, the attach prints `Screen capture not ready: <reason>;
the next stream tries again`, and the log says `capture <udid>: CoreDevice
route not ready (…); the device attaches without a running capture, and
the next stream tries the display stream again`. Each stream or recording
then dials the display service again: one that still finds no route ends
`capture-lost` with the reason, and the one after it tries again. A
CoreDevice capture lost after the attach is started again the same way.
A QuickTime capture would be kept running between leases, since stopping
it re-enumerates the Mac's USB iOS devices, and a kept capture keeps the
hub's [USB recovery](hub.md#device-preparation-masons-engine) off the
phone.

A CoreDevice capture still streaming when the device is detached is kept
for the next attach while its stream runs, and dropped once the stream
stops, 10 s after its last viewer or recording ends (the log says
`capture <udid>: the kept capture's stream stopped; nothing is kept`).

On the QuickTime route, attaching over USB starts the device's screen
capture before anything else touches the device, and keeps it running
until the device is detached. Frames nobody watches are dropped.
Streams, the viewer, `--record` and the recording steps all read that
one capture.

### CoreDevice display stream (iOS 27 and later)

iOS 27 serves its displays to the Mac as an RTP stream, the one Xcode's
Device Hub shows, over the CoreDevice tunnel macOS keeps to each paired
device (over USB or Wi-Fi). The daemon talks to the device's display
service itself (`com.apple.coredevice.displayservice`), receives the
device's own H.264 on a UDP socket at the Mac's end of the tunnel, and
sends the device the receiver reports it needs.

**Prerequisites.** A Mac with Xcode 27, the device paired and trusted,
in Developer Mode, with its developer disk image mounted (Xcode mounts
it the first time it sees the device; installing WebDriverAgent does
too). No Camera approval, no capture helper, and no USB configuration
switch: the [Camera approval](#camera-approval),
[USB re-enumeration](#usb-re-enumeration-and-the-attach-order) and
[one process per Mac](#one-capture-enabled-process-per-mac) sections
below are the QuickTime route's alone.

**Frames.** The stream is the panel's native size, to the even pixel
(1178×2556 on an iPhone 15, whose panel is 1179×2556). The device codes
whole macroblocks (1184×2576) and leaves the padding black without saying
so; the daemon reads the panel's size from the device
(`com.apple.coredevice.deviceinfo`) and writes the crop into the stream's
SPS. About 50–60 fps while the screen changes and for about 7 s
after, as the device refines the picture, then no frames while it is
still. The device sends a keyframe only when asked, so a new viewer or
recording asks for one when the last is over a second old, and gets it
within about 40 ms; a fresher one is replayed as on the other routes.
After a lost packet the daemon asks again every 0.5 s, and restarts the
stream when two asks go unanswered (at most once every 15 s); the stream's
timeline carries on across the restart.

**Orientation.** The stream always carries the panel's portrait frame,
however the interface is turned. The daemon reads the turn from the
device (`com.apple.coredevice.deviceinfo`) before the stream starts and
every 2 s, and the MP4's track matrix carries it, so the viewer, FFmpeg
and QuickTime Player show the screen upright. A turn mid-stream sends a
new init segment before the next keyframe. Browsers keep a video's size
from its first init segment, so the viewer opens the stream again at the
new one; another Media Source Extensions player needs to do the same. A
recording keeps the orientation it started in.

**Audio.** A stream or recording that asks for audio gets the device's
own: stereo AAC-ELD at 48 kHz in 10 ms frames (`mp4a.40.39`), from a
second media session the daemon starts beside the display stream. Its
first frame is placed on the video's timeline as it arrives. In silence
the device sends a frame only about every half second, and the track
keeps those gaps. FFmpeg and QuickTime
Player play it; Chrome's Media Source Extensions do not, so the viewer
plays the video alone (see [Audio in browsers](#audio-in-browsers)). When
the device refuses the audio session, the stream is video only
(`X-Maestro-Audio: false`) and the daemon log says why.

**Cost.** Measured on the same M1 Max MacBook Pro with an iPhone 15 on
iOS 27.2.1, streaming at `fps=15` for 60 s while Settings scrolled
(24 swipes): the daemon averaged 0.8% of one core (0.3% attached with no
stream), with no helper process. On the device, `avconferenced`, which
encodes the stream, took about 37% of one core, and Instruments' total
load was 148% summed over the six cores, against 105% for the same
swipes with no stream. The video ran at about 0.46 Mb/s, the audio (a
1 kHz tone) at about 0.30 Mb/s.

**Xcode's Device Hub.** The device serves its display stream to one
client at a time. Opening the device's screen in Xcode's Device Hub takes
it: the daemon's stream ends with `capture-lost` "another client (Xcode
Device Hub) took the device's screen stream". Close the Device Hub's
screen view, then open the stream again.

**One service-directory handshake per device.** The daemon reads the
device's service list once per tunnel and opens every later connection
through the ports it read. A second handshake while a connection to the
device is open makes macOS's CoreDeviceService lose the device until it
restarts: every `devicectl` call then takes 20 s or more and fails with
"Failed to allocate RSD device", and Xcode loses the device too. So
capture each iOS 27 device from one Mason process. If it happens,
`pkill -x CoreDeviceService` (it starts again on demand) brings it back.

### The capture helper

The capture runs in `MaestroDCapture.app` (bundle id
`app.edge.maestro-d.capture`; macOS names it **MaestroDCapture**), a small
Swift app whose source ships in `drivers/ios/MaestroDCapture/`. maestro-d builds
it on first use with `xcrun swiftc` (Xcode's command-line tools), signs
it, and keeps it in `<home>/cache/capture-helper/<key>/` (the newest two
builds are kept; the key covers the source, `Info.plist`, the compiler
version and the signing identity). It is launched with `open -n -g -j`,
so it runs in the background with no Dock icon, and talks to maestro-d
over a unix socket in `$TMPDIR/maestro-d-cap-<uid>/` (mode 0700).

Each maestro-d process (a daemon, or one `maestro-d test` run) runs at
most one helper, shared by all of its iOS devices. It starts with the
process's first iPhone attach and exits with the process; detaching a
device stops only that device's capture.

**Finding the device's capture source.** macOS gives an iPhone's capture
device a UUID of its own as its unique ID, which no CoreMediaIO device
property, IOKit USB entry or lockdown value of the device repeats, and
which no UUID derivation of the UDID gives. The helper reports the Mac's
external capture devices whose model is `iOS Device`, their IDs and names,
and the engine decides which one is the phone's. The first of these that
applies wins:

| the daemon logs | matched when |
| --- | --- |
| `capturing (match: serial)` | a capture device's unique ID, without dashes, is the UDID (macOS does not give one today) |
| `capturing (match: learned)` | the capture device remembered for the phone is listed |
| `capturing (match: name)` | the phone is the only USB iOS device the open has seen, exactly one capture device is listed, and it has the phone's name |
| `capturing (match: learned)` | [learning](#learning-a-phones-capture-device) proved the pair just now |
| `capturing (match: name)` | learning cannot run on this host, the phone's name is not a default one, `devicectl` names every USB iOS device the open has seen and no other has that name, and exactly one capture device has it |

- The name is the current one, from `xcrun devicectl list devices`
  (lockdown's when `devicectl` does not answer within 3 s), so a phone
  renamed in Settings → General → About → Name is found under its new name.
  Where learning cannot run and the phone is not alone, only `devicectl`'s
  answer counts, and it is waited for until the search ends.
- A default name (`iPhone`, `iPad`, `iPhone (2)`) matches only a phone that
  is alone: any other phone may have it too.
- The names are compared, and learning starts, once the list has settled:
  unchanged for 2 s, with usbmux listing this phone and every USB device it
  listed when the open began, and a capture device for each. The search ends
  10 s after the helper is ready, settled or not. A phone whose capture
  device is remembered gets the whole 10 s to show it, and is then learned
  again.
- A result that is not clear fails the capture, and the engine never
  guesses: a phone whose own capture device is missing is not given another
  phone's. Where learning cannot run, two phones with one name both answer
  `ambiguous-device-name`; give each its own.
- The failure names the phone, what was searched, whether usbmux lists it,
  and every other USB iOS device and capture device seen, those that left
  marked `(gone)`.

#### Learning a phone's capture device

The capture device's ID lasts: it is the same after a re-enumeration, and
from one day to the next. So the engine finds a phone's once per Mac, by
re-enumerating that phone alone on USB (`mason-usb-reenumerate`, no root)
and seeing which capture device leaves and returns with it. This happens at
the phone's first capture on a Mac where it is not the only iOS device, in
step 1 of the [attach](#usb-re-enumeration-and-the-attach-order), before
anything is connected to the phone, and takes 4 to 5 s:

1. The capture list must be quiet for 2 s and not be empty, and usbmux must
   list the phone.
   When that does not hold within 10 s, the capture fails and the phone is
   not re-enumerated. Neither is one that usbmux does not list.
2. The phone is re-enumerated (10 s at most), and followed until usbmux
   lists it anew, the capture device that left with it is listed again, the
   list has been quiet for 2 s and usbmux has answered once more after that
   (15 s at most).
3. The pair is accepted when exactly one capture device left and the same
   one returned, the phone's usbmux DeviceID changed, every other phone's
   stayed, the capture device is not remembered for another phone, and its
   name, where `devicectl` gave the phone's, does not say it is another's.
   The log then has `capture <udid>: learned its capture device <id>: …`
   with the DeviceIDs.

Anything else fails `no-capture-device` with "re-enumerating it on USB
proved nothing: …" or "re-enumerating it on USB failed: …", opens nothing,
and the next attach tries again.

The pairs are kept in `<home>/cache/capture-devices.json` (mode 0600), per
Mac and daemon home:

```json
{"version":1,"devices":{"00008120-000A11CE0000B0B1":{"capture":"11111111-2222-4333-8444-555555555555","learnedAt":"2026-01-01T00:00:00Z"}}}
```

Deleting the file only makes each phone learned again. When a run shows that
a remembered pair is another phone's, both entries go.

**The USB gate.** Starting or stopping one phone's capture can move the
others on USB, which would make a learning run unclear. So a run has USB to
itself, from its first step until its phone captures, or has failed and its
session is stopped. Every other phone's capture start (once
its capture device is known) and stop wait for the run in progress, and at
most one queued before them. Capture starts also wait for each other: of two
capture devices opened at the same moment, one never sends a frame. Each
takes about 1 s. A phone that sends no frame within 5 s of its open (its
display is off, say) stops holding the others up, runs included, while its own
start goes on to its 15 s. A start whose capture device left the list while it
queued, since another phone's start or stop dropped it off USB, waits up to 5 s
in its turn for that same device to return, and fails `no-capture-device`
without it. A run starts 2 s after the last start or stop at the earliest.
Stops do not wait for each other or for a start. A detach does not wait: it
returns, and the stop goes out later. A new attach of that phone waits for its
stop, and so does an attach whose own start failed, for up to 5 min, before it
connects to the phone. The helper has 5 s to confirm a stop. An attach waits in
the queue for up to 5 min, which counts against none of its other limits, and leaves it at once when it is cancelled; the log has `capture
<udid>: waited 4.2s for its turn on USB`.

The hub's [USB recovery](hub.md) of a phone has USB to itself as a run has,
until that phone is back. It waits for its turn for 1 min at most and then
goes ahead (`the USB recovery of <udid> has no turn on USB and goes on
without`), so that a broken phone can always be recovered. When only another
process is in the way (`… goes on without the USB lock`, below), the captures of
its own process still wait for it.

Several engine processes of one user on a Mac (the installed service and an
agent's daemon) take turns too: a run, a capture start and a USB recovery also
hold a lock on `/tmp/maestro-d-cap-<uid>/usb.lock`, a path that neither
`$TMPDIR` nor the daemon home changes. A process that gave it up leaves it to
the others for 0.15 s, also with more captures of its own queued. The file's
time says when a process last gave it up, from which a run counts its 2 s too.
The wait for the lock is part of the same 5 min, and macOS frees it when its
process dies. A lock file that cannot be used is logged
(`the USB lock cannot be used`) and the capture goes on without it. Not
covered are processes of other users, versions from before the lock, a
capture that another process stops, by a detach or its exit, during a run,
the start of a capture helper, with a process's first capture, and a USB
recovery that went ahead without its turn: such a run can prove nothing and
fail, and the next attach tries again.

**Where it works.** Only the darwin-arm64 service release carries
`mason-usb-reenumerate`. With the npm package, or on an Intel Mac, no phone
is learned: a phone is matched by its current name when that is unique, and
an ambiguous name is refused, never guessed. The same applies when the
program could not reach the phone (its exits 2 and 4 to 6).

**Signing.** The helper is signed with `MAESTRO_D_CAPTURE_SIGN_IDENTITY`
when set, else the first `Apple Development:` identity
`security find-identity -p codesigning -v` lists, else ad-hoc. macOS
remembers the Camera approval per signing identity: with an Apple
Development identity a rebuilt helper (a new maestro-d version, a new
Xcode) keeps the approval; an ad-hoc signed helper asks again after every
rebuild.

### Camera approval

This and the next two sections apply to the QuickTime route only.

macOS treats screen capture of a USB iPhone as a camera, so the helper
needs Camera access. The first time a Mac's helper starts, macOS shows
**"MaestroDCapture" would like to access the Camera.**, with **Don't
Allow** and **Allow**. Someone at the Mac has to click **Allow**, once per
Mac (and per signing identity, see above), unless the engine asks ahead
and accepts it itself ([Asking ahead](#asking-ahead)):

- While the prompt is open, the attach waits up to 120 s and the daemon
  logs "approve camera access for MaestroDCapture on this Mac". After
  that the device attaches without capture (`camera-permission`); the
  helper keeps waiting, and the next attach captures once access is
  allowed.
- The approval cannot be granted ahead of time by an MDM profile: Camera
  is one of the privacy services a PPPC profile can only deny, never
  allow.
- Denied: allow it in System Settings → Privacy & Security → Camera →
  MaestroDCapture. To be asked again, reset the decision with
  `tccutil reset Camera app.edge.maestro-d.capture` and attach again.
- A Mac reached only over SSH, with nobody at its screen, cannot answer
  the prompt; approve it once from the screen (or Screen Sharing), or let
  the engine accept it over Screen Sharing ([Asking ahead](#asking-ahead)).

### Asking ahead

The helper has a permission mode, `MaestroDCapture --socket <path>
--protocol 2 --permission status|request`: after its hello it sends one
status, `{"state": "permission", "camera": "authorized" | "not-determined"
| "denied" | "restricted"}`, and exits. In `request` mode, while macOS has
not decided, it first sends `{"state": "waiting-permission"}` and asks, so
the prompt shows. It never turns the capture channel on and never opens a
device, so asking re-enumerates no iPhone and drops no WebDriverAgent
connection: the first real capture turns the channel on, as before. It is
the same app, built and signed the same way, so its answer is the
capture's. Its launches share the capture's
[relaunch rule](#usb-re-enumeration-and-the-attach-order): a check within
10 s of a capture launch (or a capture within 10 s of a check) that does
not connect is launched once more after the window.

The engine reads and asks through
[`/v1/host/capture-permission`](rest.md#host-capture-permission):

- `GET` answers the engine's cached state at once and never waits for
  the helper. Nothing checks on its own (no timer, no check at start): the
  first read, and any read once an answer other than `authorized` is a
  minute old, starts one check in the background, and a later read sees
  it (`unknown` until the first answer; the first check can build the
  helper, so it may take a few minutes). An `authorized` answer is not
  checked again: a check launches the helper, and a capture launched
  within launchd's 10 s relaunch window of it could wait 10 s more to
  start. A check that gets no answer keeps the last state and is tried
  again 10 s later. Mason reads it only while a node lists a physical
  iPhone, so a Mac without one never builds or launches the helper for
  it.
- `POST` (admin socket only) asks: unless the cached state is
  `not-determined` it first checks afresh, so a permission reset with
  `tccutil` is seen; then, when macOS has not decided,
  it launches the helper in `request` mode for up to 10 min and answers
  `waiting`. Another `POST` while it waits starts no second request. The
  helper's answer becomes the state; a request that ends without one goes
  back to `not-determined`.
- When the computer device's [Screen Sharing credentials](../macos.md)
  are set and Screen Sharing is on (`screenSharing: "ready"`), the `POST`
  also accepts the prompt: it logs in to this Mac's Screen Sharing with
  the computer device's account, looks for the prompt once a second for
  up to 30 s, and clicks its **Allow** (never **Don't Allow**). The
  helper's answer, not the click, decides `accept.result`: `accepted`
  only when the helper then reports `authorized`, else `failed` with the
  reason ("prompt not found", a login failure), and someone at the Mac
  clicks Allow instead. `accepting` is `true` while that accept runs. When
  Screen Sharing turns `ready` only after the request began, the request
  has no accept until another `POST`, which starts one.
- A permission turned off later (System Settings → Privacy & Security →
  Camera) reads `denied` once a capture is refused for
  `camera-permission`. macOS never asks again for a denied
  permission, so nothing is asked; turn it back on there.

### USB re-enumeration and the attach order

Turning the capture channel on makes every USB iOS device on the Mac
switch to its capture USB configuration, which re-enumerates it and drops
every usbmux connection to it (WebDriverAgent's, Xcode's, other tools').
Turning it off again (the helper exiting) does the same. So the attach
order is:

1. Start the capture: launch the helper if the process has none, open
   the device, and wait until it captures. Each phase has its own limit:
   120 s for the helper to be built and launched and the Camera prompt to
   be answered, 10 s to find the device's capture source, 5 min in the
   queue for the USB gate, 5 s more for a capture source that left USB
   meanwhile to return, up to 35 s to
   [learn](#learning-a-phones-capture-device) a phone that was not found
   (once per phone and Mac), and 15 s from opening it to its first frame.
   An attach that is cancelled meanwhile (its
   lease ended, its client left) closes the capture and answers
   `INTERRUPTED`; no app is installed and WebDriverAgent does not start.
2. When the device re-enumerated (the helper found its capture device, or
   the engine re-enumerated it to learn that, whether or not the capture then
   started), wait until usbmuxd lists it again, and at least 1.5 s.
3. Install the app, build and start WebDriverAgent, as before.

Detaching stops WebDriverAgent first. The daemon then keeps the device's
capture running, with no streams or recording on it, and the next attach
of the device in the same daemon reuses it: that attach skips steps 1 and
2 and logs "capture <udid>: reusing the capture kept since the last
detach". Stopping one iPhone's capture stream can drop the *other* USB
iPhones on the Mac off usbmux (on one hub Mac, stopping one iPhone's stream was
followed 40 ms later by another iPhone's detach and its WebDriverAgent's
"Failed connecting to service, error code:2"), so neither a release nor a
re-attach stops or starts one. A stop that does happen waits while another
phone is learned ([the USB gate](#learning-a-phones-capture-device)). A kept
capture ends when it is lost (the
device was unplugged; the daemon logs "the kept capture ended") or when the
daemon exits. `maestro-d test` still stops its captures at the end of the
run.

A capture that fails never fails the attach: the device attaches, the
`device.capture` event says `unavailable` with the reason, and streams
answer `CAPTURE_UNAVAILABLE`. When the capture is lost later (the helper
was killed, the cable was pulled) the device has re-enumerated, so
WebDriverAgent's connection is gone too: `device.capture` says `lost`,
steps that fail with a network error add "the iPhone re-enumerated when
screen capture stopped; detach and attach again", and there is no
automatic recovery. Detach and attach again.

Whatever dropped it, a WebDriverAgent that stops answering is not taken
for a crashing app: four steps that fail with a network error within 6 s
end the driver with "Aborting: WebDriverAgent connection lost: WebDriverAgent
on <udid> stopped answering …", on that step and every later one, where
app deaths ("application is not running") still end it with "the app under
test appears to be crashing on launch". A runner that sees "WebDriverAgent
connection lost" can detach, attach and retry.

Capture is skipped, and `Capture`/streams answer why, for a simulator
(`simulator`), a TV (`unsupported-platform`), a device usbmuxd lists only
over Wi-Fi or one reachable only through CoreDevice
(`no-capture-device`, "not connected over USB"), and a host that is not
macOS (`not-macos`). `maestro-d test` captures only when the run records
(`--record`/`--video`, or a `startRecording` step anywhere in its flows,
or a sub-flow file it cannot see ahead); the one-shot `screenshot` and
`hierarchy` commands never capture.

### One capture-enabled process per Mac

The capture channel is a switch for the whole Mac. When the first helper
on the Mac starts, and when the last one exits, every USB iOS device on
the Mac re-enumerates, and every other process using one (another daemon,
a `maestro-d test` run, the upstream one-shots, Xcode) loses its
connection. The helper's start logs "screen capture switches every USB
iOS device on this Mac into capture mode; other processes using those
devices lose their connections now".

So run **one capture-enabled maestro-d process per Mac**: the hub's
daemon, or one daemon, and attach every iOS device there. Within one
daemon the switch happens once, during its first iOS attach, before any
of its WebDriverAgent connections exist; later attaches find it on.
Restarting that daemon within 10 s is fine: the next helper launch waits
out launchd's relaunch throttle and retries once.

### Audio in browsers

iOS sends LPCM as the device delivers it: usually 16-bit integer, which
MP4 carries as `ipcm`, and on some attaches 32-bit float, carried as
`fpcm` (ISO/IEC 23003-5; FFmpeg reads it as `pcm_f32le`). The float
attaches deliver each channel's samples one after the other
(non-interleaved); MP4 wants them interleaved, so the host reorders them,
copying every sample bit for bit. It never converts a sample, so the
format can differ from one attach to the next; the daemon log's
`capture <udid>: audio lpcm …` line names the one an attach got. FFmpeg plays both, and VLC and QuickTime Player play `ipcm`;
browsers play neither. On iOS 27 and later the audio is AAC-ELD
(`mp4a.40.39`), which FFmpeg and QuickTime Player play and Chrome's Media
Source Extensions refuse. The viewer therefore asks an iPhone's
stream without audio, and the HTML report's `<video>` plays an iPhone
recording's video and ignores its audio track.

### Troubleshooting iOS capture

The daemon log (`<home>/run/<daemon>/daemon.log`)
has a `capture <udid>:` line for each step, and the helper's own
statuses.

| reason | look for | fix |
| --- | --- | --- |
| `camera-permission` | "approve camera access" | approve the prompt at the Mac's screen; if it was denied, System Settings → Privacy & Security → Camera, or `tccutil reset Camera app.edge.maestro-d.capture` |
| `helper-failed` "build the capture helper" | `swiftc:` or `codesign:` errors | install Xcode's command-line tools; unlock the login keychain that holds the signing identity, or set `MAESTRO_D_CAPTURE_SIGN_IDENTITY=-` |
| `helper-failed` "did not connect" | "capture helper relaunched within 10 s" | another helper is being torn down; attach again after a few seconds |
| `helper-failed` "did not start capturing within 15s" | `capture <udid>: device found` without `capturing` | unlock the device and wake its screen; the capture sends nothing while the display is off |
| `no-capture-device` "not connected over USB" | — | below iOS 27, connect the device with a cable: the QuickTime route needs USB |
| `capture-lost` "no CoreDevice tunnel to …" (the attach printed `Screen capture not ready`) | `xcrun devicectl list devices` does not show it `connected` | unlock the device and keep it near the Mac, then open the stream again |
| `no-capture-device` "CoreDevice: … does not offer com.apple.coredevice.displayservice" | — | mount the developer disk image: open Xcode's Devices window with the device connected, or attach once with WebDriverAgent installing |
| `no-capture-device` "CoreDevice: no answer from the device's display service within 10s" | `devicectl` calls slow | `pkill -x CoreDeviceService`, then attach again ([one handshake per device](#coredevice-display-stream-ios-27-and-later)) |
| `capture-lost` "another client (Xcode Device Hub) took the device's screen stream" | — | close the Device Hub's screen view for the device, then open the stream again |
| `capture-lost` "the device sent nothing for 20s" | — | the tunnel dropped: unlock the device, check `xcrun devicectl list devices`; the next stream starts again |
| `helper-failed` "the device refused the display stream: … (9022)" | — | the device's camera or microphone is in use by another app or client; close it |
| `no-capture-device` "re-enumerating it on USB proved nothing" or "… failed" | the same message | attach again; if it repeats, unplug and replug the phone, and leave the Mac's other phones alone meanwhile |
| `no-capture-device` "the capture devices kept changing" | "capture devices seen:" in the message | a phone keeps leaving USB: check the cables and hubs of the ones marked `(gone)` |
| `no-capture-device` "it was matched with …, which then left" | `(gone)` in the message | the phone left USB while other captures started, and did not return within 5 s: check its cable, then attach again |
| `helper-failed` "waited 5m0s for other captures" | `waited … for its turn on USB` | other phones' captures were starting; attach again |
| `no-capture-device` "usbmux lists it: no" | — | reconnect the cable; unlock the device and trust the Mac |
| `no-capture-device` "none has that name" or "none is listed" | "capture devices seen:" in the message | the device's own capture source did not appear within 10 s: unlock the device, trust the Mac, reconnect the cable |
| `no-capture-device` "devicectl does not name USB device …" or "did not confirm the name" | `xcrun devicectl list devices` | pair the named device with this Mac (trust it in Xcode's Devices window) or unplug it, or get `devicectl` answering, then attach again |
| `ambiguous-device-name` | the other devices named in the message, and why the phone cannot be learned | run the darwin-arm64 service release, which learns it, or give the device a unique name, not `iPhone` or `iPad` (Settings → General → About → Name) |
| `capture-lost` | "capture helper pid … exited" | detach and attach again; another process starting or stopping capture on the Mac also causes it ([one per Mac](#one-capture-enabled-process-per-mac)) |
| `no-frames` (stream) | — | wake the device's screen |
