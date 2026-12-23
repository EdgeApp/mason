package wda

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// fakeAppearance keeps one device's colour scheme behind simctl and
// devicectl, and tells which of the two was asked.
func fakeAppearance(t *testing.T) (style, tool *string) {
	style, tool = new(string), new(string)
	*style = "light"
	sim, phone := core.RunXcrunContext, core.RunDevicectlJSON
	core.RunXcrunContext = func(_ context.Context, args ...string) ([]byte, error) {
		*tool = "simctl"
		if len(args) == 5 {
			*style = args[4]
		}
		return []byte(*style + "\n"), nil
	}
	core.RunDevicectlJSON = func(_ context.Context, _ time.Duration, args ...string) ([]byte, error) {
		*tool = "devicectl"
		if args[1] == "settings" {
			*style = args[len(args)-1]
		}
		return fmt.Appendf(nil, `{"result":{"reduceMotion":{"enabled":false},"increaseContrast":false,"userInterfaceStyle":%q}}`, *style), nil
	}
	t.Cleanup(func() { core.RunXcrunContext, core.RunDevicectlJSON = sim, phone })
	return style, tool
}

func appearanceStep(name flow.StepType) flow.Step {
	base := flow.BaseStep{StepType: name}
	switch name {
	case flow.StepSetDarkMode:
		return &flow.SetDarkModeStep{BaseStep: base, Enabled: true}
	case flow.StepToggleDarkMode:
		return &flow.ToggleDarkModeStep{BaseStep: base}
	case flow.StepAssertDarkMode:
		return &flow.AssertDarkModeStep{BaseStep: base}
	default:
		return &flow.AssertLightModeStep{BaseStep: base}
	}
}

func TestAppearanceSteps(t *testing.T) {
	for _, tc := range []struct {
		name          string
		simulator, tv bool
		tool          string // "" when refused
	}{
		{"iPhone simulator", true, false, "simctl"},
		{"Apple TV simulator", true, true, "simctl"},
		{"iPhone", false, false, "devicectl"},
		{"Apple TV", false, true, ""},
	} {
		style, tool := fakeAppearance(t)
		d := NewDriver(&Client{}, &core.PlatformInfo{Platform: "ios", IsSimulator: tc.simulator}, "U")
		d.SetTVMode(tc.tv)
		steps := []flow.StepType{flow.StepAssertLightMode, flow.StepSetDarkMode, flow.StepAssertDarkMode, flow.StepToggleDarkMode, flow.StepAssertLightMode, flow.StepToggleDarkMode}
		for _, name := range steps {
			r := d.Execute(appearanceStep(name))
			if r.Success != (tc.tool != "") {
				t.Errorf("%s: %s = %+v", tc.name, name, r)
			}
			if tc.tool == "" && (!strings.Contains(r.Message, "Apple TV") || strings.Contains(r.Message, "devicelab")) {
				t.Errorf("%s: %s refused with %q", tc.name, name, r.Message)
			}
		}
		if *tool != tc.tool {
			t.Errorf("%s went through %q", tc.name, *tool)
		}
		if tc.tool != "" && (*style != "dark" || d.DeviceEmulation().MediaFeatures[flow.FeatureColorScheme] != "dark") {
			t.Errorf("%s: %s, state %s", tc.name, *style, d.DeviceEmulation())
		}
		got, err := d.UnsupportedEmulation(flow.DeviceEmulation{MediaFeatures: map[string]string{flow.FeatureColorScheme: "dark"}})
		if err != nil || (len(got) == 1) != tc.tv {
			t.Errorf("%s: UnsupportedEmulation = %v, %v", tc.name, got, err)
		}
		if err := d.EndDeviceEmulation(context.Background()); err != nil || *style != "light" {
			t.Errorf("%s: end = %v, left %s", tc.name, err, *style)
		}
	}
}
