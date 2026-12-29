package client

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/holder"
)

// Every kind of request names the holder session the CLI runs under, and
// carries no such header under none. A malformed one stops it unsent.
func TestRequestsCarryTheHolderSession(t *testing.T) {
	old := currentHolder
	t.Cleanup(func() { currentHolder = old })
	var got []http.Header
	s, pin, n := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.Header.Clone())
		if r.URL.Path == "/ws" {
			w.WriteHeader(http.StatusForbidden)
		}
	})
	c, err := New(s.URL, pin, "k", "2.0.0")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	send := func() []error {
		_, e1 := c.Do(ctx, "GET", "/x", nil, "")
		res, e2 := c.Open(ctx, "/file")
		if e2 == nil {
			res.Body.Close()
		}
		_, e3 := DialWebSocket(ctx, s.URL, pin, "k", "2.0.0", "/ws")
		return []error{e1, e2, e3}
	}
	const id = "hs_aaaaaaaaaaaaaaaaaaaaaaaaaa"
	for _, want := range []string{id, ""} {
		got = nil
		currentHolder = func() (string, error) { return want, nil }
		if errs := send(); errs[0] != nil || errs[1] != nil {
			t.Fatal(errs)
		}
		if len(got) != 3 {
			t.Fatalf("%d requests", len(got))
		}
		for i, h := range got {
			if _, sent := h[holder.Header]; h.Get(holder.Header) != want || sent != (want != "") || h.Get("Authorization") != "Bearer k" || h.Get(VersionHeader) != "2.0.0" {
				t.Errorf("request %d under %q: %v", i, want, h)
			}
		}
	}
	before := n.Load()
	currentHolder = func() (string, error) { return "", daemon.Errorf(daemon.CodeUsage, "MASON_HOLDER is malformed") }
	for i, err := range send() {
		if err == nil || !strings.Contains(err.Error(), "MASON_HOLDER") {
			t.Errorf("request %d: %v", i, err)
		}
	}
	if n.Load() != before {
		t.Error("a request was sent")
	}
}
