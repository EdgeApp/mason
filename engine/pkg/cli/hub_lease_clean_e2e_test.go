package cli

// hub_lease_clean_e2e_test.go: a hub binary whose mock devices each start
// with an attachment no lease owns. A lease by id and one by selector are
// granted with the device clean, and the first command under each runs.

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestE2E_GrantDetachesStaleAttachment(t *testing.T) {
	e := newE2E(t)
	home := filepath.Join(e.cwd, "clean-home")
	writeSharedMocks(t, home, "mock-1", "mock-2")
	env := []string{daemon.EnvHome + "=" + home, "MAESTRO_D_MOCK_DEVICES=mock-1,mock-2", "MAESTRO_D_TEST_STALE_ATTACH=mock-1,mock-2,mock-7"}
	t.Cleanup(func() { e.runEnv(env, "maestro-d-hub", "stop") })
	r := e.runEnv(env, "maestro-d-hub", "start", "--name", "clean", "--listen", "127.0.0.1:0", "--no-mdns", "--token", "clean-tok", "--peer-token", "clean-peer", "--json")
	var out struct {
		Daemon daemon.Info `json:"daemon"`
	}
	if r.code != 0 || json.Unmarshal([]byte(r.stdout), &out) != nil || out.Daemon.HTTPAddr == "" {
		t.Fatalf("hub start: exit %d\n%s%s", r.code, r.stdout, r.stderr)
	}
	logPath := filepath.Join(home, "hub", "run", "daemon.log")
	t.Cleanup(func() {
		for _, line := range strings.Split(readFile(t, logPath), "\n") {
			if strings.Contains(line, "attach") {
				t.Logf("hub log: %s", line)
			}
		}
	})
	ctx := context.Background()
	client := func() *daemon.Client { return daemon.NewHTTPClient("http://"+out.Daemon.HTTPAddr, "clean-tok", nil) }
	devs, err := client().Devices(ctx, "mock")
	if err != nil || len(devs) != 2 || !devs[0].Attached || !devs[1].Attached {
		t.Fatalf("each mock starts attached: %+v %v", devs, err)
	}

	for _, tc := range []struct {
		name, device string
		req          daemon.LeaseRequest
	}{
		{"by id", "mock-1", daemon.LeaseRequest{Device: "mock-1"}},
		{"by selector", "mock-2", daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "mock"}}},
	} {
		c := client()
		tc.req.TTLSec, tc.req.Attach = 60, &daemon.AttachConfig{Platform: "mock"}
		res, err := c.AcquireLease(ctx, tc.req)
		if err != nil {
			t.Errorf("lease %s: %v", tc.name, err)
			continue
		}
		device := res.Lease.Device
		if !strings.HasPrefix(device, tc.device) {
			t.Fatalf("lease %s got %s, want %s", tc.name, device, tc.device)
		}
		c.SetLease(device, res.Lease.ID)
		cmd, err := c.Command(ctx, device, "launchApp", "com.example", true)
		if err != nil || !cmd.OK {
			t.Fatalf("the first command under the lease %s: %+v %v", tc.name, cmd, err)
		}
		t.Logf("lease %s: %s on %s, launchApp ok", tc.name, res.Lease.ID, device)
	}
	log := readFile(t, logPath)
	for _, id := range []string{"mock-1", "mock-2"} {
		if !strings.Contains(log, "detached a stale attachment on "+id) {
			t.Errorf("the hub log has no detach of %s", id)
		}
	}
}
