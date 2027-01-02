package cli

import (
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func envOf(vars map[string]string) func(string) (string, bool) {
	return func(name string) (string, bool) {
		v, ok := vars[name]
		return v, ok
	}
}

func TestTeamIDFromEnv(t *testing.T) {
	tests := []struct {
		name string
		vars map[string]string
		want string
	}{
		{"MAESTRO_TEAM_ID", map[string]string{"MAESTRO_TEAM_ID": "TEAM000001"}, "TEAM000001"},
		{"DEVELOPMENT_TEAM only", map[string]string{"DEVELOPMENT_TEAM": "TEAM000002"}, "TEAM000002"},
		{"both prefer MAESTRO_TEAM_ID", map[string]string{"MAESTRO_TEAM_ID": "TEAM000001", "DEVELOPMENT_TEAM": "TEAM000002"}, "TEAM000001"},
		{"empty MAESTRO_TEAM_ID skipped", map[string]string{"MAESTRO_TEAM_ID": " ", "DEVELOPMENT_TEAM": "TEAM000002"}, "TEAM000002"},
		{"trimmed", map[string]string{"MAESTRO_TEAM_ID": " TEAM000003\n"}, "TEAM000003"},
		{"neither", map[string]string{}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := teamIDFromEnv(envOf(tt.vars)); got != tt.want {
				t.Errorf("teamIDFromEnv = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestAttachToRunConfigTeamID(t *testing.T) {
	t.Setenv("MAESTRO_TEAM_ID", "TEAMENV001")
	t.Setenv("DEVELOPMENT_TEAM", "")

	// A REST or JavaScript attach names no team: the daemon's environment
	// supplies it.
	rc := attachToRunConfig("00000000-0000000000000000", daemon.AttachConfig{Platform: "ios"})
	if rc.TeamID != "TEAMENV001" {
		t.Errorf("TeamID = %q, want the daemon's MAESTRO_TEAM_ID", rc.TeamID)
	}

	// A team in the request wins.
	rc = attachToRunConfig("00000000-0000000000000000", daemon.AttachConfig{Platform: "ios", TeamID: "TEAMREQ001"})
	if rc.TeamID != "TEAMREQ001" {
		t.Errorf("TeamID = %q, want the request's team", rc.TeamID)
	}

	// No team anywhere stays empty.
	t.Setenv("MAESTRO_TEAM_ID", "")
	rc = attachToRunConfig("00000000-0000000000000000", daemon.AttachConfig{Platform: "ios"})
	if rc.TeamID != "" {
		t.Errorf("TeamID = %q, want empty", rc.TeamID)
	}
}

func TestAttachToRunConfigOptions(t *testing.T) {
	idle := 750
	rc := attachToRunConfig("emulator-5554", daemon.AttachConfig{
		Platform:           "Android",
		WaitForIdleTimeout: &idle,
		Extra: map[string]any{
			"headed":            true,
			"browser":           "chromium",
			"userDataDir":       "/tmp/profile",
			"windowSize":        "390x844",
			"androidTcpForward": true,
			"capsFile":          "/tmp/caps.json",
			"newCommandTimeout": float64(90),
		},
	})
	if rc.Platform != "android" || rc.Driver != "uiautomator2" || rc.AppiumURL != "http://127.0.0.1:4723" {
		t.Errorf("defaults: platform %q driver %q appium %q", rc.Platform, rc.Driver, rc.AppiumURL)
	}
	if rc.WaitForIdleTimeout != 750 {
		t.Errorf("WaitForIdleTimeout = %d, want 750", rc.WaitForIdleTimeout)
	}
	if !rc.Headed || rc.Browser != "chromium" || rc.UserDataDir != "/tmp/profile" || rc.WindowSize != "390x844" ||
		!rc.AndroidTCPForward || rc.CapsFile != "/tmp/caps.json" || rc.NewCommandTimeout != 90 {
		t.Errorf("extra options not applied: %+v", rc)
	}
}

func TestDriverOutputDirFallsBackToReportDir(t *testing.T) {
	if got := driverOutputDir(daemon.AttachConfig{ReportDir: "/r"}); got != "/r" {
		t.Errorf("no outputDir: %q, want /r", got)
	}
	if got := driverOutputDir(daemon.AttachConfig{OutputDir: "/o", ReportDir: "/r"}); got != "/o" {
		t.Errorf("caller outputDir: %q, want /o", got)
	}
	if got := attachToRunConfig("mock-1", daemon.AttachConfig{ReportDir: "/r"}).OutputDir; got != "/r" {
		t.Errorf("attachToRunConfig OutputDir = %q, want /r", got)
	}
}

// Only a device a hub shares lets its driver answer Chrome's first-run screen.
func TestAttachToRunConfigShared(t *testing.T) {
	for _, shared := range []bool{false, true} {
		if rc := attachToRunConfig("PHONE1", daemon.AttachConfig{Platform: "android", Shared: shared}); rc.SharedDevice != shared {
			t.Errorf("shared %v: SharedDevice %v", shared, rc.SharedDevice)
		}
	}
}

// A team the daemon's configuration names (Mason's engine: config.json's
// engine.wda) wins over the caller's team, as the CLI sends its own
// MAESTRO_TEAM_ID, and over the daemon's environment; its bundle id goes
// with it, so the build is cached under both.
func TestAttachToRunConfigConfiguredWDA(t *testing.T) {
	t.Setenv("MAESTRO_TEAM_ID", "TEAMENV001")
	configured := &daemon.ConfiguredWDA{TeamID: "TEAMCFG001", BundleID: "com.example.mason.wda"}
	for _, attach := range []daemon.AttachConfig{
		{Platform: "ios", ConfiguredWDA: configured},
		{Platform: "ios", TeamID: "TEAMCLI001", ConfiguredWDA: configured},
		{Platform: "ios", TeamID: "TEAMCLI001", WDABundleID: "com.caller.wda", ConfiguredWDA: configured},
	} {
		rc := attachToRunConfig("00000000-0000000000000000", attach)
		if rc.TeamID != "TEAMCFG001" || rc.WDABundleID != "com.example.mason.wda" {
			t.Errorf("%+v: team %q bundle %q, want the configured ones", attach, rc.TeamID, rc.WDABundleID)
		}
	}
	// A configured team without a bundle id clears the caller's.
	rc := attachToRunConfig("00000000-0000000000000000", daemon.AttachConfig{Platform: "ios", WDABundleID: "com.caller.wda",
		ConfiguredWDA: &daemon.ConfiguredWDA{TeamID: "TEAMCFG001"}})
	if rc.TeamID != "TEAMCFG001" || rc.WDABundleID != "" {
		t.Errorf("team %q bundle %q", rc.TeamID, rc.WDABundleID)
	}
	// Without one (maestro-d-hub, the local daemons): the caller's team,
	// then the environment, as before.
	if rc := attachToRunConfig("00000000-0000000000000000", daemon.AttachConfig{Platform: "ios", TeamID: "TEAMCLI001", WDABundleID: "com.caller.wda"}); rc.TeamID != "TEAMCLI001" || rc.WDABundleID != "com.caller.wda" {
		t.Errorf("caller's team: %q %q", rc.TeamID, rc.WDABundleID)
	}
	if rc := attachToRunConfig("00000000-0000000000000000", daemon.AttachConfig{Platform: "ios"}); rc.TeamID != "TEAMENV001" {
		t.Errorf("environment's team: %q", rc.TeamID)
	}
}

// extra.stallTimeoutMs is the browser's stall limit; absent, zero or
// negative leaves the driver's default.
func TestAttachToRunConfigStallTimeout(t *testing.T) {
	rc := attachToRunConfig("web", daemon.AttachConfig{Platform: "web", Extra: map[string]any{"stallTimeoutMs": float64(15000)}})
	if rc.StallTimeout != 15*time.Second {
		t.Errorf("stallTimeoutMs 15000: %s", rc.StallTimeout)
	}
	if got := buildWebDriverConfig(rc).StallTimeout; got != 15*time.Second {
		t.Errorf("cdp.Config.StallTimeout = %s", got)
	}
	for _, extra := range []map[string]any{nil, {"stallTimeoutMs": float64(0)}, {"stallTimeoutMs": float64(-5)}, {"stallTimeoutMs": "15000"}} {
		if rc := attachToRunConfig("web", daemon.AttachConfig{Platform: "web", Extra: extra}); rc.StallTimeout != 0 {
			t.Errorf("%v: %s", extra, rc.StallTimeout)
		}
	}
}

// The mock discovery delay slows only listings that run discovery, and
// only beside mock devices.
func TestDaemonListDevices_MockDiscoveryDelay(t *testing.T) {
	withAndroidDevices(t, nil, nil)
	withAVDs(t, nil, nil)
	const delay = 300 * time.Millisecond
	took := func(platform string) time.Duration {
		start := time.Now()
		daemonListDevices(platform)
		return time.Since(start)
	}
	t.Setenv(envMockDevices, "mock-1")
	t.Setenv(envMockDiscoveryDelay, delay.String())
	if d := took("android"); d < delay {
		t.Errorf("android took %v, want at least %v", d, delay)
	}
	for _, platform := range []string{"mock", "web"} {
		if d := took(platform); d >= delay {
			t.Errorf("%s took %v", platform, d)
		}
	}
	t.Setenv(envMockDiscoveryDelay, "soon")
	if d := mockDiscoveryDelay(); d != 0 {
		t.Errorf("an unreadable delay is %v", d)
	}
	t.Setenv(envMockDevices, "")
	t.Setenv(envMockDiscoveryDelay, delay.String())
	if d := mockDiscoveryDelay(); d != 0 {
		t.Errorf("without mock devices the delay is %v", d)
	}
}
