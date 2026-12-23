package uiautomator2

// maestro-d: setDeviceEmulation, resetDeviceEmulation, getDeviceEmulation,
// setDarkMode and toggleDarkMode, through core.AndroidEmulation.

import "github.com/devicelab-dev/maestro-runner/pkg/core"

// emulationDevice is the device core.AndroidEmulation works on, and the app
// a locale goes to by default.
func (d *Driver) emulationDevice() core.AndroidEmulationDevice {
	device := core.AndroidEmulationDevice{Shell: d.device, App: func() string { return d.currentAppID }, Context: d.parentContext}
	if d.info != nil {
		device.APILevel = d.info.OSVersion // CreateAndroidDriver puts the API level there
	}
	return device
}

var _ core.DeviceEmulator = (*Driver)(nil)
