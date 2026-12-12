package hubd

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

func TestPubliclyShared_ShareLocal(t *testing.T) {
	cfg := &netshape.Config{Shared: []string{"mock-1"}}
	phone := daemon.DeviceInfo{ID: "mock-2", Platform: "android"}
	listed := daemon.DeviceInfo{ID: "mock-1", Platform: "mock"}
	computer := daemon.DeviceInfo{ID: daemon.ComputerID, Platform: daemon.ComputerPlatform, Kind: daemon.ComputerKind}
	cloud := daemon.DeviceInfo{ID: "df-1", Provider: "devicefarm"}
	for _, c := range []struct {
		d                 daemon.DeviceInfo
		without, withFlag bool
	}{
		{phone, false, true},
		{listed, true, true},
		{computer, false, false},
		{cloud, true, true},
	} {
		if got := publiclyShared(cfg, c.d, false, false); got != c.without {
			t.Errorf("%s without the flag: %t", c.d.ID, got)
		}
		if got := publiclyShared(cfg, c.d, true, false); got != c.withFlag {
			t.Errorf("%s with the flag: %t", c.d.ID, got)
		}
	}
	// Configured sharing (Mason's engine) is the list, and lets the computer
	// through when the list names it; maestro-d-hub never shares it.
	withMac := &netshape.Config{Shared: []string{"mock-1", daemon.ComputerID}}
	for _, c := range []struct {
		cfg        *netshape.Config
		d          daemon.DeviceInfo
		configured bool
	}{
		{cfg, phone, false},
		{cfg, listed, true},
		{cfg, computer, false},
		{withMac, computer, true},
		{cfg, cloud, true},
	} {
		if got := publiclyShared(c.cfg, c.d, false, true); got != c.configured {
			t.Errorf("%s configured: %t", c.d.ID, got)
		}
		if got := publiclyShared(c.cfg, c.d, false, false); c.d.ID == daemon.ComputerID && got {
			t.Errorf("%s shared by maestro-d-hub", c.d.ID)
		}
	}
	// The share line in the log and refusals names the flag.
	s := &Server{cfg: daemon.Config{ShareLocal: true}}
	if s.shareList() != "every local device but the computer (--share-local)" {
		t.Fatalf("shareList: %q", s.shareList())
	}
}

// configuredEnv is a hub under configured sharing (Mason's engine) whose
// config.json is body.
func configuredEnv(t *testing.T, body string, mutate ...func(*daemon.Config)) *hubEnv {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := daemon.Config{DeviceConfig: path, ConfiguredSharing: true}
	for _, m := range mutate {
		m(&cfg)
	}
	return newHubEnv(t, cfg)
}

// rewrite replaces a hub's config.json and has the hub read it.
func (e *hubEnv) rewrite(body string) {
	e.t.Helper()
	if err := os.WriteFile(e.s.config.path, []byte(body), 0o600); err != nil {
		e.t.Fatal(err)
	}
	if _, err := e.s.config.snapshot(time.Now(), true); err != nil {
		e.t.Fatal(err)
	}
	e.s.config.waitPublished()
}

func deviceNames(devs []daemon.DeviceInfo) map[string]string {
	out := map[string]string{}
	for _, d := range devs {
		out[d.ID] = d.Name
	}
	return out
}

// Under configured sharing a remote caller sees and leases only what
// config.json lists, under its name; the unix socket sees every device
// under its discovered name. maestro-d-hub reads the same file and
// ignores the names.
func TestConfigured_SharesOnlyListedDevicesUnderTheirNames(t *testing.T) {
	const body = `{"hubDevices": [{"id": "mock-1", "name": "Bench A"}, {"id": "SIM-UP"}]}`
	env := configuredEnv(t, body)
	ctx := context.Background()
	devs, err := env.remote.Devices(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := deviceNames(devs); len(got) != 2 || got["mock-1"] != "Bench A" || got["SIM-UP"] != "Shared Phone" {
		t.Fatalf("remote listing %v", got)
	}
	if d, err := env.remote.Device(ctx, "mock-1"); err != nil || d.Name != "Bench A" {
		t.Fatalf("remote device: %+v %v", d, err)
	}
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-2"})
	wantErrCode(t, err, daemon.CodeDeviceNotFound)
	_, err = env.remote.Device(ctx, "mock-2")
	wantErrCode(t, err, daemon.CodeDeviceNotFound)
	env.lease(env.remote, daemon.LeaseRequest{Device: "mock-1", TTLSec: 60})
	all, err := env.local.Devices(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := deviceNames(all); got["mock-1"] != "Mock One" || got["mock-2"] != "Mock Two" || len(got) < 4 {
		t.Fatalf("local listing %v", got)
	}
	if env.s.shareList() != "config.json mock-1, SIM-UP" {
		t.Fatalf("shareList %q", env.s.shareList())
	}

	hub := newHubEnv(t, daemon.Config{DeviceConfig: env.s.config.path})
	devs, err = hub.remote.Devices(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := deviceNames(devs); len(got) != 2 || got["mock-1"] != "Mock One" {
		t.Fatalf("maestro-d-hub listing %v", got)
	}
}
