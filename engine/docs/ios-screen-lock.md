# iOS screen lock and unlock

The native WDA driver supports explicit `LOCK` and `UNLOCK` values for
`pressKey` (case-insensitive). These are idempotent screen-state commands,
not a power-button toggle. Each command verifies the resulting lock state;
a request that leaves the screen in the wrong state fails.

```yaml
- pressKey: LOCK
# Run the background/reconnection observation here.
- pressKey: UNLOCK
```

With an already attached device:

```sh
maestro-d pressKey LOCK --daemon ios-test
maestro-d pressKey UNLOCK --daemon ios-test
```

The REST API accepts the same key values on an already attached device:

```sh
curl --unix-socket "$HOME/.maestro-d/run/ios-test/daemon.sock" \
  -H 'Content-Type: application/json' \
  -d '{"key":"LOCK"}' \
  http://localhost/v1/devices/DEVICE_ID/commands/pressKey
curl --unix-socket "$HOME/.maestro-d/run/ios-test/daemon.sock" \
  -H 'Content-Type: application/json' \
  -d '{"key":"UNLOCK"}' \
  http://localhost/v1/devices/DEVICE_ID/commands/pressKey
```

Replace `DEVICE_ID` with the attached device ID (URL-encoded if needed).
A command that cannot reach and verify the requested state fails with HTTP 422
(`COMMAND_FAILED`). The TypeScript client rejects with the same error code.

The TypeScript interface exposes these through `pressKey`:

```ts
await device.pressKey({ key: 'LOCK' })
try {
  // Observe the app while the device is locked.
} finally {
  await device.pressKey({ key: 'UNLOCK' })
}
```

`UNLOCK` first reads the app in front (`/wda/activeAppInfo`). An app other
than SpringBoard in front means the phone is not locked, so it is left as it
is. So does SpringBoard in front of an unlocked app: a system alert (a
permission prompt), Notification Center or Control Center over it, which
WebDriverAgent's active apps (`/wda/apps/list`) show as an app active beside
SpringBoard, unless `/wda/locked` says locked. A locked phone has suspended
the app it had in front, so SpringBoard is active alone. With SpringBoard
alone in front (its lock screen, StandBy or the home screen), or when the
front app cannot be read, `UNLOCK` wakes the screen with WDA's
`/wda/unlock` and then activates an app through XCTest (`POST
/wda/apps/launch`): the session's app (the one it launched or its attach
named, else the last app a read showed, such as one `openLink` opened), which
comes back to the front, or Settings (`com.apple.Preferences`) followed by a
home press when there is none. WDA's `/wda/unlock` alone only presses home,
which on a Face ID iPhone wakes the lock screen, or StandBy when the phone
charges on its side, without passing it; an XCTest app activation does pass
the lock screen of a phone with no passcode. It does not enter or bypass a
passcode, dismiss biometric requirements, or change device security settings.
A secured device may require its owner to authenticate.

WDA's `/wda/locked` cannot be trusted on a WDA started after the phone locked:
WDA learns the lock state only from SpringBoard's lock-state change
notification, never at its start, so a fresh WDA on a locked phone (or one in
StandBy) reports it unlocked. `UNLOCK` still checks `/wda/locked` after the
wake, which catches a passcode that kept the phone locked on a WDA that saw
the lock happen. These values are
supported by the native iOS WDA driver, not tvOS, web, or the Appium driver.
Android's existing power-key behavior is unchanged.

Keep the daemon session attached across both commands. Do not relaunch the app
between lock and unlock when testing its background recovery. Restore the
unlocked state during test cleanup, including when an assertion fails.

## When Mason unlocks a phone by itself

A restarted SpringBoard (after the Mac's CoreDevice service remounts the
developer disk image, for one) comes up on the lock screen, even with no
passcode, and Auto-Lock "Never" applies only once the phone is unlocked. A
locked phone then fails every command: `openLink` with "device is locked",
taps and element checks on the lock screen or StandBy, and the screen stream,
which sends nothing while the display is off. So Mason wakes a passcode-less
iPhone, the way `UNLOCK` does with no app (Settings, then home), at these
points, with no per-command retry:

- **Session start.** Each time the WDA driver starts a session
  (`EnsureSession`), on a physical iPhone, never a simulator or a TV, when
  SpringBoard is the app in front (`/wda/activeAppInfo`) with no app active
  under it (`/wda/apps/list`): its lock screen, StandBy or the home screen,
  since `/wda/locked` cannot be trusted there. The wake brings the session's
  app back to the front, or leaves the phone on its home screen when the
  session names none. Any other app in front, or under SpringBoard's alert,
  Notification Center or Control Center (as for `UNLOCK` above), means the
  phone is unlocked, so it is left alone: a flow's app and the alert over it
  stay in front, and an attach leaves the screen as it found it. A front app that
  cannot be read is woken. A wake that fails (a passcode) is a warning in
  the log; the session still starts. The hub's own maintenance session
  (below) starts its session without this wake and wakes the phone once,
  after its attach, so the attach time it logs is the bare attach.
- **Lease end.** At the end of every released or expired lease on an iPhone
  the hub prepares (a physical iPhone, with a WebDriverAgent team in
  `config.json`'s `engine.wda`). The wake is a maintenance session queued for
  the hub's iOS lane, one iPhone at a time; the phone is held, and a lease
  request waits for it, only while its own wake runs. A lease request while
  the wake still waits for the lane cancels it: the new holder's first
  session wakes the phone. A lease that ends because its device was removed
  wakes nothing.
- **Idle tick.** Every 60 s the hub queues a wake for each idle prepared
  iPhone not woken in the last 5 minutes, so a phone that locks while idle
  is awake again within about 5 minutes. A wake, and the session of every
  preparation and address read of the iPhone (which wakes it too), starts
  the 5 minutes again. A phone leased meanwhile, or already being prepared
  or read, is skipped. A tick's wakes run one after another and spend at
  most about 20 s of the minute in the lane; the iPhones not reached go
  first on the next tick. A wake has at most 30 s. An iPhone whose wake
  fails or takes over 20 s passes over its next due wake, then the next 2,
  4 and 8 after each further one, then 10, until a wake works, so a phone
  whose WebDriverAgent hangs does not hold the lane every 5 minutes. A
  lease request on an idle iPhone waits at most for the one wake that holds
  it.

There is no wake at lease grant. A grant would wait for a whole
WebDriverAgent attach: measured on an iPhone 15 on iOS 27.2.1 over USB, ten
maintenance-session attaches took a median of 7.8 s (8.5 s with the wake),
over the 3 s a grant may add, so Mason wakes idle phones on the tick instead.
