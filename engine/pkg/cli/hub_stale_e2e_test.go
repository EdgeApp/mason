package cli

// hub_stale_e2e_test.go: a hub that is stopped (SIGSTOP) while linked keeps
// its devices in the mesh listing, marked stale; it is listed fresh once it
// runs again, and unreachable once it is killed.

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestE2E_StalePeerListing(t *testing.T) {
	e := newE2E(t)
	a, b, envA, _ := startMockHubPair(t, e, "stale", []string{"mock-1"}, []string{"mock-3"})
	// A stopped process answers no "stop": let it run before the cleanup.
	t.Cleanup(func() { _ = syscall.Kill(b.PID, syscall.SIGCONT) })
	signal := func(s syscall.Signal) {
		t.Helper()
		if err := syscall.Kill(b.PID, s); err != nil {
			t.Fatal(err)
		}
	}
	client := []string{"MAESTRO_D_HUB=" + a.HTTPAddr, "MAESTRO_D_TOKEN=res-tok"}
	list := func() (res daemon.DevicesResult, peer *daemon.DeviceInfo) {
		t.Helper()
		r := e.mustOK(client, "device", "list", "--platform", "mock", "--json")
		if err := json.Unmarshal([]byte(r.stdout), &res); err != nil {
			t.Fatal(err)
		}
		if i := slices.IndexFunc(res.Devices, func(d daemon.DeviceInfo) bool { return d.ID == "mock-3@hub-b" }); i >= 0 {
			peer = &res.Devices[i]
		}
		return res, peer
	}
	fresh := func(when string) {
		t.Helper()
		var res daemon.DevicesResult
		for until := time.Now().Add(15 * time.Second); time.Now().Before(until); time.Sleep(200 * time.Millisecond) {
			var peer *daemon.DeviceInfo
			if res, peer = list(); peer != nil && !peer.Stale && len(res.Stale) == 0 && len(res.Unreachable) == 0 {
				return
			}
		}
		t.Fatalf("%s: hub-b is not listed fresh: %+v", when, res)
	}
	fresh("linked")

	signal(syscall.SIGSTOP)
	time.Sleep(3 * time.Second) // past the 2 s a peer's answer is cached
	res, peer := list()
	if peer == nil || !peer.Stale || len(res.Unreachable) != 0 || len(res.Stale) != 1 || res.Stale[0].Hub != "hub-b" || res.Stale[0].Error != "no answer within 3s" {
		t.Fatalf("a silent peer: %+v", res)
	}
	if _, err := time.Parse(time.RFC3339, res.Stale[0].ListedAt); err != nil {
		t.Fatalf("listedAt: %v", err)
	}
	r := e.mustOK(client, "device", "list", "--platform", "mock")
	if !strings.Contains(r.stdout, "mock-3@hub-b") || strings.Contains(r.stderr, "unreachable:") ||
		!regexp.MustCompile(`(?m)^stale: hub hub-b \(listed \d+s ago; no answer within 3s\)$`).MatchString(r.stderr) {
		t.Fatalf("a silent peer in text:\n%s%s", r.stdout, r.stderr)
	}

	signal(syscall.SIGCONT)
	fresh("running again")

	signal(syscall.SIGKILL)
	for until := time.Now().Add(15 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		var st daemon.HubStatusResult
		if err := json.Unmarshal([]byte(e.mustOK(envA, "maestro-d-hub", "status", "--json").stdout), &st); err != nil {
			t.Fatal(err)
		}
		if len(st.Hub.Peers) == 1 && st.Hub.Peers[0].State != "linked" {
			break
		}
		if time.Now().After(until) {
			t.Fatalf("hub-a still shows hub-b linked: %+v", st.Hub.Peers)
		}
	}
	if res, peer = list(); peer != nil || len(res.Stale) != 0 || len(res.Unreachable) != 1 || res.Unreachable[0].Hub != "hub-b" {
		t.Fatalf("a killed peer: %+v", res)
	}
}

func TestStalePeerLine(t *testing.T) {
	now := time.Date(2026, 12, 23, 10, 0, 4, 400e6, time.UTC)
	for _, tc := range []struct{ listedAt, want string }{
		{"2026-12-23T10:00:00Z", "stale: hub hub-b (listed 4s ago; slow)"},
		{"2026-12-23T10:00:30Z", "stale: hub hub-b (listed 0s ago; slow)"},
		{"soon", "stale: hub hub-b (listed at soon; slow)"},
	} {
		if got := stalePeerLine(daemon.StalePeer{Hub: "hub-b", Error: "slow", ListedAt: tc.listedAt}, now); got != tc.want {
			t.Errorf("%s: %q, want %q", tc.listedAt, got, tc.want)
		}
	}
}
