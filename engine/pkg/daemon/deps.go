package daemon

import (
	"context"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/emulator"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
)

// Deps are the pieces pkg/cli injects so this package never imports it.
type Deps struct {
	// NewDriver opens a driver on deviceID. cleanup tears it down (never
	// nil on success). Log output goes to the daemon's stdout.
	NewDriver func(ctx context.Context, deviceID string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error)
	// ListDevices discovers live devices; platform "" means all.
	ListDevices func(platform string) []DeviceInfo
	// NormalizeHierarchy turns a driver's raw hierarchy (XML or JSON) into
	// the cross-driver tree. Optional: without it the raw document is
	// returned parsed (JSON) or as a string (XML).
	NormalizeHierarchy func(raw []byte) (any, error)
	// Version is the binary version for daemon.json and reports.
	Version string

	// Device management: the catalog and the create and delete tools
	// behind `device catalog|create|delete`. A nil hook makes its
	// operation fail with INTERNAL.
	BootDevice         func(platform, name string, timeout time.Duration) (string, error)
	ShutdownDevice     func(DeviceInfo) error
	IOSCatalog         func() (*simulator.Catalog, error)
	AndroidCatalog     func(available bool) (*emulator.Catalog, error)
	CreateSimulator    func(name, deviceTypeID, runtimeID string) (string, error)
	CreateAVD          func(spec emulator.AVDSpec) error
	InstallSystemImage func(image string) error
	DeleteSimulator    func(udid string) error
	DeleteAVD          func(name string) error
	// DeviceChanged, when set, is told that device id was booted, stopped,
	// created or deleted here, so ListDevices remembers it no longer.
	DeviceChanged func(id string)

	// Apps: install a file (.apk, .app, .ipa) on a device, uninstall by id,
	// and read a file's app id (CFBundleIdentifier or package name).
	// platform may be "" when neither the file nor the registry tells.
	InstallApp   func(ctx context.Context, deviceID, platform, path string) error
	UninstallApp func(ctx context.Context, deviceID, platform, appID string) error
	AppID        func(path string) (string, error)

	// DeviceShell runs command, built by an allowlisted read-only query
	// (core.ShellAllowlist), in the shell of device deviceID of platform
	// and returns its output. The device need not be attached; a cancelled
	// ctx ends the command. nil refuses the shell route with INTERNAL.
	DeviceShell func(ctx context.Context, deviceID, platform, command string) (string, error)

	// CapturePermission answers the host's iPhone screen-capture
	// permission at once, from the engine's cache (GET
	// /v1/host/capture-permission); PrimeCapture asks macOS for it when it
	// has not decided, accepting the prompt over Screen Sharing when it can,
	// and answers the state as it then stands (POST, admin socket only).
	// nil answers unsupported.
	CapturePermission func(ctx context.Context) CapturePermission
	PrimeCapture      func(ctx context.Context) CapturePermission

	// Browsers is a hub's browser pool (browser.go, pkg/browsers); nil on
	// a plain daemon, whose /v1/host/browsers answers UNSUPPORTED.
	Browsers BrowserPool

	// TVInfo reports whether id is a physical Apple TV this host has ever
	// listed, and its name. It answers from memory, never running devicectl,
	// and a TV once seen stays a TV, so the answer holds while devicectl
	// fails. nil means no TVs. A hub shares a TV only when its config names
	// it.
	TVInfo func(id string) (name string, ok bool)
	// MockProps reports whether id is a MAESTRO_D_MOCK_DEVICES mock, and
	// the address and preparation state MAESTRO_D_MOCK_DEVICE_PROPS gives
	// it. A hub that prepares devices (Config.PrepareDevices) never
	// prepares a mock: it lists these. nil means no mocks.
	MockProps func(id string) (MockProps, bool)
	// Serving, when set, runs once the daemon's listeners serve and before
	// the daemon reports itself ready. A test build of the state a hub
	// starts in uses it (MAESTRO_D_TEST_STALE_ATTACH, pkg/cli); nil does
	// nothing.
	Serving func(ctx context.Context, s *Server)
	// KeptCapture reports whether a screen capture is kept running between
	// attaches for the iPhone udid: re-enumerating its USB would end it,
	// and losing it can drop the Mac's other iPhones off usbmux, so a hub
	// that prepares devices never re-enumerates that phone. nil means
	// none is.
	KeptCapture func(udid string) bool
	// AloneOnUSB keeps every screen capture's start, stop and learning run
	// off USB while a hub re-enumerates the iPhone udid, until release. It
	// waits a bounded time for those under way. nil means nothing needs it.
	AloneOnUSB func(ctx context.Context, udid string) (release func())
	// DriverBuild reports whether the iPhone udid's WebDriverAgent is being
	// built, or waits for another phone's build, and, when not, when that last
	// ended: a hub that prepares devices does not take that time for a driver
	// that does not start. nil means nothing is ever built.
	DriverBuild func(udid string) (building bool, ended time.Time)

	// Providers maps a cloud provider's name ("devicefarm") to its
	// constructor (cloud.go). A plain daemon constructs a provider on first
	// use, from its own credentials; a hub is given only the providers it
	// was started with (`hub start --devicefarm`).
	Providers map[string]func() (cloudprov.RemoteProvider, error)
	// NewRemoteDriver opens a WebDriver session on a cloud device's Appium
	// endpoint with caps, never touching local discovery or adb (remote.go).
	NewRemoteDriver func(ctx context.Context, endpoint string, caps map[string]any) (RemoteDriver, DriverInfo, error)
}

// RemoteDriver is the Appium driver the daemon holds for a cloud device.
type RemoteDriver interface {
	core.Driver
	// Keepalive sends a cheap session command so the provider does not end
	// an idle session.
	Keepalive() error
	// RestartSession ends the WebDriver session and opens a new one with
	// the same capabilities, on the same driver (after an install).
	RestartSession() error
	// AppInstalled reports whether the app is on the device. A provider
	// that installs asynchronously is polled with it after an install.
	AppInstalled(appID string) (bool, error)
	// Close ends the WebDriver session.
	Close() error
}

// MockProps is what MAESTRO_D_MOCK_DEVICE_PROPS gives a mock beyond its
// listing: an IPv4 address, a fixed preparation state and how a restart ends.
type MockProps struct {
	Address string
	Prep    *DevicePrep
	// Restart is the outcome of a restart of it (RestartOK, …). A mock
	// without one is not restarted.
	Restart string
}
