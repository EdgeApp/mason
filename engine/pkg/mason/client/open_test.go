package client

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestOpen(t *testing.T) {
	var storageAuth, storageAgent string
	storage := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		storageAuth, storageAgent = r.Header.Get("Authorization"), r.Header.Get("User-Agent")
		switch r.URL.Path {
		case "/plain":
			http.Redirect(w, r, "http://example.invalid/f", http.StatusFound)
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		default:
			fmt.Fprint(w, "stored bytes")
		}
	}))
	defer storage.Close()
	old := StorageTransport
	StorageTransport = storage.Client().Transport
	defer func() { StorageTransport = old }()

	var seen []string
	s, pin, _ := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.URL.Path+" "+r.Header.Get("Authorization")+" "+r.Header.Get(VersionHeader))
		switch r.URL.Path {
		case "/file":
			fmt.Fprint(w, "the bytes")
		case "/here":
			http.Redirect(w, r, "/file", http.StatusFound)
		case "/away":
			http.Redirect(w, r, storage.URL+"/f?sig=1", http.StatusFound)
		case "/plain":
			http.Redirect(w, r, "http://example.invalid/f", http.StatusFound)
		case "/away-plain":
			http.Redirect(w, r, storage.URL+"/plain", http.StatusFound)
		case "/away-loop":
			http.Redirect(w, r, storage.URL+"/loop", http.StatusFound)
		case "/broken":
			w.Header().Set("Location", "http://[::1")
			w.WriteHeader(http.StatusFound)
		case "/choices":
			w.Header().Set("Location", "http://[::1")
			w.WriteHeader(http.StatusMultipleChoices)
		case "/unmodified":
			w.Header().Set("Location", storage.URL+"/f")
			w.WriteHeader(http.StatusNotModified)
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		case "/old":
			w.WriteHeader(426)
			fmt.Fprint(w, `{"error":"Too old","oldest":"2.0.0","version":"2.1.0"}`)
		case "/old-bare":
			w.WriteHeader(426)
		default:
			w.WriteHeader(404)
			fmt.Fprint(w, `{"error":"No such build"}`)
		}
	})
	c, err := New(s.URL, pin, "k", "1.2.2")
	if err != nil {
		t.Fatal(err)
	}
	read := func(path string) (string, error) {
		res, err := c.Open(context.Background(), path)
		if err != nil {
			return "", err
		}
		defer res.Body.Close()
		b, err := io.ReadAll(res.Body)
		return string(b), err
	}
	if got, err := read("/file"); err != nil || got != "the bytes" {
		t.Errorf("/file = %q, %v", got, err)
	}
	// Same origin: followed with the key and the pin.
	seen = nil
	if got, err := read("/here"); err != nil || got != "the bytes" || len(seen) != 2 || seen[1] != "/file Bearer k 1.2.2" {
		t.Errorf("/here = %q, %v, %v", got, err, seen)
	}
	// Another origin: followed without the key, under the storage client's trust.
	if got, err := read("/away"); err != nil || got != "stored bytes" || storageAuth != "" || !strings.HasPrefix(storageAgent, "mason-cli/1.2.2") {
		t.Errorf("/away = %q, %v, Authorization %q", got, err, storageAuth)
	}
	if _, err := read("/plain"); err == nil || !strings.Contains(err.Error(), "not https") {
		t.Errorf("/plain: %v", err)
	}
	// The storage's own redirects stay https, and stop after 10.
	if _, err := read("/away-plain"); err == nil || !strings.Contains(err.Error(), "refusing a redirect to http://example.invalid/f, which is not https") {
		t.Errorf("/away-plain: %v", err)
	}
	if _, err := read("/away-loop"); err == nil || !strings.Contains(err.Error(), "stopped after 10 redirects") {
		t.Errorf("/away-loop: %v", err)
	}
	if _, err := read("/broken"); err == nil || !strings.Contains(err.Error(), "Location") {
		t.Errorf("/broken: %v", err)
	}
	// Only 301, 302, 303, 307 and 308 are redirects: a 300 with a bad
	// Location and a 304 with a good one are statuses, not followed.
	for _, c := range []struct {
		path   string
		status int
	}{{"/choices", 300}, {"/unmodified", 304}} {
		var se *StatusError
		if _, err := read(c.path); !errors.As(err, &se) || se.Status != c.status {
			t.Errorf("%s: %v", c.path, err)
		}
	}
	// A same-origin loop stops after 10 redirects.
	seen = nil
	if _, err := read("/loop"); err == nil || !strings.Contains(err.Error(), "stopped after 10 redirects") || len(seen) != 10 {
		t.Errorf("/loop: %v after %d requests", err, len(seen))
	}
	var refused *VersionRefused
	if _, err := read("/old"); !errors.As(err, &refused) || refused.Oldest != "2.0.0" {
		t.Errorf("/old: %v", err)
	}
	if _, err := read("/old-bare"); !errors.As(err, &refused) || !strings.Contains(refused.Message, "HTTP 426") {
		t.Errorf("/old-bare: %v", err)
	}
	var se *StatusError
	if _, err := read("/gone"); !errors.As(err, &se) || se.Error() != "HTTP 404: No such build" {
		t.Errorf("/gone: %v", err)
	}
	// The storage is unreachable; the node is unreachable; the pin is wrong.
	storage.Close()
	if _, err := read("/away"); err == nil || !strings.Contains(err.Error(), "cannot reach") {
		t.Errorf("storage down: %v", err)
	}
	wrong, _ := New(s.URL, "sha256//"+strings.Repeat("A", 43)+"=", "k", "1.2.2")
	if _, err := wrong.Open(context.Background(), "/file"); err == nil || !strings.Contains(err.Error(), "does not match the pin") {
		t.Errorf("wrong pin: %v", err)
	}
	down, _ := New("https://127.0.0.1:1", "", "k", "1.2.2")
	if _, err := down.Open(context.Background(), "/file"); err == nil || !strings.Contains(err.Error(), "cannot reach https://127.0.0.1:1") {
		t.Errorf("down: %v", err)
	}
	if _, err := c.Open(context.Background(), "/\x00"); err == nil {
		t.Error("a bad path")
	}
	// No key: no Authorization.
	bare, _ := New(s.URL, pin, "", "1.2.2")
	seen = nil
	if _, err := bare.Open(context.Background(), "/file"); err != nil || seen[0] != "/file  1.2.2" {
		t.Errorf("no key: %v %v", err, seen)
	}
}

// The storage hop waits at most storageHeaderTimeout for a response's
// headers, and a storage host that sends none fails the download.
func TestStorageHeaderTimeout(t *testing.T) {
	if tr, ok := StorageTransport.(*http.Transport); !ok || tr.ResponseHeaderTimeout != storageHeaderTimeout || tr.Proxy == nil {
		t.Fatalf("StorageTransport %#v", StorageTransport)
	}
	release := make(chan struct{})
	storage := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
	}))
	defer storage.Close()
	defer close(release)
	stalled := storage.Client().Transport.(*http.Transport).Clone()
	stalled.ResponseHeaderTimeout = 50 * time.Millisecond
	old := StorageTransport
	StorageTransport = stalled
	defer func() { StorageTransport = old }()
	s, pin, _ := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, storage.URL+"/f", http.StatusFound)
	})
	c, err := New(s.URL, pin, "k", "1.2.2")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Open(context.Background(), "/away"); err == nil || !strings.Contains(err.Error(), "timeout awaiting response headers") {
		t.Errorf("stalled storage: %v", err)
	}
}
