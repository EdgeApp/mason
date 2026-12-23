package core

// maestro-d: the device emulation a driver applies for setDeviceEmulation,
// resetDeviceEmulation and getDeviceEmulation.

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// DeviceEmulator is a driver that can emulate user preferences and device
// settings. The executor runs the three steps through it, and calls
// EndDeviceEmulation when a session that changed anything ends.
//
// A driver's setDarkMode and toggleDarkMode go through the same state: they
// are one more way to set prefers-color-scheme.
type DeviceEmulator interface {
	// UnsupportedEmulation lists the keys of want this device cannot
	// emulate, in a fixed order. It changes nothing.
	UnsupportedEmulation(want flow.DeviceEmulation) ([]string, error)
	// SetDeviceEmulation applies want. sessionApp is the app a per-app
	// locale goes to when want names none and the driver launched none.
	// A write the device refuses puts the keys this call had already
	// written back, and fails the step.
	SetDeviceEmulation(want flow.DeviceEmulation, sessionApp string) *CommandResult
	// ResetDeviceEmulation puts keys back to what the device had before
	// the session, every key when there are none.
	ResetDeviceEmulation(keys []string) *CommandResult
	// DeviceEmulation is what the session has in force. It answers at
	// once, even while a step is stuck.
	DeviceEmulation() flow.DeviceEmulation
	// EndDeviceEmulation puts everything back at the session's end, and is
	// final: no later step changes the device's emulation. Its device
	// calls run on ctx, never on the driver's own context.
	EndDeviceEmulation(ctx context.Context) error
}

// ErrSessionEnding is the failure of a step that would change the device's
// emulation once EndDeviceEmulation has run.
var ErrSessionEnding = errors.New("the session is ending")

// UnsupportedEmulationMessage is setDeviceEmulation's refusal of keys the
// device cannot emulate.
func UnsupportedEmulationMessage(platform string, keys []string) string {
	return fmt.Sprintf("setDeviceEmulation: this %s device cannot emulate %s; nothing was changed", platform, strings.Join(keys, ", "))
}
