package masonengine

import (
	"os"
	"path/filepath"
	"testing"
)

// The engine has a browser pool unless MASON_ENGINE_DISCOVERY is mock: GET
// /v1/host/browsers answers its state at once (no probe yet: the start
// probe is held off under testhome), and the front socket may not start
// a probe. Under mock there is no pool, and both answer UNSUPPORTED.
func TestServe_BrowserPool(t *testing.T) {
	e := startEngine(t, nil, "")
	e.ready()
	a := e.admin("GET", "/v1/host/browsers", nil)
	if a.status != 200 || a.body["probe"] != nil || a.body["offered"] != float64(0) {
		t.Fatalf("admin GET: %+v", a)
	}
	if a := e.front("GET", "/v1/host/browsers", nil); a.status != 200 {
		t.Fatalf("front GET: %+v", a)
	}
	if a := e.front("POST", "/v1/host/browsers/check", nil); a.status != 403 || a.code() != "FORBIDDEN" {
		t.Fatalf("front POST: %+v", a)
	}
	if _, err := os.Stat(filepath.Join(e.opts.Home, "browser-probe.json")); !os.IsNotExist(err) {
		t.Fatalf("a probe was stored: %v", err)
	}

	m := startEngine(t, func(o *Options) { o.Discovery = "mock" }, "mock")
	m.ready()
	for _, c := range []struct{ method, path string }{{"GET", "/v1/host/browsers"}, {"POST", "/v1/host/browsers/check"}} {
		if a := m.admin(c.method, c.path, nil); a.status != 501 || a.code() != "UNSUPPORTED" {
			t.Fatalf("mock %s %s: %+v", c.method, c.path, a)
		}
	}
}
