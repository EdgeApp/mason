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

// wakingDriver is a WebDriverAgent driver that also wakes the screen.
type wakingDriver struct {
	wdaDriver
	wakes   atomic.Int32
	wakeErr error
}

func (d *wakingDriver) WakeScreen() error { d.wakes.Add(1); return d.wakeErr }

// A maintenance session wakes the screen once it is up; a wake that fails
// (a passcode) still answers /status.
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
	drv.wakeErr = errors.New("device has a passcode")
	if st, err := env.s.MaintenanceStatus(ctx, "mock-1", nil); err != nil || st["value"] == nil || drv.wakes.Load() != 2 {
		t.Fatalf("a failed wake: status %v %v, wakes %d", st, err, drv.wakes.Load())
	}
	if env.s.getAttached("mock-1") != nil {
		t.Fatal("the session outlived the wake")
	}
}
