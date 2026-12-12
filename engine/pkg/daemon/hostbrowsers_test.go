package daemon

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// fakeBrowserPool answers from fixed state; checking is what a probe in
// progress shows. A State never waits on it.
type fakeBrowserPool struct {
	mu       sync.Mutex
	checks   int
	observed []string
	checking bool
}

func (f *fakeBrowserPool) state() BrowsersState {
	st := BrowsersState{
		Probe: &BrowserProbe{State: "ok", Browser: "Chrome/158.0", GPU: true, VideoDecode: true, HEVC: true,
			Binary: "/scratch/engine-home/chrome", Fingerprint: "fp-1", Error: "a video check at /scratch/engine-home/chrome timed out"},
		Supported: []string{"generic", "gpu", "videoDecode", "hevc"},
		Counts:    netshape.Browsers{GPU: 2},
		Offered:   2,
	}
	if f.checking {
		st.Probe.State = "checking"
	}
	return st
}

func (f *fakeBrowserPool) State() BrowsersState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.state()
}

func (f *fakeBrowserPool) Check() BrowsersState {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.checks++
	f.checking = true
	return f.state()
}

func (f *fakeBrowserPool) Observe(fp string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.observed = append(f.observed, fp)
}

func browsersCall(h http.Handler, method, path string) (int, BrowsersResult, string) {
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set(HeaderPrincipal, goodPrincipal)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var got BrowsersResult
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	return rec.Code, got, rec.Body.String()
}

// U9: GET answers the pool's state on every listener, at once, during a
// probe too; POST starts a check on the admin socket only, and the front
// socket, TCP and the mesh refuse it as FORBIDDEN without starting one.
func TestHostBrowsers_Routes(t *testing.T) {
	var n int32
	pool := &fakeBrowserPool{}
	deps := testDeps(&n, 0)
	deps.Browsers = pool
	s := New(Config{Name: "browsers", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, deps)
	listeners := map[string]http.Handler{"unix": s.Handler(), "front": s.FrontHandler(), "tcp": s.TCPHandler(), "mesh": s.MeshHandler()}
	for name, h := range listeners {
		code, got, body := browsersCall(h, http.MethodGet, "/v1/host/browsers")
		if code != 200 || !got.OK || got.Probe == nil || got.Probe.State != "ok" || !got.Probe.HEVC || got.Offered != 2 || got.Counts.GPU != 2 || len(got.Supported) != 4 {
			t.Fatalf("GET %s: %d %s", name, code, body)
		}
		// The browser's host path, its fingerprint and the probe's raw
		// error go to the admin socket only.
		p := got.Probe
		if name == "unix" {
			if p.Binary == "" || p.Fingerprint == "" || !strings.Contains(p.Error, "/scratch/") {
				t.Fatalf("GET unix lost the probe's details: %s", body)
			}
		} else if p.Binary != "" || p.Fingerprint != "" || p.Error != ProbeFailed || strings.Contains(body, "/scratch/") {
			t.Fatalf("GET %s answered the probe's host details: %s", name, body)
		}
	}
	for name, h := range listeners {
		if name == "unix" {
			continue
		}
		if code, _, body := browsersCall(h, http.MethodPost, "/v1/host/browsers/check"); code != 403 || !strings.Contains(body, "FORBIDDEN") || !strings.Contains(body, BrowsersAdminOnly) {
			t.Fatalf("POST %s: %d %s", name, code, body)
		}
	}
	if pool.checks != 0 {
		t.Fatal("another listener started a check")
	}
	if code, got, body := browsersCall(s.Handler(), http.MethodPost, "/v1/host/browsers/check"); code != 200 || got.Probe.State != "checking" || pool.checks != 1 {
		t.Fatalf("POST unix: %d %s", code, body)
	}
	if code, got, body := browsersCall(s.FrontHandler(), http.MethodGet, "/v1/host/browsers"); code != 200 || got.Probe.State != "checking" || !got.Probe.GPU {
		t.Fatalf("GET during the check: %d %s", code, body)
	}
}

// U9: without a pool (a plain daemon) both answer UNSUPPORTED.
func TestHostBrowsers_NoPool(t *testing.T) {
	var n int32
	s := New(Config{Name: "browsers2", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, testDeps(&n, 0))
	for _, c := range []struct{ method, path string }{{http.MethodGet, "/v1/host/browsers"}, {http.MethodPost, "/v1/host/browsers/check"}} {
		if code, _, body := browsersCall(s.Handler(), c.method, c.path); code != http.StatusNotImplemented || !strings.Contains(body, string(CodeUnsupported)) {
			t.Fatalf("%s %s: %d %s", c.method, c.path, code, body)
		}
	}
}

// An empty supported list is [], never null.
func TestHostBrowsers_EmptySupported(t *testing.T) {
	var n int32
	deps := testDeps(&n, 0)
	deps.Browsers = emptyPool{}
	s := New(Config{Name: "browsers3", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, deps)
	code, _, body := browsersCall(s.Handler(), http.MethodGet, "/v1/host/browsers")
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &raw); code != 200 || err != nil || string(raw["supported"]) != "[]" || string(raw["probe"]) != "null" {
		t.Fatalf("GET: %d %s", code, body)
	}
}

type emptyPool struct{}

func (emptyPool) State() BrowsersState { return BrowsersState{} }
func (emptyPool) Check() BrowsersState { return BrowsersState{} }
func (emptyPool) Observe(string)       {}
