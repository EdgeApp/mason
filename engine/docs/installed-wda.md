# Run an installed iOS WebDriverAgent without Xcode

Mason can launch an already installed, signed Mason WebDriverAgent runner using
its existing go-ios dependency. The driver and flow commands are unchanged.
Building, signing and provisioning the runner remain separate, Mac-based steps.
This does not make an unsigned runner usable or extend its signing lifetime.

## Launcher selection

`--wda-launcher auto|xcode|installed` (environment `MAESTRO_WDA_LAUNCHER`):

- `auto` (also the empty/default value): Xcode on macOS; installed WDA for
  physical devices on Linux. Simulator behavior remains Xcode-based.
- `xcode`: explicitly retain the normal macOS build/sign/launch path.
- `installed`: launch the preinstalled runner on macOS or Linux. Useful for an
  older physical phone that the installed Xcode release can no longer launch.
  Simulators are rejected.

Selection happens once, before startup. It does not try a slow Xcode build and
then silently swallow a signing, trust, or build failure. Mac auto deliberately
keeps Xcode; use the explicit override for older phones. Device age alone does
not prove incompatibility with the user's Xcode version.

For daemon attachment, the equivalent field is `wdaLauncher`. The existing
`wdaBundleId`/`--wda-bundle-id` remains the **base bundle identifier**; Mason
appends `.xctrunner` for the installed runner, just as on the Xcode path.
Do not supply the suffix twice. Empty uses Mason's normal default runner ID.

## Prerequisites

- A physical iPhone or iPad with a compatible WDA runner. There is no
  tested-version allowlist: go-ios selects the XCTest protocol for the OS.
  Physical proof currently covers iOS 16 only, not all accepted versions.
- iOS 17+ requires a tunnel address and Remote Service Discovery (RSD) connection.
  This adapter currently obtains devices through usbmux only and does not attach
  tunnel/RSD metadata. Consequently iOS 17+ launch remains blocked by that missing
  transport, even if an external tunnel exists; removing the version allowlist
  does not implement newer-iOS support. The go-ios launch error names the missing
  tunnel address/RSD port. Normal Mac Xcode launch remains available.
- A correctly signed, device-eligible Mason WDA runner already installed.
- Device pairing/trust, Developer Mode, and the matching developer image
  already set up. This change does not download or distribute Apple images.
- On Linux, a working usbmuxd connection to the device.
- Approve the phone's XCTest “Enable UI Automation” prompt when requested.
  A pending prompt can make WDA readiness time out; approve it and retry.

Example with an operator-provisioned runner:

```sh
mason --platform ios --device DEVICE_UDID \
  --wda-bundle-id com.example.WebDriverAgentRunner \
  --wda-launcher installed test flow.yaml
```

On Linux, `--wda-launcher installed` can be omitted. Neither `--team-id` nor
`--no-driver-install` is needed for this lane: Mason validates the installed
runner's device rather than building/signing another copy.

## Scope

This owns XCTest launch, loopback WDA forwarding and cleanup, and reuses the
existing runner restart coordinator: concurrent callers join one restart, step
timeouts do not kill recovery, and repeated launch failures use the same backoff. It is not
an external-WDA URL, second daemon, signer, or artifact service. The normal WDA
commands continue to use the same driver. Mac-only adjuncts such as CoreDevice /
QuickTime capture or host-dependent app reset do not become portable by virtue
of this launcher. Use an already installed app for the initial portable flow.

Linux execution through a Mac usbmux bridge proves Linux XCTest and driver
operation, not native Linux USB pairing/hotplug. Keep those hardware claims
separate when reporting testing.
