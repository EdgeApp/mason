package masonengine

// End to end: the built mason-engine rotates daemon.log at the limit masond
// sets over its admin socket, with whole lines, and refuses the limit on
// its front socket.

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestE2E_MasonEngineLogLimit(t *testing.T) {
	e := newServeE2E(t)
	e.start()
	const limit = 64 << 10
	if code, body := e.call(e.adminSocket(), "PUT", "/v1/logs/limit", "", map[string]any{"maxBytes": limit}); code != 204 {
		t.Fatalf("PUT limit: %d %v", code, body)
	}
	if code, body := e.call(e.adminSocket(), "GET", "/v1/logs/limit", "", nil); code != 200 || body["maxBytes"] != float64(limit) {
		t.Fatalf("GET limit: %d %v", code, body)
	}

	// 2,000 leases, each attached and released: every one logs its holder,
	// seq-<n>, on one line (a mock flow writes no line of its own).
	const leases = 2000
	for n := 1; n <= leases; n++ {
		code, body := e.call(e.adminSocket(), "POST", "/v1/leases", "", map[string]any{"device": "mock-1", "holder": fmt.Sprintf("seq-%d", n), "attach": map[string]any{"platform": "mock"}})
		lease, _ := body["lease"].(map[string]any)
		id, _ := lease["id"].(string)
		if code != 200 || id == "" {
			t.Fatalf("lease seq-%d: %d %v", n, code, body)
		}
		if code, body := e.call(e.adminSocket(), "DELETE", "/v1/leases/"+id, "", nil); code != 200 {
			t.Fatalf("release seq-%d: %d %v", n, code, body)
		}
	}

	// Both files within the limit, every lease line in them whole.
	log := filepath.Join(e.home(), "hub", "run", "daemon.log")
	leased := regexp.MustCompile(`^\d\d:\d\d:\d\d\.\d{6} \[INFO\] lease [0-9a-f-]+: mock-1 leased by seq-(\d+) for 8h0m0s$`)
	seen := map[string]bool{}
	for _, p := range []string{log + ".1", log} {
		st, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if st.Size() > limit {
			t.Fatalf("%s is %d bytes, past %d", p, st.Size(), limit)
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
		if !strings.HasPrefix(lines[0], "-- log rotation ") {
			t.Fatalf("%s starts with %q", p, lines[0])
		}
		for _, l := range lines {
			if !strings.Contains(l, "leased by seq-") {
				continue
			}
			m := leased.FindStringSubmatch(l)
			if m == nil || seen[m[1]] {
				t.Fatalf("%s holds a split or repeated lease line %q", p, l)
			}
			seen[m[1]] = true
		}
	}
	if len(seen) == 0 || !seen[fmt.Sprint(leases)] {
		t.Fatalf("the last lease's line is not in the log (%d lease lines kept)", len(seen))
	}

	// The front socket refuses the limit to a signed admin, and a caller
	// with no principal before any route.
	now := time.Now().Unix()
	admin := SignPrincipal(e.key, daemon.Principal{Sub: "key:1", Role: "admin", Perms: []string{"testDevices.read", "testDevices.lease", "testDevices.manage"}, Node: "scratch", IssuedAt: now, Expires: now + 60})
	if code, body := e.call(e.frontSocket(), "PUT", "/v1/logs/limit", admin, map[string]any{"maxBytes": limit}); code != 403 || !strings.Contains(fmt.Sprint(body), daemon.LogLimitAdminOnly) {
		t.Fatalf("front PUT: %d %v", code, body)
	}
	if code, _ := e.call(e.frontSocket(), "PUT", "/v1/logs/limit", "", map[string]any{"maxBytes": limit}); code != 401 {
		t.Fatalf("front PUT without a principal: %d", code)
	}
}
