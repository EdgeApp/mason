package hubd

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/browsers"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
)

// U13 (EdgeApp/mason#108): a browser lease on a busy node reports a new
// fingerprint, and the probe it starts times out. The node keeps its HEVC
// browser listed, and an hevc selector is granted it. The same timeout
// taken as conclusive is the failure the issue reports: the set is
// withdrawn and the selector answers DEVICE_NOT_FOUND.
func TestBusyProbe_HEVCSelector(t *testing.T) {
	for name, inconclusive := range map[string]bool{"inconclusive": true, "conclusive": false} {
		t.Run(name, func(t *testing.T) {
			var pool *browsers.Pool
			var probes atomic.Int32
			env := newHubEnvWith(t, daemon.Config{}, func(s *Server, deps daemon.Deps) daemon.Deps {
				home := daemon.Home()
				stored, err := json.Marshal(macProbeJSON())
				if err != nil {
					t.Fatal(err)
				}
				for path, data := range map[string][]byte{
					filepath.Join(home, browsers.ProbeFile): stored,
					daemon.DeviceConfigPath(""):             []byte(`{"browsers": {"hevc": 1}}`),
				} {
					if err := os.WriteFile(path, data, 0o600); err != nil {
						t.Fatal(err)
					}
				}
				pool = browsers.New(browsers.Options{Home: home, Counts: s.BrowserCounts, Logf: t.Logf,
					Probe: func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
						probes.Add(1)
						return cdp.ProbeResult{State: cdp.ProbeFailed, Inconclusive: inconclusive,
							Error: "launch chrome: context deadline exceeded", CheckedAt: time.Now()}
					}})
				ctx, cancel := context.WithCancel(context.Background())
				t.Cleanup(func() { cancel(); pool.Close() })
				pool.Start(ctx)
				inner := deps.NewDriver
				deps.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
					d, info, cleanup, err := inner(ctx, id, cfg)
					if err == nil {
						d = &fpDriver{Driver: d, fp: "Chrome/159.0|apple|m-series|1.0"}
					}
					return d, info, cleanup, err
				}
				return s.UseBrowsers(pool, deps)
			})
			ctx := context.Background()
			sel := daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "web", Features: []string{"hevc"}}}

			first := sel
			first.Attach = &daemon.AttachConfig{Platform: "web"}
			res := env.lease(env.remote, first)
			waitFor(t, func() bool { return probes.Load() == 1 && pool.State().Probe.State != cdp.ProbeChecking })
			if _, err := env.remote.ReleaseLease(ctx, res.Lease.ID); err != nil {
				t.Fatal(err)
			}

			devs, err := env.remote.DeviceList(ctx, "web")
			if err != nil {
				t.Fatal(err)
			}
			ready := slices.ContainsFunc(devs.Devices, func(d daemon.DeviceInfo) bool { return d.ID == "browser-hevc-1" && d.Ready })
			if ready != inconclusive {
				t.Fatalf("browser-hevc-1 listed ready: %t; listing %+v", ready, devs.Devices)
			}
			got, err := env.remote.AcquireLease(ctx, sel)
			if inconclusive {
				if err != nil || got.Lease.Device != "browser-hevc-1" {
					t.Fatalf("hevc selector on the busy node: %+v, %v", got, err)
				}
				t.Logf("hevc selector granted %s", got.Lease.Device)
				return
			}
			if err == nil || codeOf(t, err) != daemon.CodeDeviceNotFound {
				t.Fatalf("hevc selector after the set was withdrawn: %+v, %v", got, err)
			}
			t.Logf("hevc selector refused: %v", err)
		})
	}
}
