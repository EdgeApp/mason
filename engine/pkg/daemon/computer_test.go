package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

var macDevice = DeviceInfo{ID: "mac", Platform: "macos", Kind: "computer", Name: "Demo Mac", OSVersion: "26.6.1", State: "ready", Ready: true}

func TestLeaseSelector_ComputerOnlyWhenAsked(t *testing.T) {
	for _, tc := range []struct {
		sel  LeaseSelector
		want bool
	}{
		{LeaseSelector{}, false},
		{LeaseSelector{OSVersion: "26"}, false},
		{LeaseSelector{Platform: "ios"}, false},
		{LeaseSelector{Platform: "macos"}, true},
		{LeaseSelector{Platform: "macOS", OSVersion: "26"}, true},
		{LeaseSelector{Kind: "computer"}, true},
		{LeaseSelector{Kind: "Computer", OSVersion: "26"}, true},
		{LeaseSelector{Name: "Demo Mac"}, true},
		{LeaseSelector{Name: "mac"}, true},
	} {
		if got := tc.sel.Matches(macDevice); got != tc.want {
			t.Errorf("%s: %v", tc.sel, got)
		}
	}
}

func TestShutdownDevice_ComputerIsANoOp(t *testing.T) {
	if err := shutdownDevice(macDevice); err != nil {
		t.Fatalf("stop mac: %v", err)
	}
	if err := shutdownDevice(DeviceInfo{ID: "phone", Platform: "ios", Kind: "device"}); err == nil || !strings.Contains(err.Error(), "physical device") {
		t.Fatalf("a phone: %v", err)
	}
}

// A driver factory's own code survives attach: a bad computer.json is
// USAGE, not DEVICE_ERROR.
func TestAttach_KeepsTheFactorysCode(t *testing.T) {
	env := newTestEnv(t, 0)
	env.s.deps.NewDriver = func(context.Context, string, AttachConfig) (core.Driver, DriverInfo, func(), error) {
		return nil, DriverInfo{}, nil, Errorf(CodeUsage, "computer.json is readable by others (mode 0644)")
	}
	_, err := env.c.Attach(context.Background(), "mac", AttachConfig{})
	if codeOf(t, err) != CodeUsage || !strings.Contains(err.Error(), "attach mac: computer.json is readable by others") {
		t.Fatalf("%v", err)
	}
	env.s.deps.NewDriver = func(context.Context, string, AttachConfig) (core.Driver, DriverInfo, func(), error) {
		return nil, DriverInfo{}, nil, errors.New("no such device")
	}
	if _, err := env.c.Attach(context.Background(), "mock-1", AttachConfig{}); codeOf(t, err) != CodeDeviceError {
		t.Fatalf("a plain error: %v", err)
	}
}

// Config.WDAFromConfig (Mason's engine) reaches the driver factory as the
// attach's ConfiguredWDA, beside whatever team the caller sent; without an
// answer there is none.
func TestAttach_ConfiguredWDA(t *testing.T) {
	env := newTestEnv(t, 0)
	var got []*ConfiguredWDA
	var teams []string
	newDriver := env.s.deps.NewDriver
	env.s.deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		got, teams = append(got, cfg.ConfiguredWDA), append(teams, cfg.TeamID)
		return newDriver(ctx, id, cfg)
	}
	answer := true
	env.s.cfg.WDAFromConfig = func() (string, string, bool) {
		if !answer {
			return "", "", false
		}
		return "TEAMCFG001", "com.example.wda", true
	}
	ctx := context.Background()
	if _, err := env.c.Attach(ctx, "mock-1", AttachConfig{Platform: "mock", TeamID: "TEAMCLI001"}); err != nil {
		t.Fatal(err)
	}
	if err := env.c.Detach(ctx, "mock-1"); err != nil {
		t.Fatal(err)
	}
	answer = false
	if _, err := env.c.Attach(ctx, "mock-1", AttachConfig{Platform: "mock"}); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] == nil || *got[0] != (ConfiguredWDA{TeamID: "TEAMCFG001", BundleID: "com.example.wda"}) || got[1] != nil || teams[0] != "TEAMCLI001" {
		t.Fatalf("configured %+v, teams %v", got, teams)
	}
	// Never on the wire: a caller cannot send one.
	if raw, err := json.Marshal(AttachConfig{ConfiguredWDA: &ConfiguredWDA{TeamID: "X"}}); err != nil || strings.Contains(string(raw), "X") {
		t.Fatalf("wire form %s %v", raw, err)
	}
}
