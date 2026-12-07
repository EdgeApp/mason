package uiautomator2

import (
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func TestOpenLinkAndroidPackage(t *testing.T) {
	for _, tt := range []struct {
		name  string
		step  *flow.OpenLinkStep
		wantP bool
	}{
		{"explicit appId", &flow.OpenLinkStep{Link: "edge://x", AppID: "co.edgesecure.app"}, true},
		{"default on custom scheme", &flow.OpenLinkStep{Link: "edge://x", DefaultAppID: "co.edgesecure.app"}, true},
		{"default on https", &flow.OpenLinkStep{Link: "https://x", DefaultAppID: "co.edgesecure.app"}, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			mock := &MockShellExecutor{response: "Starting: Intent { act=android.intent.action.VIEW }"}
			driver := &Driver{device: mock}
			if result := driver.openLink(tt.step); !result.Success {
				t.Fatalf("openLink failed: %v", result.Error)
			}
			if len(mock.commands) != 1 {
				t.Fatalf("commands = %q, want one", mock.commands)
			}
			if got := strings.Contains(mock.commands[0], "-p 'co.edgesecure.app'"); got != tt.wantP {
				t.Errorf("command %q: -p present = %v, want %v", mock.commands[0], got, tt.wantP)
			}
		})
	}
}

func TestOpenLinkExplicitPackageUnresolved(t *testing.T) {
	mock := &MockShellExecutor{response: "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=edge://x/... pkg=com.android.settings }"}
	driver := &Driver{device: mock}
	result := driver.openLink(&flow.OpenLinkStep{Link: "edge://x", AppID: "com.android.settings"})
	if result.Success {
		t.Fatal("openLink succeeded, want a failure")
	}
	for _, want := range []string{"com.android.settings", "edge://x"} {
		if !strings.Contains(result.Message, want) {
			t.Errorf("message %q does not name %q", result.Message, want)
		}
	}
	if len(mock.commands) != 1 {
		t.Errorf("commands = %q, want only the -p start (no chooser fallback)", mock.commands)
	}
}
