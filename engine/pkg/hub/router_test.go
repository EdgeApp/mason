package hub

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestRouterConfigLocalOnly(t *testing.T) {
	a, b := twoHubs(t)
	path := "/v1/config/devices/b1@hub-b"
	for _, token := range []string{testToken, testPeerToken, ""} {
		status, data := a.do(t, http.MethodPut, path, `{}`, "Authorization", "Bearer "+token)
		if status != http.StatusForbidden || codeIn(data) != daemon.CodeForbidden {
			t.Fatalf("TCP config write: %d %s", status, data)
		}
	}
	// A peer submitting an inbound request reaches the same TCP guard.
	resp := httptest.NewRecorder()
	a.mesh.serveForwarded(resp, httptest.NewRequest(http.MethodGet, "/v1/config/devices", nil), "hub-b")
	if resp.Code != http.StatusForbidden || codeIn(resp.Body.Bytes()) != daemon.CodeForbidden {
		t.Fatalf("peer config read: %d %s", resp.Code, resp.Body)
	}

	a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != path {
			return false
		}
		w.WriteHeader(http.StatusNoContent)
		return true
	})
	resp = httptest.NewRecorder()
	a.mesh.unixRouter.Load().ServeHTTP(resp, httptest.NewRequest(http.MethodPut, path, strings.NewReader("{}")))
	if resp.Code != http.StatusNoContent || a.count("PUT "+path) != 1 || b.count("PUT "+path) != 0 || b.logged("forwarded by hub-a: PUT /v1/config") != 0 {
		t.Fatalf("config write routed to wrong handler: HTTP %d", resp.Code)
	}
}

func TestPeerListsAddedConfigDevice(t *testing.T) {
	a, b := twoHubs(t, withShare(t, "b1"))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	client := a.client()
	hasB2 := func() bool {
		t.Helper()
		devices, err := client.Devices(ctx, "mock")
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(devices, func(d daemon.DeviceInfo) bool { return d.ID == "b2@hub-b" })
	}
	if hasB2() {
		t.Fatal("b2 was shared before PUT")
	}
	resp := httptest.NewRecorder()
	b.mesh.unixRouter.Load().ServeHTTP(resp, httptest.NewRequest("PUT", "/v1/config/devices/b2", strings.NewReader(`{"description":"bench"}`)))
	if resp.Code != http.StatusCreated {
		t.Fatalf("local PUT: %d %s", resp.Code, resp.Body)
	}
	// The cached answer, taken before the PUT, expires within CacheFor;
	// the next list then asks B afresh, which takes at most FanoutTimeout.
	wait := a.mesh.cfg.CacheFor + a.mesh.cfg.FanoutTimeout
	for deadline := time.Now().Add(wait); !hasB2(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("peer did not list b2 after its cached response expired")
		}
	}
}

// A10: a lease request holds at most 64 KiB of init script source, whichever
// way it names its device; one over is refused before it is stored or sent.
func TestLeaseRequestScriptLimit(t *testing.T) {
	journal := &testSelectorJournal{}
	owner, entry := twoHubs(t, func(c *Config, _ *daemon.Config) { c.SelectorJournal = journal })
	body := func(target string, size int) string {
		half := strings.Repeat("é", size/4)
		rest := strings.Repeat("\n", size-len(half))
		return string(mustJSON(map[string]any{"ttlSec": 60, "attach": map[string]any{"platform": "mock", "extra": map[string]any{"initScripts": []any{
			map[string]any{"name": "a", "source": half}, "blob:sha256:x/b.js", map[string]any{"source": rest},
		}}}, target: map[string]any{"device": any("a1"), "select": map[string]any{"platform": "mock", "hub": "hub-a"}}[target]}))
	}
	for _, target := range []string{"device", "select"} {
		var reached atomic.Int32
		owner.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method != http.MethodPost || r.URL.Path != "/v1/leases" {
				return false
			}
			reached.Add(1)
			mockSelectorGrant(w)
			return true
		})
		_ = journal.FinishSelectorAttempt("", nil)
		code, data := entry.do(t, http.MethodPost, "/v1/leases", body(target, 64<<10+1), daemon.HeaderRequestID, "over-"+target)
		var env daemon.Envelope
		if err := json.Unmarshal(data, &env); err != nil || code != http.StatusBadRequest || env.Error == nil || env.Error.Code != daemon.CodeUsage ||
			env.Error.Details["field"] != "attach.extra.initScripts" || !strings.Contains(env.Error.Message, "/attach") {
			t.Errorf("%s: %d %s", target, code, data)
		}
		if replay, pending, _ := journal.SelectorOutcome(""); reached.Load() != 0 || replay != nil || pending != nil {
			t.Errorf("%s: a refused request was stored or sent on", target)
		}
		if code, data := entry.do(t, http.MethodPost, "/v1/leases", body(target, 64<<10), daemon.HeaderRequestID, "fits-"+target); code != http.StatusOK || reached.Load() != 1 {
			t.Errorf("%s with 64 KiB: %d %s", target, code, data)
		}
	}
	// What is no list of scripts is left to the attach's own check.
	for _, other := range []string{"[" + strings.Repeat(" ", 64<<10) + "]", `{"attach": {"extra": {"initScripts": "` + strings.Repeat("x", 64<<10) + `"}}}`} {
		if e := checkLeaseScripts([]byte(other)); e != nil {
			t.Error(e)
		}
	}
}
