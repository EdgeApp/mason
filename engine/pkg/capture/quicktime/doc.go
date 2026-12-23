// Package quicktime captures the screen and audio of physical iPhones and
// iPads connected over USB to a Mac, through Apple's QuickTime
// screen-capture channel (CoreMediaIO's kCMIOHardwarePropertyAllowScreenCaptureDevices
// and an AVCaptureSession on the device's muxed capture device).
//
// The capture runs in MaestroDCapture.app, a small signed helper app
// (drivers/ios/MaestroDCapture) that maestro-d builds on first use and
// launches through LaunchServices, so macOS asks for Camera access on the
// helper's behalf. Each maestro-d process runs at most one helper, owned
// by its Host: switching the property on re-enumerates every USB iOS
// device on the Mac, so the switch happens once per process, before any
// of its WebDriverAgent connections exist.
//
// The helper talks protocol 2 over a unix socket the Host listens on: a
// control connection, then one connection per device; each frame is a
// 16-byte little-endian header (type u8, flags u8, reserved u16, pts_us
// i64, len u32) and its payload (protocol.go). The helper reports the
// capture devices it sees and opens the one it is told to; which one is a
// phone's is decided here (identity.go). A phone nothing identifies is
// re-enumerated on USB once, alone, to see which capture device leaves and
// returns with it (learn.go), and the pair is remembered (memory.go). While
// that runs, no other phone's capture opens or stops, and captures always open
// one at a time (gate.go).
//
// On anything but darwin, Open answers capture.Unavailable{not-macos}.
package quicktime

import "github.com/devicelab-dev/maestro-runner/pkg/capture"

// Result is how a device's capture start ended, as Device.Wait reports it:
// capture.StartResult, shared with the CoreDevice route.
type Result = capture.StartResult
