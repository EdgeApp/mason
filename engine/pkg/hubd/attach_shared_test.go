package hubd

import (
	"context"
	"maps"
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// A hub tells the driver which Android devices it shares: one that is only plugged
// into its machine is not, though a local caller may attach it there.
func TestAttach_MarksSharedDevices(t *testing.T) {
	marked := map[string]bool{}
	env := newHubEnvWith(t, daemon.Config{}, func(_ *Server, deps daemon.Deps) daemon.Deps {
		newDriver := deps.NewDriver
		deps.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			marked[id] = cfg.Shared
			return newDriver(ctx, id, cfg)
		}
		return deps
	})
	daemontest.WriteDevices(t, daemon.DeviceConfigPath(""), "mock-1", "SIM-UP")
	attach := func(c *daemon.Client, id, platform string) {
		t.Helper()
		env.lease(c, daemon.LeaseRequest{Device: id})
		if _, err := c.Attach(t.Context(), id, daemon.AttachConfig{Platform: platform}); err != nil {
			t.Fatal(err)
		}
	}
	attach(env.remote, "mock-1", "Android") // in any case, as the driver takes it
	attach(env.local, "mock-2", "android")
	attach(env.local, "SIM-UP", "ios")
	if want := map[string]bool{"mock-1": true, "mock-2": false, "SIM-UP": false}; !maps.Equal(marked, want) {
		t.Errorf("marked as shared: %v, want %v", marked, want)
	}
}
