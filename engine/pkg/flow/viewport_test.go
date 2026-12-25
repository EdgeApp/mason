package flow

import (
	"strings"
	"testing"
)

func TestSetViewport_Decodes(t *testing.T) {
	for _, c := range []struct {
		src, describe string
		want          SetViewportStep
	}{
		{"setViewport: {width: 1440, height: 900}", "setViewport: 1440x900", SetViewportStep{Width: 1440, Height: 900}},
		{"setViewport: {width: 390, height: 844, deviceScaleFactor: 3, mobile: true}", "setViewport: 390x844 at 3x, mobile",
			SetViewportStep{Width: 390, Height: 844, DeviceScaleFactor: 3, Mobile: true}},
		{"setViewport: {width: 1, height: 10000, deviceScaleFactor: 1.5}", "setViewport: 1x10000 at 1.5x", SetViewportStep{Width: 1, Height: 10000, DeviceScaleFactor: 1.5}},
		{"setViewport: {width: 412, height: 915, deviceScaleFactor: 2.625, mobile: false}", "setViewport: 412x915 at 2.625x",
			SetViewportStep{Width: 412, Height: 915, DeviceScaleFactor: 2.625}},
	} {
		s := emulationStep[*SetViewportStep](t, c.src)
		if s.Width != c.want.Width || s.Height != c.want.Height || s.DeviceScaleFactor != c.want.DeviceScaleFactor || s.Mobile != c.want.Mobile {
			t.Errorf("%s = %+v", c.src, s)
		}
		if s.Type() != StepSetViewport || s.Describe() != c.describe {
			t.Errorf("%s: %s, %q", c.src, s.Type(), s.Describe())
		}
	}
	if s := emulationStep[*SetViewportStep](t, "setViewport: {width: 10, height: 10, label: small, timeout: 900}"); s.Label() != "small" || s.TimeoutMs != 900 {
		t.Errorf("common options = %+v", s)
	}
}

func TestSetViewport_Refuses(t *testing.T) {
	for src, want := range map[string]string{
		"setViewport":                                                     "needs width",
		"setViewport: 1440x900":                                           "needs width and height",
		"setViewport: [1440, 900]":                                        "needs width and height",
		"setViewport: {}":                                                 "needs width",
		"setViewport: {height: 900}":                                      "needs width",
		"setViewport: {width: 900}":                                       "needs height",
		"setViewport: {width: 0, height: 900}":                            "width must be 1–10000, got 0",
		"setViewport: {width: 900, height: -1}":                           "height must be 1–10000, got -1",
		"setViewport: {width: 10001, height: 900}":                        "width must be 1–10000, got 10001",
		"setViewport: {width: 390.5, height: 900}":                        "width must be a whole number, got 390.5",
		"setViewport: {width: 390, height: 844.1}":                        "height must be a whole number, got 844.1",
		"setViewport: {width: null, height: 900}":                         "width is null: give it a value or leave it out",
		"setViewport: {width: 390, height: 900, mobile: null}":            "mobile is null",
		"setViewport: {width: 390, height: 900, deviceScaleFactor: ~}":    "deviceScaleFactor is null",
		"setViewport: {width: 390, height: 900, deviceScaleFactor: 0}":    "deviceScaleFactor must be above 0 and at most 5, got 0",
		"setViewport: {width: 390, height: 900, deviceScaleFactor: -1}":   "deviceScaleFactor must be above 0",
		"setViewport: {width: 390, height: 900, deviceScaleFactor: 5.1}":  "at most 5, got 5.1",
		"setViewport: {width: 390, height: 900, deviceScaleFactor: .nan}": "deviceScaleFactor must be above 0",
		"setViewport: {width: 390, height: 900, scale: 2}":                `no field "scale"`,
		"setViewport: {width: wide, height: 900}":                         "wide",
	} {
		if _, err := Parse([]byte("- "+src+"\n"), "t.yaml"); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", src, err, want)
		}
	}
}
