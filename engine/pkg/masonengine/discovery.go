package masonengine

// discovery.go: MASON_ENGINE_DISCOVERY, which narrows what the engine
// discovers and what it may touch.
//
//	mock            only the MAESTRO_D_MOCK_DEVICES mocks: no adb,
//	                devicectl, simctl, emulator or computer device. Every
//	                device the mocks do not list is not found, and the
//	                catalog, boot, stop, create, system-image and delete
//	                operations are refused, so nothing reaches the host's
//	                simulators or emulators.
//	only:<id>,<id>  full discovery, but every other device is dropped:
//	                never listed, attached, installed on, stopped or
//	                deleted. The engine boots, creates and installs system
//	                images for nothing: its devices are the listed ones,
//	                started outside it. The catalog (read-only) stays.
//	                The browsers config.json asks for are listed and
//	                attached as in every mode but mock.
//	(unset, other)  full discovery
//
// A cloud provider's devices (Device Farm) are not local discovery, and no
// mode changes them.

import (
	"context"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/emulator"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
)

// EnvDiscovery selects the engine's discovery.
const EnvDiscovery = "MASON_ENGINE_DISCOVERY"

// discoveryDeps are the engine's deps for mode: plain (DaemonDeps, which
// discovers no Apple TVs) for mock, full (HubDriverDeps) otherwise.
func discoveryDeps(mode string, full, plain func() daemon.Deps) daemon.Deps {
	switch {
	case mode == "mock":
		return mockOnly(plain())
	case strings.HasPrefix(mode, "only:"):
		return onlyListed(full(), strings.Split(strings.TrimPrefix(mode, "only:"), ","))
	}
	return full()
}

// mockOnly lists only the mocks: it calls the lister with platform mock,
// whatever the caller asks, and knows no Apple TV. A device it does not
// list is not found, and the hooks that reach simctl or the Android
// emulator are refused.
func mockOnly(d daemon.Deps) daemon.Deps {
	list := d.ListDevices
	d.TVInfo = nil
	d.ListDevices = func(platform string) []daemon.DeviceInfo {
		if list == nil || (platform != "" && !strings.EqualFold(platform, "mock")) {
			return nil
		}
		return list("mock")
	}
	mocks := d.ListDevices
	listed := func(id string) bool {
		for _, dev := range mocks("") {
			if dev.ID == id {
				return true
			}
		}
		return false
	}
	gateDevices(&d, listed)
	refuse := func(what string) error {
		return daemon.Errorf(daemon.CodeUsage, "%s: %s=mock reaches only the mock devices", what, EnvDiscovery)
	}
	d.IOSCatalog = func() (*simulator.Catalog, error) { return nil, refuse("device catalog") }
	d.AndroidCatalog = func(bool) (*emulator.Catalog, error) { return nil, refuse("device catalog") }
	refuseChanges(&d, refuse)
	d.ShutdownDevice = func(info daemon.DeviceInfo) error {
		if listed(info.ID) {
			return nil // a mock has nothing to stop
		}
		return refuse("device stop")
	}
	d.DeleteSimulator = func(string) error { return refuse("device delete") }
	d.DeleteAVD = func(string) error { return refuse("device delete") }
	return d
}

// refuseChanges refuses booting, creating and installing system images:
// none of them can make a device the mode lists.
func refuseChanges(d *daemon.Deps, refuse func(what string) error) {
	d.BootDevice = func(string, string, time.Duration) (string, error) { return "", refuse("device start") }
	d.CreateSimulator = func(string, string, string) (string, error) { return "", refuse("device create") }
	d.CreateAVD = func(emulator.AVDSpec) error { return refuse("device create") }
	d.InstallSystemImage = func(string) error { return refuse("device create") }
}

// gateDevices refuses opening a driver on, installing on, uninstalling
// from and running a shell query on a device that listed does not accept:
// DEVICE_NOT_FOUND. opens, when set, is the gate for opening a driver
// alone (a browser id passes it, not the others).
func gateDevices(d *daemon.Deps, listed func(id string) bool, opens ...func(id string) bool) {
	openable := listed
	if len(opens) > 0 {
		openable = opens[0]
	}
	refuse := func(id string) error {
		return daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found (%s)", id, EnvDiscovery)
	}
	if open := d.NewDriver; open != nil {
		d.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			if !openable(id) {
				return nil, daemon.DriverInfo{}, nil, refuse(id)
			}
			return open(ctx, id, cfg)
		}
	}
	if install := d.InstallApp; install != nil {
		d.InstallApp = func(ctx context.Context, id, platform, path string) error {
			if !listed(id) {
				return refuse(id)
			}
			return install(ctx, id, platform, path)
		}
	}
	if uninstall := d.UninstallApp; uninstall != nil {
		d.UninstallApp = func(ctx context.Context, id, platform, appID string) error {
			if !listed(id) {
				return refuse(id)
			}
			return uninstall(ctx, id, platform, appID)
		}
	}
	if shell := d.DeviceShell; shell != nil {
		d.DeviceShell = func(ctx context.Context, id, platform, command string) (string, error) {
			if !listed(id) {
				return "", refuse(id)
			}
			return shell(ctx, id, platform, command)
		}
	}
}

// onlyListed drops every device whose id is not in ids: it is never
// listed, shared, leased, attached, installed on, stopped, deleted or taken
// for a TV. Nothing is booted or created (refuseChanges).
func onlyListed(d daemon.Deps, ids []string) daemon.Deps {
	allowed := map[string]bool{}
	for _, id := range ids {
		if id = strings.TrimSpace(id); id != "" {
			allowed[id] = true
		}
	}
	// A browser id passes the driver gate to the hub's browser pool, which
	// wraps it (hubd.UseBrowsers) and refuses one it does not list:
	// browsers are configured by count, not discovered. Installs,
	// uninstalls and shell queries take listed devices only.
	listed := func(id string) bool { return allowed[id] }
	opens := func(id string) bool { return allowed[id] || daemon.IsBrowserID(id) }
	if list := d.ListDevices; list != nil {
		d.ListDevices = func(platform string) []daemon.DeviceInfo {
			var out []daemon.DeviceInfo
			for _, dev := range list(platform) {
				if allowed[dev.ID] {
					out = append(out, dev)
				}
			}
			return out
		}
	}
	tv := d.TVInfo
	d.TVInfo = func(id string) (string, bool) {
		if !allowed[id] || tv == nil {
			return "", false
		}
		return tv(id)
	}
	gateDevices(&d, listed, opens)
	refuse := func(what string) error {
		return daemon.Errorf(daemon.CodeUsage, "%s: %s=only: uses only the listed devices, started outside the engine", what, EnvDiscovery)
	}
	refuseChanges(&d, refuse)
	notFound := func(id string) error {
		return daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found (%s)", id, EnvDiscovery)
	}
	stop := d.ShutdownDevice
	d.ShutdownDevice = func(info daemon.DeviceInfo) error {
		if !allowed[info.ID] {
			return notFound(info.ID)
		}
		if stop == nil {
			return daemon.StopDevice(info)
		}
		return stop(info)
	}
	if del := d.DeleteSimulator; del != nil {
		d.DeleteSimulator = func(udid string) error {
			if !allowed[udid] {
				return notFound(udid)
			}
			return del(udid)
		}
	}
	if del := d.DeleteAVD; del != nil {
		d.DeleteAVD = func(name string) error {
			if !allowed[daemon.AVDPrefix+name] && !allowed[name] {
				return notFound(name)
			}
			return del(name)
		}
	}
	return d
}
