package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func captureCall(h http.Handler, method string) (int, CapturePermissionResult, string) {
	req := httptest.NewRequest(method, "/v1/host/capture-permission", nil)
	req.Header.Set(HeaderPrincipal, goodPrincipal)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var got CapturePermissionResult
	_ = json.Unmarshal(rec.Body.Bytes(), &got)
	return rec.Code, got, rec.Body.String()
}

// U18: GET answers the cached permission on every listener; POST primes
// on the admin socket only, and the front socket, TCP and the mesh refuse
// it as FORBIDDEN without priming.
func TestHostCapture_Routes(t *testing.T) {
	var n int32
	var reads, primes atomic.Int32
	deps := testDeps(&n, 0)
	deps.CapturePermission = func(context.Context) CapturePermission {
		reads.Add(1)
		return CapturePermission{State: CaptureNotDetermined, ScreenSharing: "ready", App: "MaestroDCapture"}
	}
	deps.PrimeCapture = func(context.Context) CapturePermission {
		primes.Add(1)
		return CapturePermission{State: CaptureWaiting, App: "MaestroDCapture"}
	}
	s := New(Config{Name: "capture", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, deps)
	listeners := map[string]http.Handler{"unix": s.Handler(), "front": s.FrontHandler(), "tcp": s.TCPHandler(), "mesh": s.MeshHandler()}
	for name, h := range listeners {
		code, got, body := captureCall(h, http.MethodGet)
		if code != 200 || !got.OK || got.State != CaptureNotDetermined || got.ScreenSharing != "ready" || got.App != "MaestroDCapture" {
			t.Fatalf("GET %s: %d %s", name, code, body)
		}
	}
	if reads.Load() != 4 || primes.Load() != 0 {
		t.Fatalf("reads %d, primes %d", reads.Load(), primes.Load())
	}
	for name, h := range listeners {
		if name == "unix" {
			continue
		}
		if code, _, body := captureCall(h, http.MethodPost); code != 403 || !strings.Contains(body, "FORBIDDEN") || !strings.Contains(body, CaptureAdminOnly) {
			t.Fatalf("POST %s: %d %s", name, code, body)
		}
	}
	if primes.Load() != 0 {
		t.Fatal("another listener primed")
	}
	if code, got, body := captureCall(s.Handler(), http.MethodPost); code != 200 || got.State != CaptureWaiting || primes.Load() != 1 {
		t.Fatalf("POST unix: %d %s", code, body)
	}
}

// U18: without the hooks (not macOS, or an engine without them) both
// answer unsupported.
func TestHostCapture_Unsupported(t *testing.T) {
	var n int32
	s := New(Config{Name: "capture2", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, testDeps(&n, 0))
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		if code, got, body := captureCall(s.Handler(), method); code != 200 || got.State != CaptureUnsupported {
			t.Fatalf("%s: %d %s", method, code, body)
		}
	}
}
