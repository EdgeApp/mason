package device

// maestro-d: a found device's state says what to do about it.

// Messages for a device that is connected but not ready, each saying what
// to do about it.
const (
	MsgUnauthorized    = "Allow USB debugging on the phone (tap Always allow)"
	MsgOffline         = "Offline: unplug and replug"
	MsgNoPermissions   = "No USB permission for this phone: replug it, or check this node's udev rules"
	MsgConnecting      = "Connecting…"
	MsgNotBootedNormal = "Not booted normally: restart the phone"
	MsgUntrusted       = "Unlock the iPhone and tap Trust"
)

// StateUntrusted is the state of a physical iPhone whose lockdown info
// cannot be read: locked, or not yet trusting this computer.
const StateUntrusted = "untrusted"

// Readiness reports whether a device in state can run, and when it cannot,
// what to do about it. A device is ready only in a state known to be ready:
// "device" on Android (and any other platform, such as mock), "connected"
// for a physical iPhone and "Booted" for a simulator. Only a physical device
// gets a message: an Android row whose kind is not "device" (a running
// emulator, listed offline while it boots) or a simulator that is not
// booted is simply not ready, with no message.
func Readiness(platform, kind, state string) (ready bool, message string) {
	switch platform {
	case "android":
		if state == "device" {
			return true, ""
		}
		if kind != "device" {
			return false, ""
		}
		switch state {
		case "unauthorized":
			return false, MsgUnauthorized
		case "offline":
			return false, MsgOffline
		case "no permissions":
			return false, MsgNoPermissions
		case "authorizing", "connecting":
			return false, MsgConnecting
		case "recovery", "sideload", "bootloader", "rescue":
			return false, MsgNotBootedNormal
		}
		return false, "Not ready (" + state + ")"
	case "ios":
		switch {
		case state == "connected" || state == "Booted":
			return true, ""
		case kind == "device" && state == StateUntrusted:
			return false, MsgUntrusted
		}
		return false, ""
	}
	return state == "device", ""
}
