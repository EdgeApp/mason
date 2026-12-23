package devicelab

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// emulationShell keeps the night mode and each app's locale; any other
// command succeeds.
type emulationShell struct {
	night   string
	locales map[string]string
}

func (s *emulationShell) Shell(cmd string) (string, error) {
	w := strings.Fields(strings.ReplaceAll(cmd, "'", ""))
	switch {
	case strings.HasPrefix(cmd, "cmd uimode night"):
		if len(w) == 4 {
			s.night = w[3]
		}
		return "Night mode: " + s.night + "\n", nil
	case strings.HasPrefix(cmd, "{ cmd uimode night"):
		s.night = strings.TrimSuffix(w[4], ";")
	case strings.HasPrefix(cmd, "cmd locale get-app-locales"):
		return "Locales for " + w[3] + " for user 0 are [" + s.locales[w[3]] + "]\n", nil
	case strings.HasPrefix(cmd, "cmd locale set-app-locales"):
		s.locales[w[3]] = strings.Join(w[4:], " ")
		if len(w) > 5 {
			s.locales[w[3]] = w[5]
		}
	}
	return "", nil
}

func emulationDriver(sh ShellExecutor) *Driver {
	return New(&mockDeviceLabClient{}, &core.PlatformInfo{Platform: "android", OSVersion: "35"}, sh)
}

func darkMode(enabled bool) flow.Step {
	return &flow.SetDarkModeStep{BaseStep: flow.BaseStep{StepType: flow.StepSetDarkMode}, Enabled: enabled}
}

// setDarkMode, toggleDarkMode and setDeviceEmulation share the mode the
// device started from, a schedule included.
func TestEmulation_DarkModeSharesItsStart(t *testing.T) {
	toggle := &flow.ToggleDarkModeStep{BaseStep: flow.BaseStep{StepType: flow.StepToggleDarkMode}}
	light := flow.DeviceEmulation{MediaFeatures: map[string]string{flow.FeatureColorScheme: "light"}}
	for _, start := range []string{"no", "custom_schedule", "custom_bedtime"} {
		for name, steps := range map[string][]flow.Step{
			"set first":    {darkMode(true), toggle, toggle},
			"toggle first": {toggle, darkMode(false), darkMode(true)},
		} {
			sh := &emulationShell{night: start}
			d := emulationDriver(sh)
			for _, step := range steps {
				if r := d.Execute(step); !r.Success {
					t.Fatalf("%s, %s: %s: %s", start, name, step.Type(), r.Message)
				}
			}
			if sh.night != "yes" || d.DeviceEmulation().MediaFeatures[flow.FeatureColorScheme] != "dark" {
				t.Errorf("%s, %s: night %s, state %s", start, name, sh.night, d.DeviceEmulation())
			}
			if r := d.SetDeviceEmulation(light, ""); !r.Success || sh.night != "no" {
				t.Errorf("%s, %s: setDeviceEmulation = %+v, night %s", start, name, r, sh.night)
			}
			if err := d.EndDeviceEmulation(context.Background()); err != nil || sh.night != start {
				t.Errorf("%s, %s: end = %v, night %s", start, name, err, sh.night)
			}
			if r := d.Execute(darkMode(true)); r.Success || !errors.Is(r.Error, core.ErrSessionEnding) || sh.night != start {
				t.Errorf("%s, %s: setDarkMode after the end = %+v", start, name, r)
			}
		}
	}
}

func TestEmulation_LocaleGoesToTheAppLaunched(t *testing.T) {
	sh := &emulationShell{night: "no", locales: map[string]string{}}
	d := emulationDriver(sh)
	want := flow.DeviceEmulation{Locale: "de"}
	var usage *core.UsageError
	if r := d.SetDeviceEmulation(want, ""); r.Success || !errors.As(r.Error, &usage) {
		t.Errorf("no app at all: %+v", r)
	}
	if r := d.SetDeviceEmulation(want, "com.example.session"); !r.Success || d.DeviceEmulation().AppID != "com.example.session" {
		t.Errorf("none launched: %+v, %s", r, d.DeviceEmulation())
	}
	for _, app := range []string{"com.example.one", "com.example.two"} {
		if r := d.Execute(&flow.LaunchAppStep{BaseStep: flow.BaseStep{StepType: flow.StepLaunchApp}, AppID: app}); !r.Success {
			t.Fatal(r.Message)
		}
		if r := d.SetDeviceEmulation(want, "com.example.session"); !r.Success || sh.locales[app] != "de" || d.DeviceEmulation().AppID != app {
			t.Errorf("%s: %+v, %v, %s", app, r, sh.locales, d.DeviceEmulation())
		}
	}
	if sh.locales["com.example.one"] != "" || sh.locales["com.example.session"] != "" {
		t.Errorf("an earlier app kept the locale: %v", sh.locales)
	}
}

func TestEmulation_WithoutAdb(t *testing.T) {
	d := emulationDriver(nil)
	if r := d.Execute(darkMode(true)); r.Success {
		t.Error("setDarkMode passed without adb")
	}
	if _, err := d.UnsupportedEmulation(flow.DeviceEmulation{Timezone: "Asia/Tokyo"}); err == nil {
		t.Error("UnsupportedEmulation passed without adb")
	}
	if got, err := New(nil, nil, &emulationShell{}).UnsupportedEmulation(flow.DeviceEmulation{Timezone: "Asia/Tokyo"}); err != nil || len(got) != 1 {
		t.Errorf("without the device's information: %v, %v", got, err)
	}
}
