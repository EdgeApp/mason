package cli

// hub_lease_scope_e2e_test.go: a lease taken from one home is renewed and
// released from another, by id and by device, through the hub's own list of
// the caller's leases.

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestE2E_HubLeaseByHub(t *testing.T) {
	e := newE2E(t)
	hubHome := filepath.Join(e.cwd, "scope-hub")
	writeSharedMocks(t, hubHome, "mock-1", "mock-2")
	env := []string{daemon.EnvHome + "=" + hubHome, "MAESTRO_D_MOCK_DEVICES=mock-1,mock-2"}
	t.Cleanup(func() { e.runEnv(env, "maestro-d-hub", "stop", "--end-leases") })
	r := e.runEnv(env, "maestro-d-hub", "start", "--name", "scope", "--listen", "127.0.0.1:0", "--no-mdns", "--token", "scope-tok", "--peer-token", "scope-peer", "--json")
	var out struct {
		Daemon daemon.Info `json:"daemon"`
	}
	if r.code != 0 || json.Unmarshal([]byte(r.stdout), &out) != nil || out.Daemon.HTTPAddr == "" {
		t.Fatalf("hub start: exit %d\n%s%s", r.code, r.stdout, r.stderr)
	}
	home := func(name string) []string {
		return []string{daemon.EnvHome + "=" + filepath.Join(e.cwd, name), "MAESTRO_D_HUB=" + out.Daemon.HTTPAddr, "MAESTRO_D_TOKEN=scope-tok"}
	}
	home1, home2 := home("home1"), home("home2")
	run := func(env []string, args ...string) result {
		t.Helper()
		r := e.runEnv(env, args...)
		t.Logf("%s $ maestro-d %s\n%s%s(exit %d)", filepath.Base(env[0]), strings.Join(args, " "), r.stdout, r.stderr, r.code)
		return r
	}
	leased := func(r result) daemon.Lease {
		t.Helper()
		var res daemon.LeaseResult
		if err := json.Unmarshal([]byte(r.stdout), &res); r.code != 0 || err != nil {
			t.Fatalf("exit %d, %v\n%s%s", r.code, err, r.stdout, r.stderr)
		}
		return res.Lease
	}
	const none = "No lease on file to release."
	end := func(l daemon.Lease) time.Time {
		t.Helper()
		at, err := time.Parse(time.RFC3339, l.ExpiresAt)
		if err != nil {
			t.Fatal(err)
		}
		return at
	}

	l := leased(run(home1, "lease", "--device", "mock-1", "--ttl", "10m", "--no-attach", "--json"))
	byID := leased(run(home2, "renew", "--lease", l.ID, "--ttl", "20m", "--json"))
	if byID.ID != l.ID || !end(byID).After(end(l)) {
		t.Errorf("renew --lease: %+v after %+v", byID, l)
	}
	byDevice := leased(run(home2, "renew", "--device", "mock-1", "--ttl", "30m", "--json"))
	if byDevice.ID != l.ID || !end(byDevice).After(end(byID)) {
		t.Errorf("renew --device: %+v after %+v", byDevice, byID)
	}
	if r := run(home2, "renew", "--lease", l.ID, "--device", "mock-1"); r.code != 2 || envelopeCode(t, r.stderr) != daemon.CodeUsage {
		t.Errorf("--lease with --device: exit %d %s", r.code, r.stderr)
	}
	if r := run(home2, "release", "--device", "mock-1"); r.code != 0 || !strings.Contains(r.stdout, l.ID) {
		t.Errorf("release --device: exit %d %s", r.code, r.stdout)
	}
	if r := run(home1, "renew", "--lease", l.ID); r.code != 5 || envelopeCode(t, r.stderr) != daemon.CodeLeaseExpired {
		t.Errorf("the lease outlived its release: exit %d %s", r.code, r.stderr)
	}

	// Another holder's lease is found only under that holder's name.
	other := leased(run(home1, "lease", "--device", "mock-2", "--holder", "other", "--no-attach", "--json"))
	if r := run(home2, "release", "--device", "mock-2"); r.code != 0 || !strings.Contains(r.stdout, none) {
		t.Errorf("another holder's: exit %d %s", r.code, r.stdout)
	}
	if r := run(home2, "release", "--device", "mock-2", "--holder", "other"); r.code != 0 || !strings.Contains(r.stdout, other.ID) {
		t.Errorf("--holder other: exit %d %s", r.code, r.stdout)
	}

	// Without a holder session --all is this home's leases alone.
	again := leased(run(home1, "lease", "--device", "mock-1", "--no-attach", "--json"))
	if r := run(home2, "release", "--all"); r.code != 0 || !strings.Contains(r.stdout, none) {
		t.Errorf("release --all: exit %d %s", r.code, r.stdout)
	}
	if kept := leased(run(home1, "renew", "--lease", again.ID, "--json")); kept.ID != again.ID {
		t.Errorf("home1's lease: %+v", kept)
	}
}
