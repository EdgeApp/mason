package masonengine

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/emulator"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
)

// fakeDeps lists mock-1, mock-2 (and the computer device for platform "")
// and records what it was asked.
type fakeDeps struct {
	built     int
	platforms []string
	opened    []string
	installed []string
	removed   []string
	shelled   []string
	tvAsked   []string
	// touched records every catalog, boot, stop, create and delete hook
	// that reached the deps.
	touched []string
}

func (f *fakeDeps) deps() daemon.Deps {
	f.built++
	return daemon.Deps{
		Version: "test",
		ListDevices: func(platform string) []daemon.DeviceInfo {
			f.platforms = append(f.platforms, platform)
			out := []daemon.DeviceInfo{{ID: "mock-1", Platform: "mock"}, {ID: "mock-2", Platform: "mock"}}
			if platform == "" {
				out = append(out, daemon.DeviceInfo{ID: daemon.ComputerID, Platform: daemon.ComputerPlatform, Kind: daemon.ComputerKind})
			}
			return out
		},
		TVInfo: func(id string) (string, bool) { f.tvAsked = append(f.tvAsked, id); return "TV " + id, true },
		NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			f.opened = append(f.opened, id)
			return nil, daemon.DriverInfo{}, func() {}, nil
		},
		InstallApp: func(ctx context.Context, id, platform, path string) error {
			f.installed = append(f.installed, id)
			return nil
		},
		UninstallApp: func(ctx context.Context, id, platform, appID string) error {
			f.removed = append(f.removed, id)
			return nil
		},
		DeviceShell: func(ctx context.Context, id, platform, command string) (string, error) {
			f.shelled = append(f.shelled, id)
			return "out", nil
		},
		IOSCatalog: func() (*simulator.Catalog, error) {
			f.touched = append(f.touched, "ios catalog")
			return &simulator.Catalog{}, nil
		},
		AndroidCatalog: func(bool) (*emulator.Catalog, error) {
			f.touched = append(f.touched, "android catalog")
			return &emulator.Catalog{}, nil
		},
		BootDevice: func(platform, name string, _ time.Duration) (string, error) {
			f.touched = append(f.touched, "boot "+name)
			return name, nil
		},
		ShutdownDevice: func(info daemon.DeviceInfo) error {
			f.touched = append(f.touched, "stop "+info.ID)
			return nil
		},
		CreateSimulator: func(name, _, _ string) (string, error) {
			f.touched = append(f.touched, "create "+name)
			return "new", nil
		},
		CreateAVD: func(spec emulator.AVDSpec) error {
			f.touched = append(f.touched, "create "+spec.Name)
			return nil
		},
		InstallSystemImage: func(image string) error {
			f.touched = append(f.touched, "image "+image)
			return nil
		},
		DeleteSimulator: func(udid string) error {
			f.touched = append(f.touched, "delete "+udid)
			return nil
		},
		DeleteAVD: func(name string) error {
			f.touched = append(f.touched, "delete avd "+name)
			return nil
		},
	}
}

// hostChanges runs every catalog, boot, stop, create and delete hook of d
// on id (and DeleteAVD on avd), and returns their errors in that order.
func hostChanges(d daemon.Deps, id, avd string) []error {
	_, iosErr := d.IOSCatalog()
	_, androidErr := d.AndroidCatalog(false)
	_, bootErr := d.BootDevice("ios", id, time.Second)
	_, createErr := d.CreateSimulator("x", "t", "r")
	return []error{
		iosErr, androidErr, bootErr,
		d.ShutdownDevice(daemon.DeviceInfo{ID: id, Platform: "ios", Kind: "simulator"}),
		createErr, d.CreateAVD(emulator.AVDSpec{Name: "x"}), d.InstallSystemImage("img"),
		d.DeleteSimulator(id), d.DeleteAVD(avd),
	}
}

// code is err's daemon code ("" for nil or another error).
func code(err error) daemon.Code {
	if e, ok := err.(*daemon.Error); ok {
		return e.Code
	}
	return ""
}

func ids(devs []daemon.DeviceInfo) []string {
	var out []string
	for _, d := range devs {
		out = append(out, d.ID)
	}
	return out
}

func TestDiscovery_Mock(t *testing.T) {
	full, plain := &fakeDeps{}, &fakeDeps{}
	d := discoveryDeps("mock", full.deps, plain.deps)
	if full.built != 0 || plain.built != 1 {
		t.Fatalf("built full %d (HubDriverDeps' cachedTVs), plain %d", full.built, plain.built)
	}
	if d.TVInfo != nil {
		t.Fatal("TVInfo is set")
	}
	if got := ids(d.ListDevices("")); !slices.Equal(got, []string{"mock-1", "mock-2"}) {
		t.Fatalf("list: %v", got)
	}
	if got := d.ListDevices("ios"); got != nil {
		t.Fatalf("ios: %v", got)
	}
	d.ListDevices("mock")
	if !slices.Equal(plain.platforms, []string{"mock", "mock"}) {
		t.Fatalf("the lister was asked for %v", plain.platforms)
	}
	if none := mockOnly(daemon.Deps{}); none.ListDevices("") != nil {
		t.Fatal("no lister")
	}
	// Nothing reaches simctl or the emulator: the catalog, boot, create,
	// image and delete hooks are refused, and only a mock can be stopped.
	for _, id := range []string{"mock-1", "FAKEPIXEL0002"} {
		errs := hostChanges(d, id, "Pixel")
		for i, err := range errs {
			mockStop := i == 3 && id == "mock-1"
			if mockStop != (err == nil) || (err != nil && code(err) != daemon.CodeUsage) || (err != nil && !strings.Contains(err.Error(), EnvDiscovery+"=mock")) {
				t.Fatalf("%s hook %d: %v", id, i, err)
			}
		}
	}
	if len(plain.touched) != 0 {
		t.Fatalf("reached the deps: %v", plain.touched)
	}
	// A device the mocks do not list is not found.
	ctx := context.Background()
	for _, id := range []string{"mock-2", "emulator-5554", daemon.ComputerID} {
		_, _, _, openErr := d.NewDriver(ctx, id, daemon.AttachConfig{})
		installErr := d.InstallApp(ctx, id, "", "/a.apk")
		removeErr := d.UninstallApp(ctx, id, "", "a")
		_, shellErr := d.DeviceShell(ctx, id, "android", "dumpsys package 'a.b'")
		refused := id != "mock-2"
		for _, err := range []error{openErr, installErr, removeErr, shellErr} {
			if (err != nil) != refused || (refused && code(err) != daemon.CodeDeviceNotFound) {
				t.Fatalf("%s: %v", id, err)
			}
		}
	}
	if !slices.Equal(plain.opened, []string{"mock-2"}) || !slices.Equal(plain.installed, []string{"mock-2"}) || !slices.Equal(plain.removed, []string{"mock-2"}) ||
		!slices.Equal(plain.shelled, []string{"mock-2"}) {
		t.Fatalf("reached the deps: %v %v %v %v", plain.opened, plain.installed, plain.removed, plain.shelled)
	}
}

func TestDiscovery_Only(t *testing.T) {
	full, plain := &fakeDeps{}, &fakeDeps{}
	d := discoveryDeps("only:mock-2, ,"+daemon.ComputerID, full.deps, plain.deps)
	if full.built != 1 || plain.built != 0 {
		t.Fatalf("built full %d, plain %d", full.built, plain.built)
	}
	if got := ids(d.ListDevices("")); !slices.Equal(got, []string{"mock-2", daemon.ComputerID}) {
		t.Fatalf("list: %v", got)
	}
	if _, ok := d.TVInfo("mock-1"); ok {
		t.Fatal("TVInfo answered for an unlisted id")
	}
	if name, ok := d.TVInfo("mock-2"); !ok || name != "TV mock-2" || !slices.Equal(full.tvAsked, []string{"mock-2"}) {
		t.Fatalf("TVInfo for a listed id: %q %t %v", name, ok, full.tvAsked)
	}
	ctx := context.Background()
	for _, id := range []string{"mock-1", "mock-2"} {
		_, _, _, openErr := d.NewDriver(ctx, id, daemon.AttachConfig{})
		installErr := d.InstallApp(ctx, id, "", "/a.apk")
		removeErr := d.UninstallApp(ctx, id, "", "a")
		out, shellErr := d.DeviceShell(ctx, id, "android", "dumpsys package 'a.b'")
		if (out == "out") != (id == "mock-2") {
			t.Fatalf("%s: shell answered %q", id, out)
		}
		refused := id == "mock-1"
		for _, err := range []error{openErr, installErr, removeErr, shellErr} {
			if (err != nil) != refused {
				t.Fatalf("%s: %v", id, err)
			}
			if refused {
				if e, ok := err.(*daemon.Error); !ok || e.Code != daemon.CodeDeviceNotFound {
					t.Fatalf("%s: %v", id, err)
				}
			}
		}
	}
	if !slices.Equal(full.opened, []string{"mock-2"}) || !slices.Equal(full.installed, []string{"mock-2"}) || !slices.Equal(full.removed, []string{"mock-2"}) ||
		!slices.Equal(full.shelled, []string{"mock-2"}) {
		t.Fatalf("reached the deps: %v %v %v %v", full.opened, full.installed, full.removed, full.shelled)
	}
	// Boot, create and image installs are refused for every id; stop and
	// delete reach the deps only for a listed one; the catalog stays.
	for _, id := range []string{"mock-1", "mock-2"} {
		errs := hostChanges(d, id, id)
		for i, err := range errs {
			var want daemon.Code
			switch {
			case i == 2 || i == 4 || i == 5 || i == 6:
				want = daemon.CodeUsage
			case (i == 3 || i == 7 || i == 8) && id == "mock-1":
				want = daemon.CodeDeviceNotFound
			}
			if code(err) != want || (want == "" && err != nil) {
				t.Fatalf("%s hook %d: %v, want %q", id, i, err, want)
			}
		}
	}
	if want := []string{"ios catalog", "android catalog", "ios catalog", "android catalog", "stop mock-2", "delete mock-2", "delete avd mock-2"}; !slices.Equal(full.touched, want) {
		t.Fatalf("reached the deps: %v, want %v", full.touched, want)
	}
	// An AVD is listed as avd:<name>.
	avd := discoveryDeps("only:"+daemon.AVDPrefix+"Pixel", (&fakeDeps{}).deps, plain.deps)
	if err := avd.DeleteAVD("Pixel"); err != nil {
		t.Fatalf("delete a listed AVD: %v", err)
	}
	if err := avd.DeleteAVD("Other"); code(err) != daemon.CodeDeviceNotFound {
		t.Fatalf("delete an unlisted AVD: %v", err)
	}
	// Without a stop hook, a listed device gets the default stop: a mock
	// has nothing to stop.
	if err := onlyListed(daemon.Deps{}, []string{"m"}).ShutdownDevice(daemon.DeviceInfo{ID: "m", Platform: "mock"}); err != nil {
		t.Fatalf("default stop: %v", err)
	}
	// Without the hooks, only the lister and TVInfo are wrapped.
	bare := onlyListed(daemon.Deps{}, []string{"x"})
	if bare.ListDevices != nil || bare.NewDriver != nil || bare.InstallApp != nil || bare.UninstallApp != nil || bare.DeviceShell != nil {
		t.Fatal("bare deps grew hooks")
	}
	if _, ok := bare.TVInfo("x"); ok {
		t.Fatal("TVInfo without a TV lister")
	}
}

func TestDiscovery_Unset(t *testing.T) {
	for _, mode := range []string{"", "full", "only"} {
		full, plain := &fakeDeps{}, &fakeDeps{}
		d := discoveryDeps(mode, full.deps, plain.deps)
		if full.built != 1 || plain.built != 0 {
			t.Fatalf("%q: built full %d, plain %d", mode, full.built, plain.built)
		}
		if got := ids(d.ListDevices("")); len(got) != 3 || !slices.Equal(full.platforms, []string{""}) {
			t.Fatalf("%q: %v asked %v", mode, got, full.platforms)
		}
	}
}

// U20a: under only:, a browser id passes the gate to the hub's browser
// pool, which wraps it and refuses one it does not list; an unlisted phone
// is still refused, and the listing is unchanged. Under mock a browser id
// is not found.
func TestDiscovery_BrowserIDsPassTheOnlyGate(t *testing.T) {
	full, plain := &fakeDeps{}, &fakeDeps{}
	d := discoveryDeps("only:mock-2", full.deps, plain.deps)
	ctx := context.Background()
	if _, _, _, err := d.NewDriver(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web"}); err != nil {
		t.Fatalf("browser under only: %v", err)
	}
	if _, _, _, err := d.NewDriver(ctx, "mock-1", daemon.AttachConfig{}); code(err) != daemon.CodeDeviceNotFound {
		t.Fatalf("unlisted phone under only: %v", err)
	}
	if !slices.Equal(full.opened, []string{"browser-gpu-1"}) {
		t.Fatalf("opened %v", full.opened)
	}
	// Only opening a driver lets a browser id through: an install,
	// uninstall or shell query on one never reaches full discovery.
	if err := d.InstallApp(ctx, "browser-gpu-1", "web", "/tmp/app"); code(err) != daemon.CodeDeviceNotFound {
		t.Fatalf("install on a browser under only: %v", err)
	}
	if err := d.UninstallApp(ctx, "browser-gpu-1", "web", "app"); code(err) != daemon.CodeDeviceNotFound {
		t.Fatalf("uninstall on a browser under only: %v", err)
	}
	if _, err := d.DeviceShell(ctx, "browser-gpu-1", "web", "id"); code(err) != daemon.CodeDeviceNotFound {
		t.Fatalf("shell on a browser under only: %v", err)
	}
	if got := ids(d.ListDevices("")); !slices.Equal(got, []string{"mock-2"}) {
		t.Fatalf("list %v", got)
	}
	m := discoveryDeps("mock", full.deps, plain.deps)
	if _, _, _, err := m.NewDriver(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web"}); code(err) != daemon.CodeDeviceNotFound {
		t.Fatalf("browser under mock: %v", err)
	}
}
