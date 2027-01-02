package cli

// maestro-d: why a phone that is listed cannot be used, as its entry's state
// and fault.

import (
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

// listIOSFault lists an iPhone or iPad whose lockdown read failed with err as
// not ready, and says which kind of failure it is.
func listIOSFault(entry *DeviceEntry, err error) {
	entry.Ready = false
	entry.Fault = phonestate.LockdownFault(err)
	// One line: the table prints a row for each device.
	reason := strings.Join(strings.Fields(err.Error()), " ")
	switch entry.Fault {
	case phonestate.FaultUntrusted:
		entry.State = "connected (not paired — unlock the device and trust this computer)"
	case phonestate.FaultUnreachable:
		entry.State = "connected (not answering: " + reason + ")"
	default:
		entry.State = "connected (" + reason + ")"
	}
}

// listAndroidFault gives a phone that adb does not list as "device" its fault.
// An emulator has none: it is offline for a moment whenever it boots.
func listAndroidFault(entry *DeviceEntry) {
	if !entry.Ready && entry.Kind == "device" {
		entry.Fault = phonestate.AdbFault(entry.State)
	}
}
