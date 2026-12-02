package daemon

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// fakeLimit is a LogLimit in memory.
type fakeLimit struct{ n atomic.Int64 }

func (f *fakeLimit) MaxBytes() int64     { return f.n.Load() }
func (f *fakeLimit) SetMaxBytes(n int64) { f.n.Store(n) }

func logLimitCall(h http.Handler, method, body, principal string) (int, string) {
	req := httptest.NewRequest(method, "/v1/logs/limit", strings.NewReader(body))
	if principal != "" {
		req.Header.Set(HeaderPrincipal, principal)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code, rec.Body.String()
}

// GET and PUT /v1/logs/limit are served on the unix socket only; the front
// socket (with a principal; without one it answers 401 first), TCP and the
// mesh answer 403; a bad value is 400; maestro-d's daemon has no route.
func TestLogLimit_Routes(t *testing.T) {
	var n int32
	limit := &fakeLimit{}
	s := New(Config{Name: "loglimit", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify, LogLimit: limit}, testDeps(&n, 0))
	unix := s.Handler()

	if code, body := logLimitCall(unix, http.MethodGet, "", ""); code != 200 || !strings.Contains(body, `"maxBytes": 0`) {
		t.Fatalf("GET: %d %s", code, body)
	}
	if code, body := logLimitCall(unix, http.MethodPut, `{"maxBytes":65536}`, ""); code != 204 || body != "" || limit.MaxBytes() != 65536 {
		t.Fatalf("PUT: %d %q %d", code, body, limit.MaxBytes())
	}
	code, body := logLimitCall(unix, http.MethodGet, "", "")
	var got LogLimitBody
	if err := json.Unmarshal([]byte(body), &got); code != 200 || err != nil || got.MaxBytes != 65536 {
		t.Fatalf("GET after PUT: %d %s", code, body)
	}
	for _, bad := range []string{`{"maxBytes":-1}`, `{"maxBytes":"big"}`, `{"maxBytes":1.5}`, `{}`, `nope`, ``} {
		if code, body := logLimitCall(unix, http.MethodPut, bad, ""); code != 400 || !strings.Contains(body, "USAGE") {
			t.Fatalf("PUT %s: %d %s", bad, code, body)
		}
	}
	if limit.MaxBytes() != 65536 {
		t.Fatalf("a refused PUT changed the limit: %d", limit.MaxBytes())
	}
	if code, _ := logLimitCall(unix, http.MethodDelete, "", ""); code == 200 || code == 204 {
		t.Fatalf("DELETE: %d", code)
	}

	for name, h := range map[string]http.Handler{"front": s.FrontHandler(), "tcp": s.TCPHandler(), "mesh": s.MeshHandler()} {
		for _, method := range []string{http.MethodGet, http.MethodPut} {
			if code, body := logLimitCall(h, method, `{"maxBytes":1}`, goodPrincipal); code != 403 || !strings.Contains(body, LogLimitAdminOnly) {
				t.Fatalf("%s %s: %d %s", name, method, code, body)
			}
		}
	}
	if code, _ := logLimitCall(s.FrontHandler(), http.MethodPut, `{"maxBytes":1}`, ""); code != 401 {
		t.Fatalf("front without a principal: %d", code)
	}
	if limit.MaxBytes() != 65536 {
		t.Fatalf("another listener changed the limit: %d", limit.MaxBytes())
	}

	// A daemon without a LogLimit answers it as no route, on every listener.
	bare := New(Config{Name: "bare3", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, testDeps(&n, 0))
	for name, h := range map[string]http.Handler{"unix": bare.Handler(), "front": bare.FrontHandler()} {
		if code, body := logLimitCall(h, http.MethodPut, `{"maxBytes":1}`, goodPrincipal); code != 400 || !strings.Contains(body, NoRouteMessage(http.MethodPut, "/v1/logs/limit")) {
			t.Fatalf("bare %s: %d %s", name, code, body)
		}
	}
}

// A body that cannot be read is USAGE.
func TestLogLimit_UnreadableBody(t *testing.T) {
	if _, e := decodeLogLimit(errReader{}); e == nil || e.Code != CodeUsage {
		t.Fatalf("unreadable: %v", e)
	}
	if n, e := decodeLogLimit(strings.NewReader(`{"maxBytes":0}`)); n != 0 || e != nil {
		t.Fatalf("zero: %d %v", n, e)
	}
}

type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, errors.New("broken") }
