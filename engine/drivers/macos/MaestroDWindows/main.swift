// MaestroDWindows: prints the windows on screen, front to back, as JSON,
// with the number of active displays (0 while they sleep), whether the
// session's screen is locked, and whether this process may capture the
// screen (Screen Recording):
//   {"screenRecording": "granted", "displays": 1, "screenLocked": false,
//    "windows": [{"pid": 501, "owner": "Google Chrome", "layer": 0,
//                 "x": 0, "y": 25, "w": 1280, "h": 800, "onScreen": true, "alpha": 1}]}
// Bounds are in points from the top-left of the main display. maestro-d's
// browser driver runs it when a command stalls, to tell whether the
// browser's window was visible, covered or off screen. It prints no
// window titles: without Screen Recording macOS withholds them, and the
// classification needs only owners and bounds.
import CoreGraphics
import Foundation

struct Window: Encodable {
    let pid: Int
    let owner: String
    let layer: Int
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let onScreen: Bool
    let alpha: Double
}

struct Output: Encodable {
    let screenRecording: String
    let displays: Int
    let screenLocked: Bool
    let windows: [Window]
}

func number(_ value: Any?) -> Double {
    (value as? NSNumber)?.doubleValue ?? 0
}

let granted = CGPreflightScreenCaptureAccess()
var displays: UInt32 = 0
if CGGetActiveDisplayList(0, nil, &displays) != .success {
    displays = 0
}
let session = CGSessionCopyCurrentDictionary() as? [String: Any] ?? [:]
let locked = (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false
let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
let info = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
var windows: [Window] = []
for entry in info {
    let bounds = entry[kCGWindowBounds as String] as? [String: Any] ?? [:]
    windows.append(Window(
        pid: Int(number(entry[kCGWindowOwnerPID as String])),
        owner: entry[kCGWindowOwnerName as String] as? String ?? "",
        layer: Int(number(entry[kCGWindowLayer as String])),
        x: number(bounds["X"]),
        y: number(bounds["Y"]),
        w: number(bounds["Width"]),
        h: number(bounds["Height"]),
        onScreen: (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false,
        alpha: number(entry[kCGWindowAlpha as String])
    ))
}
let encoder = JSONEncoder()
encoder.outputFormatting = [.sortedKeys]
let output = Output(screenRecording: granted ? "granted" : "denied", displays: Int(displays), screenLocked: locked, windows: windows)
FileHandle.standardOutput.write(try encoder.encode(output))
FileHandle.standardOutput.write("\n".data(using: .utf8)!)
