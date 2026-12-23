package wda

// maestro-d: setDeviceEmulation, resetDeviceEmulation, getDeviceEmulation
// and the four appearance steps, through core.IOSEmulation. WebDriverAgent
// has no endpoint for them: a simulator takes them from simctl, a physical
// iPhone from devicectl.

import "github.com/devicelab-dev/maestro-runner/pkg/core"

// emulationDevice is the device core.IOSEmulation works on.
func (d *Driver) emulationDevice() core.IOSEmulationDevice {
	return core.IOSEmulationDevice{
		UDID:      d.udid,
		Simulator: d.info != nil && d.info.IsSimulator,
		TV:        d.isTV,
		Context:   d.parentContext,
	}
}

var _ core.DeviceEmulator = (*Driver)(nil)
