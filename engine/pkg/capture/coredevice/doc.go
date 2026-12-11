// Package coredevice captures an iPhone or iPad on iOS 27 or later through
// CoreDevice's display service (com.apple.coredevice.displayservice, served
// by dtremotedisplayd on the device): the stream Xcode Device Hub shows.
//
// The route runs entirely over the CoreDevice tunnel macOS already keeps to
// the device. It finds the device's service directory (RemoteServiceDiscovery)
// from remoted's own connection into the tunnel, checks the directory's
// UniqueDeviceID, and holds one RemoteXPC connection to the display service.
// Over it, it asks for the device's media support, starts a media stream
// with an offer that admits H.264 only, polls the stream's status, and stops
// its own session when the capture ends. The device sends unencrypted RTP
// and RTCP inside the tunnel to a UDP socket on the Mac's tunnel address.
// Nothing touches USB, so the device is never re-enumerated and no helper
// process or Camera permission is involved.
//
// Prerequisites: a Mac whose CoreDevice comes from Xcode 27 or later, and a
// device with Developer Mode on and its developer disk image mounted, as
// the WebDriverAgent attach already needs. A device below iOS 27 offers no
// media features and refuses a start with CoreDevice error 9021.
//
// Limits: the device sends one display stream at a time, so another
// client's start (Xcode Device Hub's screen view) takes the stream away;
// the capture then ends as lost, and the next stream request takes it back.
// The device sends frames only while the screen changes. The protocol is
// reverse-engineered from Xcode 27's own exchanges; the testdata fixtures
// are recorded from a real device.
package coredevice
