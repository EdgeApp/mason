package devicelab_ios

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// appearanceRunner is a runner that keeps the colour scheme. stuck makes it
// answer every set with the scheme it had.
func appearanceRunner(t *testing.T, style *string, stuck, broken *bool) *Driver {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var cmd Command
		_ = json.NewDecoder(r.Body).Decode(&cmd)
		if *broken {
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": map[string]any{"code": "X", "message": "broken"}})
			return
		}
		if cmd.Command == CmdSetAppearance && !*stuck {
			*style = cmd.Appearance
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": map[string]any{"appearance": *style}})
	}))
	t.Cleanup(srv.Close)
	client := &Client{baseURL: srv.URL, httpClient: srv.Client()}
	return NewDriver(client, &core.PlatformInfo{Platform: "ios", IsSimulator: true}, "U", nil)
}

func TestAppearanceThroughTheRunner(t *testing.T) {
	prev := core.RunXcrunContext
	core.RunXcrunContext = func(_ context.Context, args ...string) ([]byte, error) {
		t.Errorf("simctl was asked: %q", args)
		return nil, nil
	}
	t.Cleanup(func() { core.RunXcrunContext = prev })
	style, stuck, broken := "light", false, false
	d := appearanceRunner(t, &style, &stuck, &broken)
	base, cancel := context.WithCancel(context.Background())
	d.SetContext(base)
	for _, step := range []flow.Step{
		&flow.AssertLightModeStep{}, &flow.SetDarkModeStep{Enabled: true}, &flow.AssertDarkModeStep{},
		&flow.ToggleDarkModeStep{}, &flow.AssertLightModeStep{}, &flow.ToggleDarkModeStep{},
	} {
		if r := d.Execute(step); !r.Success {
			t.Fatalf("%T: %s", step, r.Message)
		}
	}
	if style != "dark" || d.DeviceEmulation().MediaFeatures[flow.FeatureColorScheme] != "dark" {
		t.Errorf("%s, state %s", style, d.DeviceEmulation())
	}

	stuck = true
	if r := d.Execute(&flow.SetDarkModeStep{}); r.Success || !strings.Contains(r.Message, "requested light mode but the device is in dark mode") {
		t.Errorf("a set that did not take: %+v", r)
	}
	stuck, broken = false, true
	if r := d.Execute(&flow.SetDarkModeStep{}); r.Success || !strings.Contains(r.Message, "broken") {
		t.Errorf("a runner that fails: %+v", r)
	}
	if r := d.Execute(&flow.AssertDarkModeStep{}); r.Success {
		t.Errorf("a read that fails: %+v", r)
	}
	broken = false

	// The session's context has ended by the time its cleanup runs.
	cancel()
	if err := d.EndDeviceEmulation(context.Background()); err != nil || style != "light" {
		t.Errorf("end = %v, left %s", err, style)
	}
}
