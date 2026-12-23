package core

import (
	"fmt"
	"strings"
)

// Dark-mode (night mode / appearance) plumbing shared by the drivers.
//
// The two platforms expose it very differently — Android through `cmd uimode`,
// iOS simulators through `simctl ui appearance` — but the flow-level commands
// are the same four, so the string handling lives here and each driver keeps
// only its own transport.

// AndroidNightModeValue is the night mode `cmd uimode night` takes for dark or
// light.
func AndroidNightModeValue(enabled bool) string {
	if enabled {
		return "yes"
	}
	return "no"
}

// AndroidDarkModeQuery is the shell command that reports the current mode.
const AndroidDarkModeQuery = "cmd uimode night"

// AndroidNightModeName reads the mode's name out of `cmd uimode night`, which
// prints a line like "Night mode: yes", or on some versions the bare name.
// Any name is accepted. `cmd uimode night <name>` takes each one back but
// "unknown", which it prints for a mode it has no name for.
func AndroidNightModeName(output string) (string, error) {
	name := strings.TrimSpace(output)
	if idx := strings.LastIndex(name, ":"); idx >= 0 {
		name = strings.TrimSpace(name[idx+1:])
	}
	if name == "" {
		return "", fmt.Errorf("unrecognized night mode %q", strings.TrimSpace(output))
	}
	return name, nil
}

// ParseAndroidNightMode reports whether `cmd uimode night` answered dark.
//
// It treats "auto" and the custom schedules as light: the effective appearance
// depends on the time of day there, so the only honest answer from this query
// alone is "not currently forced dark".
func ParseAndroidNightMode(output string) (bool, error) {
	name, err := AndroidNightModeName(output)
	if err != nil {
		return false, err
	}
	switch strings.ToLower(name) {
	case "yes", "true", "1":
		return true, nil
	case "no", "false", "0", "auto", "custom", "auto_custom", "custom_schedule", "custom_bedtime", "unknown":
		return false, nil
	default:
		return false, fmt.Errorf("unrecognized night mode %q", strings.TrimSpace(output))
	}
}

// IOSAppearanceValue maps a dark-mode boolean to the simctl appearance name.
func IOSAppearanceValue(enabled bool) string {
	if enabled {
		return "dark"
	}
	return "light"
}

// ParseIOSAppearance reads an iOS appearance name. Both sources spell it the
// same way: the output of `simctl ui <udid> appearance` on a simulator, and the
// devicelab runner's appearance command, which works on physical devices too.
func ParseIOSAppearance(output string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(output)) {
	case "dark":
		return true, nil
	case "light":
		return false, nil
	default:
		return false, fmt.Errorf("unrecognized appearance %q", strings.TrimSpace(output))
	}
}

// DarkModeStateName renders a mode for user-facing messages.
func DarkModeStateName(enabled bool) string {
	if enabled {
		return "dark"
	}
	return "light"
}

// DarkModeAssertionError builds the failure for assertDarkMode/assertLightMode,
// naming both what was wanted and what was found.
func DarkModeAssertionError(want, got bool) error {
	return fmt.Errorf("expected %s mode but the device is in %s mode",
		DarkModeStateName(want), DarkModeStateName(got))
}
