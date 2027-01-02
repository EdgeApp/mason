package uiautomator2

// maestro-d: setStatusBar, keyboardVisible and the samplers' probe, through
// the device's adb shell.

import (
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

// shellFunc is the device's adb shell, nil when the driver has none.
func (d *Driver) shellFunc() func(string) (string, error) {
	if d.device == nil {
		return nil
	}
	return d.device.Shell
}

// keyboardVisibleResult answers keyboardVisible with the keyboard's state,
// frame and bottom inset, from `dumpsys input_method` and `dumpsys window
// InputMethod` read in one adb shell call.
func (d *Driver) keyboardVisibleResult() *core.CommandResult {
	if d.device == nil {
		return core.UnsupportedResult("keyboardVisible needs an adb shell to the device, which this driver has not got")
	}
	out, err := d.device.Shell(core.AndroidIMECommand)
	if err != nil {
		return errorResult(err, "keyboardVisible: dumpsys: "+err.Error())
	}
	return core.AndroidKeyboardResult(core.ParseAndroidIMEOutput(out))
}

// SampleProbe measures an app for startSampler (core.SampleProber).
func (d *Driver) SampleProbe(kind, appID string) (core.SampleFunc, error) {
	return core.AndroidSampleProbe(d.shellFunc(), kind, appID)
}

// MemorySource reads processes' PSS through adb (procmem.MemorySourcer).
func (d *Driver) MemorySource() (procmem.Source, error) {
	sh, ok := d.device.(procmem.Shell)
	if !ok {
		return nil, &core.UnsupportedError{Msg: "reading memory needs an adb shell to the device, which this driver has not got"}
	}
	return procmem.ForAndroid(d.info, sh) // d.info.OSVersion is the API level
}
