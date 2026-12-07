package devicelab

import (
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func TestOpenLinkAndroidPackage(t *testing.T) {
	for _, tt := range []struct {
		name    string
		browser bool
		step    *flow.OpenLinkStep
		wantP   bool
	}{
		{"explicit appId", false, &flow.OpenLinkStep{Link: "edge://x", AppID: "co.edgesecure.app"}, true},
		{"default on custom scheme", false, &flow.OpenLinkStep{Link: "edge://x", DefaultAppID: "co.edgesecure.app"}, true},
		{"default on https", false, &flow.OpenLinkStep{Link: "https://x", DefaultAppID: "co.edgesecure.app"}, false},
		{"browser mode, default only", true, &flow.OpenLinkStep{Link: "edge://x", DefaultAppID: "co.edgesecure.app"}, false},
		{"browser mode, explicit appId", true, &flow.OpenLinkStep{Link: "edge://x", AppID: "co.edgesecure.app"}, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			shell := &mockShell{out: "Starting: Intent { act=android.intent.action.VIEW }"}
			driver := New(newTrackingClient(), &core.PlatformInfo{}, shell)
			if tt.browser {
				driver.knownCDPType = "browser"
			}
			if res := driver.openLink(tt.step); !res.Success {
				t.Fatalf("openLink failed: %v", res.Error)
			}
			if len(shell.commands) != 1 {
				t.Fatalf("commands = %q, want one", shell.commands)
			}
			if got := strings.Contains(shell.commands[0], "-p 'co.edgesecure.app'"); got != tt.wantP {
				t.Errorf("command %q: -p present = %v, want %v", shell.commands[0], got, tt.wantP)
			}
		})
	}
}

func TestOpenLinkExplicitPackageUnresolved(t *testing.T) {
	shell := &mockShell{out: "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=edge://x/... pkg=com.android.settings }"}
	driver := New(newTrackingClient(), &core.PlatformInfo{}, shell)
	res := driver.openLink(&flow.OpenLinkStep{Link: "edge://x", AppID: "com.android.settings"})
	if res.Success {
		t.Fatal("openLink succeeded, want a failure")
	}
	for _, want := range []string{"com.android.settings", "edge://x"} {
		if !strings.Contains(res.Message, want) {
			t.Errorf("message %q does not name %q", res.Message, want)
		}
	}
	if len(shell.commands) != 1 {
		t.Errorf("commands = %q, want only the -p start", shell.commands)
	}
}
