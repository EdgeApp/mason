package devicelab_ios

// maestro-d: setDeviceEmulation, resetDeviceEmulation, getDeviceEmulation
// and the four appearance steps, through core.IOSEmulation. The runner reads
// and writes the colour scheme (commands.go).

import "github.com/devicelab-dev/maestro-runner/pkg/core"

// emulationDevice is the device core.IOSEmulation works on.
func (d *Driver) emulationDevice() core.IOSEmulationDevice {
	return core.IOSEmulationDevice{
		UDID:      d.udid,
		Simulator: d.info != nil && d.info.IsSimulator,
		Context:   d.parentContext,
		ReadDark:  d.readDarkMode,
		WriteDark: d.writeDarkMode,
	}
}

var _ core.DeviceEmulator = (*Driver)(nil)
