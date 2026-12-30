package wda

// InstalledRunner owns the lifecycle of an already signed
// and installed Mason WebDriverAgent. Building, signing and provisioning remain
// separate; the normal Xcode runner is unchanged.
import (
	"context"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/danielpaulus/go-ios/ios/testmanagerd"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// Device-facing seams keep lifecycle tests independent of attached hardware.
var (
	installedDevice = goios.GetDevice
	installedReady  = waitWDAReady
	installedRun    = func(ctx context.Context, bundle string, device goios.DeviceEntry, env []string) error {
		_, err := testmanagerd.RunXCUIWithBundleIdsCtx(ctx, bundle, bundle, "WebDriverAgentRunner.xctest", device, nil, env, nil, nil, testmanagerd.NewTestListener(io.Discard, io.Discard, ""))
		return err
	}
)

type InstalledRunner struct {
	*Runner
	mu          sync.Mutex
	lifetimeMu  sync.Mutex
	validated   bool
	needsTunnel bool
	bundle      string
	cancel      context.CancelFunc
	done        chan struct{}
	runErr      error
}

func NewInstalledRunner(udid, bundle string) *InstalledRunner {
	r := &InstalledRunner{Runner: NewRunner(udid, "", ""), bundle: bundle}
	r.baseURL = fmt.Sprintf("http://127.0.0.1:%d", r.port)
	return r
}

// Build validates the preinstalled-device lane; it never invokes Apple tools.
func (r *InstalledRunner) Build(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.done != nil {
		return fmt.Errorf("cannot validate a running preinstalled WDA")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if r.bundle == "" {
		return fmt.Errorf("preinstalled WDA requires its exact runner bundle ID")
	}
	device, err := installedDevice(r.deviceUDID)
	if err != nil {
		return err
	}
	values, err := goios.GetValues(device)
	if err != nil {
		return err
	}
	if err := validateInstalledDevice(values.Value); err != nil {
		return err
	}
	major, _, _ := strings.Cut(values.Value.ProductVersion, ".")
	version, err := strconv.Atoi(major)
	if err != nil {
		return fmt.Errorf("invalid iOS version: %w", err)
	}
	r.needsTunnel = version >= 17
	r.validated = true
	return nil
}

// Validate device kind, not a tested-version allowlist. go-ios selects the
// XCTest protocol for the device OS; signing and transport errors remain real
// launch failures rather than being confused with missing hardware coverage.
func validateInstalledDevice(values goios.AllValuesType) error {
	if !strings.HasPrefix(values.ProductType, "iPhone") && !strings.HasPrefix(values.ProductType, "iPad") {
		return fmt.Errorf("preinstalled WDA requires a USB iPhone or iPad")
	}
	return nil
}

func (r *InstalledRunner) IsTV() bool { return false }
func (r *InstalledRunner) Start(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.done != nil {
		return fmt.Errorf("preinstalled runner already started")
	}
	r.lifetimeMu.Lock()
	r.runCtx, r.runCancel = context.WithCancel(ctx)
	r.lifetimeMu.Unlock()
	return r.startInstalled(ctx)
}
func (r *InstalledRunner) startInstalled(ctx context.Context) error {
	if r.done != nil {
		return fmt.Errorf("preinstalled runner already started; stop it before restarting")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !r.validated {
		return fmt.Errorf("Build must validate the preinstalled device before Start")
	}
	if r.runCtx == nil {
		return fmt.Errorf("Start must establish the runner lifetime before Restart")
	}
	if err := r.runCtx.Err(); err != nil {
		return err
	}
	// A usbmux DeviceID changes when a phone is reattached.
	device, err := installedDevice(r.deviceUDID)
	if err != nil {
		return err
	}
	var closer io.Closer
	if r.needsTunnel {
		var t goIOSTunnel
		t, err = agentTunnel(r.deviceUDID)
		if err != nil {
			return fmt.Errorf("iOS 17+ requires a running go-ios tunnel: %w", err)
		}
		if err := attachInstalledTunnel(r.runCtx, &device, t); err != nil {
			return err
		}
		closer, err = tunnelForward(t, r.port)
	} else {
		// Bind only loopback and reuse the existing TCP forwarding implementation.
		closer, err = forwardTCP(r.port, func() (net.Conn, error) {
			mux, e := goios.NewUsbMuxConnectionSimple()
			if e != nil {
				return nil, e
			}
			if e = mux.Connect(device.DeviceID, r.port); e != nil {
				_ = mux.Close()
				return nil, e
			}
			return mux.ReleaseDeviceConnection().Conn(), nil
		})
	}
	if err != nil {
		return err
	}
	r.portForwardListener = closer
	runCtx, cancel := context.WithCancel(r.runCtx)
	r.cancel = cancel
	r.done = make(chan struct{})
	r.runErr = nil
	r.startID = newStartID()
	env := []string{fmt.Sprintf("USE_PORT=%d", r.port), "UPGRADE_TIMESTAMP=" + r.startID}
	done, launch := r.done, installedRun
	go func() {
		r.runErr = launch(runCtx, r.bundle, device, env)
		close(done)
	}()
	readyCtx, readyCancel := context.WithCancel(ctx)
	defer readyCancel()
	ready := make(chan error, 1)
	baseURL, startID, waitReady := r.BaseURL(), r.startID, installedReady
	go func() { ready <- waitReady(readyCtx, baseURL, startID) }()
	select {
	case err = <-ready:
	case <-r.done:
		if r.runCtx.Err() != nil {
			err = r.runCtx.Err()
		} else if r.runErr != nil {
			err = fmt.Errorf("preinstalled WDA exited before ready: %w", r.runErr)
		} else {
			err = fmt.Errorf("preinstalled WDA exited before ready without a launcher error")
		}
	case <-ctx.Done():
		err = ctx.Err()
	}
	if err != nil {
		if stopErr := r.stopInstalled(); stopErr != nil {
			return fmt.Errorf("%w; %v", err, stopErr)
		}
	}
	return err
}
func (r *InstalledRunner) stopInstalled() error {
	if r.cancel != nil {
		r.cancel()
	}
	if r.portForwardListener != nil {
		_ = r.portForwardListener.Close()
		r.portForwardListener = nil
	}
	if r.done != nil {
		select {
		case <-r.done:
			if r.runErr != nil {
				logger.Warn("preinstalled WDA exited: %v", r.runErr)
			}
			r.done = nil
			r.cancel = nil
		case <-time.After(5 * time.Second):
			return fmt.Errorf("preinstalled WDA did not stop within 5s")
		}
	}
	return nil
}
func (r *InstalledRunner) Restart(ctx context.Context) error {
	return r.restartWith(ctx, func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		if err := r.stopInstalled(); err != nil {
			return err
		}
		if r.runCtx == nil {
			return fmt.Errorf("Start must establish the runner lifetime before Restart")
		}
		return r.startInstalled(r.runCtx)
	})
}
func (r *InstalledRunner) Stop() { r.Cleanup() }
func (r *InstalledRunner) Cleanup() {
	r.lifetimeMu.Lock()
	if r.runCancel != nil {
		r.runCancel()
	}
	r.lifetimeMu.Unlock()
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.stopInstalled(); err != nil {
		logger.Warn("preinstalled WDA cleanup: %v", err)
	}
}
