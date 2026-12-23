package executor

// maestro-d: setDeviceEmulation, resetDeviceEmulation and
// getDeviceEmulation, through a driver that can emulate
// (core.DeviceEmulator), and the undo they share with setDarkMode and
// toggleDarkMode (cleanup.go).

import (
	"fmt"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// expandEmulation is e with its variables expanded, sharing nothing with e.
func (se *ScriptEngine) expandEmulation(e flow.DeviceEmulation) flow.DeviceEmulation {
	e = e.Clone()
	e.Timezone = se.ExpandVariables(e.Timezone)
	e.Locale = se.ExpandVariables(e.Locale)
	e.AppID = se.ExpandVariables(e.AppID)
	e.Media = se.ExpandVariables(e.Media)
	e.MediaFeatures = se.expandStringMap(e.MediaFeatures)
	return e
}

// executeDeviceEmulationStep runs the three steps. Every one that succeeds
// answers the emulation now in force.
//
// ExpandStep leaves these steps alone: their variables are expanded here,
// into a copy. The step stays as written, so that CheckExpanded can tell a
// value that expanded to nothing from one that was not named, on each pass
// of a retry or a repeat too.
func (fr *FlowRunner) executeDeviceEmulationStep(step flow.Step) *core.CommandResult {
	var want flow.DeviceEmulation
	var keys []string
	switch s := step.(type) {
	case *flow.SetDeviceEmulationStep:
		want = fr.script.expandEmulation(s.DeviceEmulation)
		if err := want.CheckExpanded(s.DeviceEmulation); err != nil {
			return errorResult(&UsageError{Err: err})
		}
		if err := flow.ValidateDeviceEmulation(&want, true); err != nil {
			return errorResult(&UsageError{Err: err})
		}
	case *flow.ResetDeviceEmulationStep:
		for _, k := range s.Keys {
			keys = append(keys, fr.script.ExpandVariables(k))
		}
		if err := flow.ValidateEmulationKeys(keys, true); err != nil {
			return errorResult(&UsageError{Err: err})
		}
	}
	platform := strings.ToLower(driverPlatform(fr.driver))
	e, ok := core.Unwrap(fr.driver).(core.DeviceEmulator)
	if !ok {
		return unsupportedResult(fmt.Sprintf("%s: this %s device's driver has no device emulation", step.Type(), platform))
	}
	result := &core.CommandResult{Success: true}
	switch step.(type) {
	case *flow.SetDeviceEmulationStep:
		unsupported, err := e.UnsupportedEmulation(want)
		if err != nil {
			return errorResult(fmt.Errorf("setDeviceEmulation: %w", err))
		}
		if len(unsupported) > 0 {
			return unsupportedResult(core.UnsupportedEmulationMessage(platform, unsupported))
		}
		// A failed call may still have applied, so the end of the
		// session undoes it either way.
		fr.undo.emulation = true
		result = e.SetDeviceEmulation(want, fr.script.ExpandVariables(fr.openLinkAppID()))
	case *flow.ResetDeviceEmulationStep:
		result = e.ResetDeviceEmulation(keys)
		if result.Success && len(keys) == 0 {
			fr.undo.emulation = false
		}
	}
	if result.Success {
		now := e.DeviceEmulation()
		result.Data = now.Data()
		result.Message = "device emulation: " + now.String()
		if now.IsZero() {
			result.Message = "device emulation: none"
		}
	}
	return result
}

// executeDarkModeStep hands setDarkMode or toggleDarkMode to the driver,
// and notes it for the session's end to undo.
func (fr *FlowRunner) executeDarkModeStep(step flow.Step) *core.CommandResult {
	fr.script.ExpandStep(step)
	fr.undo.emulation = true
	return fr.driver.Execute(step)
}
