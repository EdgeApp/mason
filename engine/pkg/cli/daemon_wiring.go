package cli

// daemon_wiring.go is the only bridge between pkg/cli and pkg/daemon: it
// adapts upstream's driver factory (CreateDriver + RunConfig) and device
// discovery (collectDevices) to the daemon.Deps interface. Nothing in the
// daemon package imports pkg/cli, so upstream rebases only touch this file
// when RunConfig or CreateDriver change shape.

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture/quicktime"
	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/devicefarm"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/computer"
	wdadriver "github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/emulator"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
	"github.com/devicelab-dev/maestro-runner/pkg/version"
)

// HubDriverDeps discovers local TVs before the hub accepts its first request.
func HubDriverDeps() daemon.Deps {
	cachedTVs()
	return daemonDeps()
}

// DaemonDeps are a plain daemon's dependencies, without HubDriverDeps'
// Apple TV discovery (mason-engine's MASON_ENGINE_DISCOVERY=mock).
func DaemonDeps() daemon.Deps { return daemonDeps() }

// daemonDeps builds the dependencies the daemon server needs from the CLI's
// driver and device code.
func daemonDeps() daemon.Deps {
	capture := defaultHostCapture()
	return daemon.Deps{
		Version:            version.Version,
		NewDriver:          daemonNewDriver,
		ListDevices:        daemonListDevices,
		NormalizeHierarchy: NormalizeHierarchy,
		IOSCatalog:         simulator.ListCatalog,
		AndroidCatalog:     emulator.ListCatalog,
		CreateSimulator:    simulator.CreateSimulator,
		CreateAVD:          emulator.CreateAVD,
		InstallSystemImage: emulator.InstallSystemImage,
		DeleteSimulator:    simulator.DeleteSimulator,
		DeleteAVD:          emulator.DeleteAVD,
		DeviceChanged:      forgetDiscovered,
		InstallApp:         daemonInstallApp,
		UninstallApp:       daemonUninstallApp,
		DeviceShell:        daemonDeviceShell,
		CapturePermission:  capture.Status,
		PrimeCapture:       capture.Prime,
		AppID:              appIDOf,
		TVInfo:             physicalTVInfo,
		MockProps:          daemonMockProps,
		KeptCapture:        HasKeptCapture,
		AloneOnUSB:         quicktime.Alone,
		DriverBuild:        wdadriver.BuildState,
		Providers:          map[string]func() (cloudprov.RemoteProvider, error){"devicefarm": deviceFarmProvider(devicefarm.Options{})},
		NewRemoteDriver:    newRemoteAppiumDriver,
		Serving:            plantStaleAttachments,
	}
}

// deviceFarmProvider constructs the Device Farm provider from opts and the
// process's AWS credential chain.
func deviceFarmProvider(opts devicefarm.Options) func() (cloudprov.RemoteProvider, error) {
	return func() (cloudprov.RemoteProvider, error) {
		p, err := devicefarm.NewProvider(context.Background(), opts)
		if err != nil {
			return nil, err
		}
		return p, nil
	}
}

// iosUDIDRe matches both 40-hex (pre-2018) and 8-16 (modern) UDIDs and
// simulator UUIDs.
var iosUDIDRe = regexp.MustCompile(`^([0-9A-Fa-f]{40}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$`)

// guessPlatform infers a platform from a device id when --platform was not
// given: look the id up among visible devices, else fall back on its shape.
func guessPlatform(id string) string {
	if id == computer.DeviceID { // maestro-d: the computer device
		return computer.Platform
	}
	for _, d := range collectDevices("", true) {
		if d.ID == id {
			return d.Platform
		}
	}
	if iosUDIDRe.MatchString(id) {
		return "ios"
	}
	if strings.HasPrefix(id, "emulator-") || strings.Contains(id, ":") || id != "" {
		return "android"
	}
	return ""
}

// attachToRunConfig maps the daemon's AttachConfig onto upstream's RunConfig
// so CreateDriver behaves exactly as it does for `test`.
func attachToRunConfig(id string, cfg daemon.AttachConfig) *RunConfig {
	platform := strings.ToLower(cfg.Platform)
	if isMockDevice(id) {
		platform = "mock"
	}
	if platform == "" && cfg.Driver != "mock" {
		platform = guessPlatform(id)
	}
	driver := cfg.Driver
	if driver == "" {
		driver = "uiautomator2" // upstream's flag default; resolveDriverName maps it per platform
	}
	rc := &RunConfig{
		Platform:           platform,
		Devices:            []string{id},
		Driver:             driver,
		AppFile:            cfg.AppFile,
		AppID:              cfg.AppID,
		AppiumURL:          cfg.AppiumURL,
		Env:                cfg.Env,
		TeamID:             cfg.TeamID,
		WDABundleID:        cfg.WDABundleID,
		NoAppInstall:       cfg.NoAppInstall,
		NoDriverInstall:    cfg.NoDriverInstall,
		DriverStartTimeout: cfg.DriverStartTimeout,
		ConditionTimeout:   cfg.ConditionTimeout,
		StepDelay:          cfg.StepDelay,
		TypingFrequency:    cfg.TypingFrequency,
		WaitForIdleTimeout: 200,
		Artifacts:          parseArtifactMode(cfg.Artifacts),
		OutputDir:          driverOutputDir(cfg),
		ShutdownAfter:      false,
		// An attached device streams and records: a physical iPhone's
		// capture starts before WebDriverAgent (ios_capture.go). The hub's
		// maintenance session only reads WebDriverAgent's /status.
		ScreenCapture: !cfg.Maintenance,
		// Stopping an iPhone's capture can re-enumerate the other USB
		// iPhones on the Mac, so the capture outlives the attachment.
		KeepScreenCapture: true,
	}
	if rc.AppiumURL == "" {
		rc.AppiumURL = "http://127.0.0.1:4723"
	}
	// The CLI sends its own MAESTRO_TEAM_ID / DEVELOPMENT_TEAM as teamId; a
	// REST or JavaScript attach sends none, so the daemon's environment
	// supplies it. WebDriverAgent is signed with that team and its device
	// build is cached under it. A team the daemon's configuration names
	// (Mason's engine) wins over both: the node keeps no identity, and its
	// build is cached under the configured team and bundle id.
	switch {
	case cfg.ConfiguredWDA != nil:
		rc.TeamID, rc.WDABundleID = cfg.ConfiguredWDA.TeamID, cfg.ConfiguredWDA.BundleID
	case rc.TeamID == "":
		rc.TeamID = teamIDFromEnv(os.LookupEnv)
	}
	if cfg.WaitForIdleTimeout != nil {
		rc.WaitForIdleTimeout = *cfg.WaitForIdleTimeout
	}
	// Web driver options travel in Extra (the JS/CLI pass them through).
	if v, ok := cfg.Extra["headed"].(bool); ok {
		rc.Headed = v
	}
	if v, ok := cfg.Extra["browser"].(string); ok {
		rc.Browser = v
	}
	if v, ok := cfg.Extra["userDataDir"].(string); ok {
		rc.UserDataDir = v
	}
	if v, ok := cfg.Extra["windowSize"].(string); ok {
		rc.WindowSize = v
	}
	if v, ok := cfg.Extra["androidTcpForward"].(bool); ok {
		rc.AndroidTCPForward = v
	}
	if v, ok := cfg.Extra["noFlutterFallback"].(bool); ok {
		rc.NoFlutterFallback = v
	}
	if v, ok := cfg.Extra["capsFile"].(string); ok {
		rc.CapsFile = v
	}
	if v, ok := cfg.Extra["newCommandTimeout"].(float64); ok {
		rc.NewCommandTimeout = int(v)
	}
	// maestro-d: a browser command's stall limit past its own waits.
	if v, ok := cfg.Extra["stallTimeoutMs"].(float64); ok && v > 0 {
		rc.StallTimeout = time.Duration(v) * time.Millisecond
	}
	// maestro-d: a browser device's GPU mode and backend, which its hub
	// sets (daemon.BrowserAttach); a remote caller may not.
	if v, ok := cfg.Extra["gpu"].(string); ok {
		rc.GPU = v
	}
	rc.GPUBackend = stringList(cfg.Extra["gpuBackend"])
	// maestro-d: a remote caller's browser device navigates to web
	// addresses only; its hub sets this, and no caller may clear it.
	if v, ok := cfg.Extra["webOnly"].(bool); ok {
		rc.WebOnly = v
	}
	// maestro-d: the start URL's ${NAME} reads the daemon's environment
	// only as its sessions do (a hub's: --pass-env names alone).
	rc.NoSystemEnv, rc.PassEnv = !cfg.ImportEnv, cfg.PassEnv
	// maestro-d: a remote caller's browser start URL, as its hub expanded
	// and checked it; AppID keeps the caller's template.
	rc.StartURL = cfg.StartURL
	return rc
}

// stringList is a JSON array of strings ([]any once decoded, []string when
// set in-process); the strings of anything else, none.
func stringList(v any) []string {
	switch l := v.(type) {
	case []string:
		return append([]string(nil), l...)
	case []any:
		var out []string
		for _, e := range l {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

// teamIDFromEnv returns the Apple team the daemon was started with:
// MAESTRO_TEAM_ID, else DEVELOPMENT_TEAM, the variables the CLI's --team-id
// reads. Empty values are skipped.
func teamIDFromEnv(lookup func(string) (string, bool)) string {
	for _, name := range []string{"MAESTRO_TEAM_ID", "DEVELOPMENT_TEAM"} {
		if v, ok := lookup(name); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// daemonNewDriver opens a driver for one device through upstream's
// CreateDriver and describes it for the session report.
func daemonNewDriver(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
	if isComputerAttach(id, cfg) {
		return computerNewDriver(ctx, id, cfg)
	}
	rc := attachToRunConfig(id, cfg)
	netlog, bad := parseNetworkLog(cfg.Extra["networkLog"]) // maestro-d: networklog.go
	if bad != nil {
		return nil, daemon.DriverInfo{}, nil, bad
	}
	rc.NetworkLog = netlog
	if rc.Platform == "" && strings.ToLower(rc.Driver) != "mock" {
		return nil, daemon.DriverInfo{}, nil, fmt.Errorf("cannot infer platform for device %q; pass --platform", id)
	}
	if rc.CapsFile != "" {
		caps, err := loadCapabilities(rc.CapsFile)
		if err != nil {
			return nil, daemon.DriverInfo{}, nil, err
		}
		rc.Capabilities = caps
	}
	scripts, bad := attachInitScripts(rc, cfg) // maestro-d: initscripts.go
	if bad != nil {
		return nil, daemon.DriverInfo{}, nil, bad
	}
	rc.InitScripts = scripts
	args, err := attachBrowserArgs(cfg.Extra) // maestro-d
	if err != nil {
		return nil, daemon.DriverInfo{}, nil, err
	}
	rc.BrowserArgs = args
	rc.Context = ctx
	driver, cleanup, err := CreateDriver(rc)
	if errors.Is(err, errAttachInterrupted) {
		return nil, daemon.DriverInfo{}, nil, daemon.WrapErr(daemon.CodeInterrupted, err)
	}
	if err != nil {
		return nil, daemon.DriverInfo{}, nil, err
	}
	if cleanup == nil {
		cleanup = func() {}
	}
	info := daemon.DriverInfo{
		DriverName: resolveDriverName(rc, rc.Platform),
		Device:     buildDeviceReport(driver),
		App:        buildAppReport(driver),
		Platform:   strings.ToLower(rc.Platform),
	}
	if pi := driver.GetPlatformInfo(); pi != nil {
		if pi.Platform != "" {
			info.Platform = strings.ToLower(pi.Platform)
		}
		info.Name = pi.DeviceName
		switch {
		case pi.IsSimulator && info.Platform == "ios":
			info.Kind = "simulator"
		case pi.IsSimulator:
			info.Kind = "emulator"
		case isTVDriver(driver):
			info.Kind = "tv"
		default:
			info.Kind = "device"
		}
	}
	if info.Kind == "" || info.Kind == "device" {
		switch info.Platform {
		case "ios":
			if simulator.IsSimulator(id) {
				info.Kind = "simulator"
			}
		case "android":
			if emulator.IsEmulator(id) {
				info.Kind = "emulator"
			}
		}
	}
	if info.Kind == "" {
		info.Kind = "device"
	}
	return driver, info, cleanup, nil
}

// isTVDriver reports whether driver runs a physical Apple TV.
func isTVDriver(driver core.Driver) bool {
	tv, ok := driver.(interface{ IsTV() bool })
	return ok && tv.IsTV()
}

// envMockDevices lists mock devices for tests (MAESTRO_D_MOCK_DEVICES=
// mock-1,mock-2). The mock driver attaches any mock-N id but lists none;
// with this set, those ids are listed as ready mock devices, so lease
// selectors and id normalization see them. Read only when set.
const envMockDevices = "MAESTRO_D_MOCK_DEVICES"

// envMockDiscoveryDelay makes a listing that runs discovery take that much
// longer (a Go duration), as on a loaded host. Read only with
// MAESTRO_D_MOCK_DEVICES set, for tests.
const envMockDiscoveryDelay = "MAESTRO_D_MOCK_DISCOVERY_DELAY"

// mockDiscoveryDelay is that delay, or none.
func mockDiscoveryDelay() time.Duration {
	if os.Getenv(envMockDevices) == "" {
		return 0
	}
	d, err := time.ParseDuration(os.Getenv(envMockDiscoveryDelay))
	if err != nil {
		return 0
	}
	return d
}

// mockDevices returns the listed mock devices, if any.
func mockDevices() []daemon.DeviceInfo {
	v := os.Getenv(envMockDevices)
	if v == "" {
		return nil
	}
	props := mockDeviceProps()
	var out []daemon.DeviceInfo
	for _, id := range strings.Split(v, ",") {
		if id = strings.TrimSpace(id); id != "" {
			p := props[id]
			out = append(out, daemon.DeviceInfo{ID: id, Name: cmp.Or(p.Name, id), Platform: cmp.Or(p.Platform, "mock"),
				Kind: cmp.Or(p.Kind, "device"), Model: p.Model, DeviceType: p.DeviceType, OSVersion: p.OSVersion, State: "device", Ready: true})
		}
	}
	return out
}

// mockProps are the fields MAESTRO_D_MOCK_DEVICE_PROPS may give a mock:
// listing metadata, and the address and preparation state a hub that
// prepares devices reports for it, and how its restart ends
// (daemon.MockProps).
type mockProps struct {
	Name, Platform, Kind, Model, DeviceType, OSVersion string
	Address, Restart                                   string
	Prep                                               *daemon.DevicePrep
}

// mockDeviceProps reads MAESTRO_D_MOCK_DEVICE_PROPS: only listing
// metadata and those hub fields can be given. IDs and driver dispatch
// still come from the explicit mock device list.
func mockDeviceProps() map[string]mockProps {
	var props map[string]mockProps
	if raw := os.Getenv("MAESTRO_D_MOCK_DEVICE_PROPS"); raw != "" {
		if err := json.Unmarshal([]byte(raw), &props); err != nil {
			props = nil
		}
	}
	return props
}

// daemonMockProps is daemon.Deps.MockProps: whether id is a listed mock,
// and its Address and Prep props.
func daemonMockProps(id string) (daemon.MockProps, bool) {
	if !isMockDevice(id) {
		return daemon.MockProps{}, false
	}
	p := mockDeviceProps()[id]
	return daemon.MockProps{Address: p.Address, Prep: p.Prep, Restart: p.Restart}, true
}

// isMockDevice reports whether id is one of the listed mock devices.
func isMockDevice(id string) bool {
	for _, d := range mockDevices() {
		if d.ID == id {
			return true
		}
	}
	return false
}

// envStaleAttach names listed mocks (MAESTRO_D_TEST_STALE_ATTACH=
// mock-1,mock-2) that a test's hub starts with an attachment on that no
// lease owns: what a crashed maintenance session or a missed teardown
// leaves. An id that is not in MAESTRO_D_MOCK_DEVICES is ignored.
const envStaleAttach = "MAESTRO_D_TEST_STALE_ATTACH"

// plantStaleAttachments is daemon.Deps.Serving: it attaches each mock
// envStaleAttach names under a window of its own that no lease has.
func plantStaleAttachments(ctx context.Context, s *daemon.Server) {
	for _, id := range strings.Split(os.Getenv(envStaleAttach), ",") {
		if id = strings.TrimSpace(id); id == "" || !isMockDevice(id) {
			continue
		}
		cfg := &daemon.AttachConfig{Platform: "mock"}
		if _, e := s.AttachDevice(daemon.WithLeaseWindow(ctx, make(chan struct{})), id, cfg); e != nil {
			logger.Warn("%s: attach %s: %v", envStaleAttach, id, e)
			continue
		}
		logger.Info("%s: attached %s for no lease", envStaleAttach, id)
	}
}

// daemonListDevices adapts `maestro-runner devices` discovery.
func daemonListDevices(platform string) []daemon.DeviceInfo {
	platform = strings.ToLower(platform)
	var mocks []daemon.DeviceInfo
	for _, device := range mockDevices() {
		if platform == "" || device.Platform == platform {
			mocks = append(mocks, device)
		}
	}
	if platform == "mock" || platform == "web" {
		return mocks
	}
	time.Sleep(mockDiscoveryDelay())
	if platform == computer.Platform {
		if mac, ok := computerEntry(); ok {
			return []daemon.DeviceInfo{mac}
		}
		return nil
	}
	entries := collectDevices(platform, true)
	out := make([]daemon.DeviceInfo, 0, len(entries)+len(mocks)+1)
	out = append(out, mocks...)
	if platform == "" {
		if mac, ok := computerEntry(); ok {
			out = append(out, mac)
		}
	}
	for _, e := range entries {
		out = append(out, daemon.DeviceInfo{
			ID: e.ID, Platform: e.Platform, Kind: e.Kind, Name: e.Name, Model: e.Model, DeviceType: e.DeviceType,
			OSVersion: e.OSVersion, State: e.State, Ready: e.Ready, Fault: e.Fault,
		})
	}
	return out
}

// driverOutputDir is where a daemon session's driver writes beside the
// report (the opt-in Android trace): the caller's outputDir, else the
// report directory the daemon chose.
func driverOutputDir(cfg daemon.AttachConfig) string {
	if cfg.OutputDir != "" {
		return cfg.OutputDir
	}
	return cfg.ReportDir
}
