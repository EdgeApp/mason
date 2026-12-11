# Mason

## Unreleased

- fixed: Mason's own Masonfile publishes a requested release with Node alone, over GitHub's REST API (`src/release/githubPublish.ts`), instead of `gh` from Homebrew, which a Mac worker without Homebrew could not install. The release is created as a draft at the run's commit, every file is uploaded, and only then is it published, so a failed upload never leaves a release missing files.

## 2.4.0 (2026-12-10)

- added: `assertScreenshot` takes `regions: {include, exclude}`, boxes in the screenshot's own pixels: only pixels inside an include box (every pixel when there is none) and outside every exclude box are compared. Masking is done in memory for the comparison only, so the reference, a new baseline and `captureOut` stay as captured. The outcome reports the boxes applied as `appliedRegions`. Each list takes at most 64 boxes, and with `regions` or `mask` a reference and capture of different sizes fail `SIZE_MISMATCH` (EdgeApp/mason#45).
- added: `assertWithAI` takes `reference`, a PNG or JPEG the screen is compared with: the Claude stages get the reference and then the screen under a comparison prompt, and the assertion says what must match and what may differ. Jev takes one image, so it is skipped and reported with reason `unsupported`. `reference` is a file field, uploaded by `--target-hub` and the JavaScript clients and packed by `pack --flow` (EdgeApp/mason#45).
- added: Mason's own Masonfile builds by request only. The `mason` stage produces the service tarball and `mason-cli` the CLI tarball, each for linux-x64 (Linux x86_64), linux-arm64, darwin-arm64 and darwin-x64. A request with `publish` uploads them with `gh release create`, using the project's `GITHUB_TOKEN` secret, the same assets as a release cut by hand. `scripts/release.ts --product mason|cli` builds one of the two.
- changed: `assertScreenshot`'s element `mask:` pixels no longer count toward `totalPixels`, so `matchPercentage` moves for a masked step with differences. `mask` or `regions` with `cropOn`, and masks that leave no pixel to compare, answer `USAGE` (EdgeApp/mason#45).
- changed: `assertWithAI` and `assertNoDefectsWithAI` judge a settled frame: the screen is re-captured until two frames in a row agree, for up to 2 s, so an animation is no longer judged half drawn (EdgeApp/mason#45).
- changed: A worker's start no longer waits for its keychain sweep, which could block on `security`. The sweep runs in the background, and each stage still sweeps before it makes a keychain (EdgeApp/mason#43).
- fixed: A node's shutdown no longer waits forever on a link or WebSocket peer that reconnects while it closes: closing a listener now also ends its upgraded connections (EdgeApp/mason#43).

## 2.3.2 (2026-12-09)

- fixed: A WebDriverAgent build cut off by a worker restart (every update) left its temporary keychain on the user's keychain search list. Six hours later it locked itself, and from then on every keychain search on the Mac waited for a SecurityAgent prompt no one answers, so iOS builds stalled and the next keychain creation hung. A node now removes what an interrupted build left (keychain, profile, project copy) at its next start, before any build. At the node's and worker's start, and before each new stage or build keychain, it removes any other Mason stage keychain of its data directory still on the search list that nothing running owns, including those older versions left. A stop ends a running build and waits for its cleanup, and an update waits until no build runs. Every keychain step now has a time limit and fails with an error naming the SecurityAgent prompt instead of hanging (EdgeApp/mason#43).

## 2.3.1 (2026-12-09)

- fixed: `install.sh` installs a system release without `HOME`, as cloud-init runs a droplet's first boot. Since 2.0.0 it read `HOME` for every install and stopped with `HOME: unbound variable` before downloading anything, so a DigitalOcean pool machine, cloud host or cloud node started from a base image never installed Mason or paired (EdgeApp/mason#40).

## 2.3.0 (2026-12-08)

- added: A test machine request takes a `region` (`POST /api/v2/test-machines`, the platforms route, `mason machine create|platforms --region`) and a `cpuClass` (`premium-amd` for the AMD sizes); every test-machine answer carries its public IPv4 `address`, `size` and `cpuClass`, and `mason machine show` prints the address (EdgeApp/mason#38).
- added: Address pairs take labels (`PUT /api/v2/addresses/:name/labels`, `?label=` on the listing), and a machine request can ask for a pair by label with `addressPairLabel` (EdgeApp/mason#38).
- added: `POST /api/v2/snapshots/:id/regions` copies a snapshot to another region; it is `mason snapshot transfer` (EdgeApp/mason#38).
- added: A test Space takes `cors` and `labels` at create, `PUT /api/v2/test-storage/:name/cors` changes its CORS later, and the listing filters by `?label=` (EdgeApp/mason#38).
- added: `@edge.app/mason-cli` reaches a Mason target: `Mason.connect({ url: 'https://<origin>/api/v2/test-devices', token, pin })` (EdgeApp/mason#38).
- changed: A test machine create that DigitalOcean answers with 429 or a 5xx is retried with backoff, honouring `Retry-After`, within the create's stuck window (EdgeApp/mason#38).
- changed: A user install links `mason` and `masond` into its own `bindir` (EdgeApp/mason#38).
- fixed: A pinned client request whose TLS handshake stalls fails `DAEMON_UNAVAILABLE` after the request timeout instead of hanging (EdgeApp/mason#38).

## 2.2.0 (2026-12-08)

- added: iPhone `setClipboard` and `pasteText` (WebDriverAgent, simulator and physical iPhone). `setClipboard` writes the device pasteboard with the text's exact UTF-8 bytes; `pasteText` pastes it into the focused field through the system edit menu, finding the Paste item by its icon in any language, and answers the field's value. A flow's state reports the text `setClipboard` last wrote, as on Android (EdgeApp/mason#17).
- added: `setTextSize` and `resetTextSize` set and restore iOS Dynamic Type: simulator-wide through `simctl ui content_size`, or on a physical iPhone by relaunching the app under test with `-UIPreferredContentSizeCategoryName`. A session that set a size undoes it when it ends. Other platforms answer `UNSUPPORTED` (EdgeApp/mason#17).
- added: `POST /v1/devices/{id}/shell` runs a read-only query from an allowlist on a leased device; the first, `packageInfo`, answers an Android package's version name, version code and install and update times. Only the lease holder reaches it, and every call is audited. It is `mason device <id> shell packageInfo PACKAGE` and `device.shell(query, args)` in the JavaScript clients (EdgeApp/mason#17).
- added: A desktop browser command that runs past its own waits plus a stall limit (default 60 s, attach `extra.stallTimeoutMs`) answers at once as a stall instead of hanging, and a stall captures every display and the browser window's state (visible, covered, minimized, hidden or headless) into the run's report (EdgeApp/mason#17).
- added: A node with a physical iPhone asks macOS ahead of time for the capture helper's Camera permission. The Nodes tab and the node's sheet show the state and say what to do; when the Mac's Screen Sharing credentials are set, Mason clicks Allow on the prompt itself. Mason never changes a permission that is already decided (EdgeApp/mason#17).
