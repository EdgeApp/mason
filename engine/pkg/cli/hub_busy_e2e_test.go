package cli

// hub_busy_e2e_test.go: a hub whose discovery takes longer than the mesh
// waits for a peer stays listed through the other hub.

import (
	"encoding/json"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestE2E_BusyNodeListsFromInventory(t *testing.T) {
	e := newE2E(t)
	homeA, homeB := filepath.Join(e.cwd, "home-a"), filepath.Join(e.cwd, "home-b")
	writeSharedMocks(t, homeA, "mock-1")
	writeSharedMocks(t, homeB, "mock-3")
	envA := []string{daemon.EnvHome + "=" + homeA, envMockDevices + "=mock-1"}
	envB := []string{daemon.EnvHome + "=" + homeB, envMockDevices + "=mock-3", envMockDiscoveryDelay + "=5s"}
	t.Cleanup(func() {
		e.runEnv(envB, "maestro-d-hub", "stop")
		e.runEnv(envA, "maestro-d-hub", "stop")
	})
	start := func(env []string, name string, args ...string) daemon.Info {
		t.Helper()
		r := e.runEnv(env, append([]string{"maestro-d-hub", "start", "--name", name, "--listen", "127.0.0.1:0", "--no-mdns",
			"--token", "busy-tok", "--peer-token", "busy-peer", "--json"}, args...)...)
		var out struct {
			Daemon daemon.Info `json:"daemon"`
		}
		if r.code != 0 || json.Unmarshal([]byte(r.stdout), &out) != nil || out.Daemon.HTTPAddr == "" {
			t.Fatalf("hub start: exit %d\n%s%s", r.code, r.stdout, r.stderr)
		}
		return out.Daemon
	}
	a := start(envA, "hub-a")
	start(envB, "hub-b", "--peer", a.HTTPAddr)

	client := []string{daemon.EnvHome + "=" + filepath.Join(e.cwd, "home-c"), "MAESTRO_D_HUB=" + a.HTTPAddr, "MAESTRO_D_TOKEN=busy-tok"}
	list := func() (daemon.DevicesResult, time.Duration) {
		t.Helper()
		began := time.Now()
		r := e.runEnv(client, "device", "list", "--json")
		took := time.Since(began)
		var res daemon.DevicesResult
		if r.code != 0 || json.Unmarshal([]byte(r.stdout), &res) != nil {
			t.Fatalf("device list: exit %d\n%s%s", r.code, r.stdout, r.stderr)
		}
		return res, took
	}
	// hub-b's first discovery outlasts the fan-out, and fills its inventory.
	first, took := list()
	t.Logf("first listing: %v, unreachable %+v", took.Round(time.Millisecond), first.Unreachable)
	time.Sleep(6 * time.Second)
	for n := 1; n <= 3; n++ {
		res, took := list()
		listed := slices.ContainsFunc(res.Devices, func(d daemon.DeviceInfo) bool { return d.ID == "mock-3@hub-b" })
		t.Logf("listing %d: %v, mock-3@hub-b listed %v, unreachable %+v", n, took.Round(time.Millisecond), listed, res.Unreachable)
		if !listed || len(res.Unreachable) != 0 || took >= 3*time.Second {
			t.Errorf("listing %d: %v, %+v", n, took, res)
		}
		time.Sleep(time.Second)
	}
}
