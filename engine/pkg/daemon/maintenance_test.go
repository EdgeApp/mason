package daemon

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
)

// wdaDriver is a mock driver that answers WebDriverAgent's /status.
type wdaDriver struct {
	*mock.Driver
	status map[string]any
	err    error
}

func (d *wdaDriver) WDAStatus() (map[string]any, error) { return d.status, d.err }

// A maintenance session attaches with the iOS attach, reads /status once it
// is up, and ends the session; its attach and /status errors come back.
func TestMaintenanceStatus(t *testing.T) {
	env := newTestEnv(t, 0)
	base := env.s.deps.NewDriver
	var attachErr error
	var drv *wdaDriver
	var gotCfg AttachConfig
	env.s.deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		gotCfg = cfg
		if attachErr != nil {
			return nil, DriverInfo{}, nil, attachErr
		}
		d, info, cleanup, err := base(ctx, id, cfg)
		if drv == nil {
			return d, info, cleanup, err
		}
		drv.Driver = d.(*mock.Driver)
		return drv, info, cleanup, err
	}
	ctx := context.Background()
	var attached atomic.Int32
	up := func() { attached.Add(1) }
	drv = &wdaDriver{status: map[string]any{"value": map[string]any{"ios": map[string]any{"ip": "10.10.6.20"}}}}
	st, err := env.s.MaintenanceStatus(ctx, "mock-1", up)
	if err != nil || st["value"] == nil || attached.Load() != 1 {
		t.Fatalf("status %v %v %d", st, err, attached.Load())
	}
	if gotCfg.Platform != "ios" || gotCfg.Artifacts != "never" || gotCfg.OutputDir == "" || !gotCfg.Maintenance {
		t.Fatalf("attach config %+v", gotCfg)
	}
	if env.s.getAttached("mock-1") != nil {
		t.Fatal("the session outlived the read")
	}
	drv.err = errors.New("WDA error: not ready")
	if _, err := env.s.MaintenanceStatus(ctx, "mock-1", nil); err == nil || err.Error() != "WDA error: not ready" {
		t.Fatalf("status error %v", err)
	}
	drv = nil
	if _, err := env.s.MaintenanceStatus(ctx, "mock-1", nil); !errors.Is(err, errNoWDA) {
		t.Fatalf("no WebDriverAgent: %v", err)
	}
	attachErr = errors.New("developer profile not trusted")
	if _, err := env.s.MaintenanceStatus(ctx, "mock-1", up); err == nil || codeOf(t, err) != CodeDeviceError || attached.Load() != 1 {
		t.Fatalf("attach error %v", err)
	}
}

// wakingDriver is a WebDriverAgent driver that also wakes the screen, as
// WakeScreen and, unless told to skip it, at its session start.
type wakingDriver struct {
	wdaDriver
	wakes       atomic.Int32
	startWakes  atomic.Int32
	noStartWake atomic.Bool
	wakeErr     error
}

func (d *wakingDriver) WakeScreen(context.Context) error { d.wakes.Add(1); return d.wakeErr }

func (d *wakingDriver) SkipSessionStartWake() { d.noStartWake.Store(true) }

func (d *wakingDriver) EnsureSession(string) error {
	if !d.noStartWake.Load() {
		d.startWakes.Add(1)
	}
	return nil
}

// A maintenance session wakes the screen once it is up; a wake that fails
// (a passcode) still answers /status, with a *WakeError beside it.
func TestMaintenanceStatusWakes(t *testing.T) {
	env := newTestEnv(t, 0)
	base := env.s.deps.NewDriver
	drv := &wakingDriver{wdaDriver: wdaDriver{status: map[string]any{"value": map[string]any{"ready": true}}}}
	env.s.deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		d, info, cleanup, err := base(ctx, id, cfg)
		drv.Driver = d.(*mock.Driver)
		return drv, info, cleanup, err
	}
	ctx := context.Background()
	if st, err := env.s.MaintenanceStatus(ctx, "mock-1", nil); err != nil || st["value"] == nil || drv.wakes.Load() != 1 {
		t.Fatalf("status %v %v, wakes %d", st, err, drv.wakes.Load())
	}
	// Woken once: the session start skipped its own wake.
	if drv.startWakes.Load() != 0 || !drv.noStartWake.Load() {
		t.Fatalf("the maintenance attach's session start woke the phone %d times", drv.startWakes.Load())
	}
	drv.wakeErr = errors.New("device has a passcode")
	st, err := env.s.MaintenanceStatus(ctx, "mock-1", nil)
	var we *WakeError
	if !errors.As(err, &we) || !errors.Is(err, drv.wakeErr) || st["value"] == nil || drv.wakes.Load() != 2 {
		t.Fatalf("a failed wake: status %v %v, wakes %d", st, err, drv.wakes.Load())
	}
	drv.wakeErr = nil
	if env.s.getAttached("mock-1") != nil {
		t.Fatal("the session outlived the wake")
	}
	// Any other attach keeps its session start's wake.
	drv.noStartWake.Store(false)
	env.attach("mock-1")
	if drv.startWakes.Load() != 1 || drv.noStartWake.Load() {
		t.Fatalf("a lease's attach: session start wakes %d, skipped %t", drv.startWakes.Load(), drv.noStartWake.Load())
	}
}

// A maintenance session whose attach outlives its bound (ctx) wakes
// nothing: the hub has let the phone go, and the next holder's app may be
// in front. Its /status still comes back, with a *WakeError for the wake
// it left out.
func TestMaintenanceStatusPastItsBoundWakesNothing(t *testing.T) {
	env := newTestEnv(t, 0)
	base := env.s.deps.NewDriver
	drv := &wakingDriver{wdaDriver: wdaDriver{status: map[string]any{"value": map[string]any{"ready": true}}}}
	env.s.deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		d, info, cleanup, err := base(ctx, id, cfg)
		drv.Driver = d.(*mock.Driver)
		return drv, info, cleanup, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// The bound runs out as the slow attach comes up.
	st, err := env.s.MaintenanceStatus(ctx, "mock-1", cancel)
	var we *WakeError
	if !errors.As(err, &we) || !errors.Is(err, context.Canceled) || st["value"] == nil {
		t.Fatalf("past its bound: status %v %v", st, err)
	}
	if drv.wakes.Load() != 0 {
		t.Fatalf("a session past its bound woke the screen %d times", drv.wakes.Load())
	}
	if env.s.getAttached("mock-1") != nil {
		t.Fatal("the session outlived its bound")
	}
}
