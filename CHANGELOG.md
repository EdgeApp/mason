# Mason

## Unreleased

## 2.2.0 (2026-12-08)

- added: iPhone `setClipboard` and `pasteText` (WebDriverAgent, simulator and physical iPhone). `setClipboard` writes the device pasteboard with the text's exact UTF-8 bytes; `pasteText` pastes it into the focused field through the system edit menu, finding the Paste item by its icon in any language, and answers the field's value. A flow's state reports the text `setClipboard` last wrote, as on Android (EdgeApp/mason#17).
- added: `setTextSize` and `resetTextSize` set and restore iOS Dynamic Type: simulator-wide through `simctl ui content_size`, or on a physical iPhone by relaunching the app under test with `-UIPreferredContentSizeCategoryName`. A session that set a size undoes it when it ends. Other platforms answer `UNSUPPORTED` (EdgeApp/mason#17).
- added: `POST /v1/devices/{id}/shell` runs a read-only query from an allowlist on a leased device; the first, `packageInfo`, answers an Android package's version name, version code and install and update times. Only the lease holder reaches it, and every call is audited. It is `mason device <id> shell packageInfo PACKAGE` and `device.shell(query, args)` in the JavaScript clients (EdgeApp/mason#17).
- added: A desktop browser command that runs past its own waits plus a stall limit (default 60 s, attach `extra.stallTimeoutMs`) answers at once as a stall instead of hanging, and a stall captures every display and the browser window's state (visible, covered, minimized, hidden or headless) into the run's report (EdgeApp/mason#17).
- added: A node with a physical iPhone asks macOS ahead of time for the capture helper's Camera permission. The Nodes tab and the node's sheet show the state and say what to do; when the Mac's Screen Sharing credentials are set, Mason clicks Allow on the prompt itself. Mason never changes a permission that is already decided (EdgeApp/mason#17).
