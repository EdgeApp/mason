package client

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
)

// tlsServer is an httptest TLS server, with the pin of its certificate and
// a count of the requests it read.
func tlsServer(t *testing.T, h http.HandlerFunc) (*httptest.Server, string, *atomic.Int32) {
	t.Helper()
	var n atomic.Int32
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		h(w, r)
	}))
	t.Cleanup(s.Close)
	return s, PinOf(s.Certificate().RawSubjectPublicKeyInfo), &n
}

func TestPinnedRequestCarriesTheHeaders(t *testing.T) {
	var got http.Header
	var body string
	s, pin, _ := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		b := make([]byte, 64)
		n, _ := r.Body.Read(b)
		body = string(b[:n])
		fmt.Fprint(w, `{"ok":true}`)
	})
	c, err := New(s.URL, pin, "mason_v1_k.s", "2.0.0")
	if err != nil {
		t.Fatal(err)
	}
	if c.Origin() != s.URL {
		t.Errorf("Origin = %s, want %s", c.Origin(), s.URL)
	}
	res, err := c.Do(context.Background(), "POST", "/api/v2/x", []byte(`{"a":1}`), "application/json")
	if err != nil || !res.OK() || string(res.Body) != `{"ok":true}` {
		t.Fatalf("Do = %+v, %v", res, err)
	}
	want := map[string]string{
		"Authorization":       "Bearer mason_v1_k.s",
		"X-Mason-Cli-Version": "2.0.0",
		"User-Agent":          fmt.Sprintf("mason-cli/2.0.0 (%s/%s)", runtime.GOOS, runtime.GOARCH),
		"Content-Type":        "application/json",
	}
	for k, v := range want {
		if got.Get(k) != v {
			t.Errorf("%s = %q, want %q", k, got.Get(k), v)
		}
	}
	if body != `{"a":1}` {
		t.Errorf("body = %q", body)
	}
	// No key: no Authorization.
	c, _ = New(s.URL, pin, "", "2.0.0")
	if _, err := c.Do(context.Background(), "GET", "/api/v2/node", nil, ""); err != nil {
		t.Fatal(err)
	}
	if _, ok := got["Authorization"]; ok || got.Get("X-Mason-Cli-Version") != "2.0.0" {
		t.Errorf("headers without a key: %v", got)
	}
}

func TestWrongPinFailsBeforeAnyRequest(t *testing.T) {
	s, _, n := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {})
	wrong := "sha256//" + strings.Repeat("A", 43) + "="
	c, err := New(s.URL, wrong, "k", "2.0.0")
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Do(context.Background(), "GET", "/api/v2/keys", nil, "")
	if err == nil || !strings.Contains(err.Error(), s.URL) || !strings.Contains(err.Error(), "does not match the pin") {
		t.Fatalf("Do = %v", err)
	}
	if n.Load() != 0 {
		t.Errorf("the server read %d requests", n.Load())
	}
}

func TestNoPinUsesSystemTrust(t *testing.T) {
	s, _, n := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {})
	c, err := New(s.URL, "", "k", "2.0.0")
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Do(context.Background(), "GET", "/api/v2/keys", nil, "")
	if err == nil || !strings.Contains(err.Error(), "cannot reach "+s.URL) || !strings.Contains(err.Error(), "certificate") {
		t.Fatalf("Do = %v", err)
	}
	if n.Load() != 0 {
		t.Errorf("the server read %d requests", n.Load())
	}
	// Plain HTTP needs no trust at all.
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	t.Cleanup(p.Close)
	c, _ = New(p.URL, "", "", "2.0.0")
	if res, err := c.Do(context.Background(), "DELETE", "/api/v2/x", nil, ""); err != nil || res.Status != 204 || !res.OK() {
		t.Errorf("Do = %+v, %v", res, err)
	}
}

func TestErrors(t *testing.T) {
	answers := map[string]func(http.ResponseWriter){
		"/old": func(w http.ResponseWriter) {
			w.WriteHeader(426)
			fmt.Fprint(w, `{"error":"older than (1.1.0). Run mason update.","oldest":"1.1.0","version":"1.2.2"}`)
		},
		"/oldbare": func(w http.ResponseWriter) { w.WriteHeader(426) },
		"/major": func(w http.ResponseWriter) {
			w.WriteHeader(426)
			fmt.Fprint(w, `{"error":"This mason CLI (0.9.0) speaks Mason 0; this master runs 1.2.2. Run `+"`mason update`"+`.","oldest":"1.1.0","version":"1.2.2"}`)
		},
		"/denied":  func(w http.ResponseWriter) { w.WriteHeader(403); fmt.Fprint(w, `{"error":"nope"}`) },
		"/broken":  func(w http.ResponseWriter) { w.WriteHeader(500) },
		"/ok":      func(w http.ResponseWriter) { fmt.Fprint(w, `{"name":"x"}`) },
		"/notjson": func(w http.ResponseWriter) { fmt.Fprint(w, `<html>`) },
	}
	s, pin, _ := tlsServer(t, func(w http.ResponseWriter, r *http.Request) { answers[r.URL.Path](w) })
	c, _ := New(s.URL, pin, "k", "0.9.0")
	ctx := context.Background()

	_, err := c.Do(ctx, "GET", "/old", nil, "")
	var refused *VersionRefused
	if !errors.As(err, &refused) || refused.Message != "older than (1.1.0). Run mason update." || refused.Oldest != "1.1.0" || refused.Version != "1.2.2" || err.Error() != refused.Message {
		t.Errorf("426 = %#v", err)
	}
	if _, err := c.Do(ctx, "GET", "/major", nil, ""); err == nil || err.Error() != "This mason CLI (0.9.0) speaks Mason 0; this master runs 1.2.2. Run `mason update`. The oldest mason it accepts is 1.1.0." {
		t.Errorf("other major = %v", err)
	}
	if err := c.JSON(ctx, "GET", "/oldbare", nil, nil); !errors.As(err, &refused) || !strings.Contains(err.Error(), "HTTP 426. Run `mason update`") {
		t.Errorf("bare 426 = %v", err)
	}
	var se *StatusError
	if err := c.JSON(ctx, "GET", "/denied", nil, nil); !errors.As(err, &se) || err.Error() != "HTTP 403: nope" || se.Status != 403 {
		t.Errorf("403 = %v", err)
	}
	if err := c.JSON(ctx, "GET", "/broken", nil, nil); err == nil || err.Error() != "HTTP 500" {
		t.Errorf("500 = %v", err)
	}
	var out struct{ Name string }
	if err := c.JSON(ctx, "POST", "/ok", map[string]int{"a": 1}, &out); err != nil || out.Name != "x" {
		t.Errorf("ok = %+v, %v", out, err)
	}
	if err := c.JSON(ctx, "GET", "/ok", nil, nil); err != nil {
		t.Errorf("ok, no out = %v", err)
	}
	if err := c.JSON(ctx, "GET", "/notjson", nil, &out); err == nil || !strings.Contains(err.Error(), "not the JSON expected") {
		t.Errorf("not JSON = %v", err)
	}
	if err := c.JSON(ctx, "POST", "/ok", func() {}, nil); err == nil {
		t.Error("an unmarshalable body was sent")
	}
	if _, err := c.Do(ctx, "BAD METHOD", "/ok", nil, ""); err == nil {
		t.Error("a bad method was sent")
	}
}

func TestRedirectsStayOnTheOrigin(t *testing.T) {
	var plainAuth []string
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		plainAuth = append(plainAuth, r.Header.Get("Authorization"))
	}))
	defer plain.Close()
	var auth string
	s, pin, _ := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/here":
			http.Redirect(w, r, "/ok", http.StatusFound)
		case "/plain":
			// The same host name over http: Go would send the key along.
			http.Redirect(w, r, plain.URL+"/x", http.StatusFound)
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		default:
			auth = r.Header.Get("Authorization")
			fmt.Fprint(w, `{}`)
		}
	})
	c, _ := New(s.URL, pin, "k", "1.2.2")
	ctx := context.Background()
	if res, err := c.Do(ctx, "GET", "/here", nil, ""); err != nil || !res.OK() || auth != "Bearer k" {
		t.Errorf("same origin = %+v, %v, %q", res, err, auth)
	}
	if _, err := c.Do(ctx, "GET", "/plain", nil, ""); err == nil || !strings.Contains(err.Error(), "refusing a redirect to "+plain.URL+"/x, another origin") || len(plainAuth) != 0 {
		t.Errorf("to http = %v, %v", err, plainAuth)
	}
	if _, err := c.Do(ctx, "GET", "/loop", nil, ""); err == nil || !strings.Contains(err.Error(), "stopped after 10 redirects") {
		t.Errorf("loop = %v", err)
	}
}

func TestConnectionFailureNamesTheOrigin(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	origin := "https://" + l.Addr().String()
	l.Close()
	c, _ := New(origin, "", "k", "2.0.0")
	if _, err := c.Do(context.Background(), "GET", "/api/v2/node", nil, ""); err == nil || !strings.HasPrefix(err.Error(), "cannot reach "+origin+": ") {
		t.Errorf("Do = %v", err)
	}
	// The body breaks off: the error names the origin.
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "100")
		fmt.Fprint(w, "short")
	}))
	t.Cleanup(s.Close)
	c, _ = New(s.URL, "", "", "2.0.0")
	if _, err := c.Do(context.Background(), "GET", "/x", nil, ""); err == nil || !strings.Contains(err.Error(), s.URL+": reading the answer") {
		t.Errorf("short body = %v", err)
	}
}

func TestNewAndOrigin(t *testing.T) {
	for in, want := range map[string]string{
		"https://Master.Example.com:9300/":   "https://master.example.com:9300",
		"https://master.example.com:443/x?y": "https://master.example.com",
		"http://h:80":                        "http://h",
		"http://h:8080":                      "http://h:8080",
		"https://[::1]:9300/a":               "https://[::1]:9300",
		"https://127.0.0.1:19201":            "https://127.0.0.1:19201",
		"https://user@host.example":          "https://host.example",
	} {
		if got, err := Origin(in); err != nil || got != want {
			t.Errorf("Origin(%s) = %s, %v, want %s", in, got, err, want)
		}
	}
	for _, bad := range []string{"master.example.com:9300", "ftp://x", "https://", "://"} {
		if _, err := Origin(bad); err == nil {
			t.Errorf("Origin(%s) succeeded", bad)
		}
		if _, err := New(bad, "", "", "v"); err == nil {
			t.Errorf("New(%s) succeeded", bad)
		}
	}
	if _, err := New("https://x", "sha256//short", "", "v"); err == nil || !strings.Contains(err.Error(), "expected a pin like") {
		t.Errorf("bad pin = %v", err)
	}
	pin := "sha256//" + strings.Repeat("A", 43) + "="
	if CheckPin(pin) != nil {
		t.Error("a good pin was refused")
	}
	if _, err := New("http://x", pin, "", "v"); err == nil || !strings.Contains(err.Error(), "needs an https origin") {
		t.Errorf("pin over http = %v", err)
	}
}
