package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/tlspin"
)

const testPrefix = "/api/v2/test-devices"

// recorded is one request a test server saw.
type recorded struct {
	method, path string
	header       http.Header
}

type recorder struct {
	mu   sync.Mutex
	seen []recorded
}

func (r *recorder) add(req *http.Request) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.seen = append(r.seen, recorded{req.Method, req.URL.Path, req.Header.Clone()})
}

func (r *recorder) all() []recorded {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]recorded(nil), r.seen...)
}

// pinOf is the pin of a test server's certificate.
func pinOf(hs *httptest.Server) string {
	return tlspin.Of(hs.Certificate().RawSubjectPublicKeyInfo)
}

func prefixedClient(hs *httptest.Server) *Client {
	c, err := NewHTTPClientWith(hs.URL, HTTPOptions{Token: "k1", Prefix: testPrefix, Pin: pinOf(hs),
		Headers: map[string]string{"X-Mason-Cli-Version": "2.0.0", "User-Agent": "mason-cli/2.0.0"}})
	if err != nil {
		panic(err)
	}
	c.sleep = func(context.Context, time.Duration) error { return nil }
	return c
}

// Every request a prefixed client sends goes under the prefix, with the
// token and the headers: a list, a one-shot, a lease, a blob upload, the
// stream and the events.
func TestClientWith_PrefixAndHeaders(t *testing.T) {
	rec := &recorder{}
	frame := box("ftyp", 16)
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec.add(r)
		switch {
		case strings.HasSuffix(r.URL.Path, "/stream"):
			_, _ = w.Write(frame)
		case strings.HasSuffix(r.URL.Path, "/events"):
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "id: 1\nevent: device.attached\ndata: {\"seq\":1,\"type\":\"device.attached\"}\n\n")
		case r.Method == http.MethodHead:
			w.WriteHeader(http.StatusNotFound)
		case r.Method == http.MethodPut:
			fmt.Fprint(w, `{"ok":true,"complete":true}`)
		case strings.HasSuffix(r.URL.Path, "/leases"):
			fmt.Fprint(w, `{"ok":true,"lease":{"id":"L1","device":"mock-1"}}`)
		default:
			fmt.Fprint(w, `{"ok":true}`)
		}
	}))
	defer hs.Close()
	c := prefixedClient(hs)
	ctx := context.Background()
	if _, err := c.Devices(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Command(ctx, "mock-1", "tapOn", "OK", true); err != nil {
		t.Fatal(err)
	}
	if _, err := c.AcquireLease(ctx, LeaseRequest{Device: "mock-1"}); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "app.apk")
	if err := os.WriteFile(file, []byte("apk"), 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte("apk"))
	if _, err := c.UploadBlob(ctx, "mock-1", hex.EncodeToString(sum[:]), file, 3); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if _, err := c.Stream(ctx, "mock-1", StreamOptions{}, &out); err != nil || !bytes.Equal(out.Bytes(), frame) {
		t.Fatalf("stream: %v %x", err, out.Bytes())
	}
	events := 0
	_ = c.Events(ctx, "", 0, func(Event) bool { events++; return false })
	if events != 1 {
		t.Errorf("events: %d", events)
	}
	seen := rec.all()
	want := map[string]bool{
		"GET " + testPrefix + "/devices": false, "POST " + testPrefix + "/devices/mock-1/commands/tapOn": false,
		"POST " + testPrefix + "/leases": false, "PUT " + testPrefix + "/devices/mock-1/blobs/" + hex.EncodeToString(sum[:]): false,
		"GET " + testPrefix + "/devices/mock-1/stream": false, "GET " + testPrefix + "/events": false,
	}
	for _, r := range seen {
		if !strings.HasPrefix(r.path, testPrefix+"/") {
			t.Errorf("%s %s is not under the prefix", r.method, r.path)
		}
		if _, ok := want[r.method+" "+r.path]; ok {
			want[r.method+" "+r.path] = true
		}
		if r.header.Get("Authorization") != "Bearer k1" || r.header.Get("X-Mason-Cli-Version") != "2.0.0" || r.header.Get("User-Agent") != "mason-cli/2.0.0" {
			t.Errorf("%s %s headers %v", r.method, r.path, r.header)
		}
	}
	for k, ok := range want {
		if !ok {
			t.Errorf("never sent %s", k)
		}
	}
}

// Under the prefix, a DEVICE_NOT_ATTACHED answer reattaches with the
// logical device id, and the retry goes to the prefixed path of the new id.
func TestClientWith_PrefixReattach(t *testing.T) {
	rec := &recorder{}
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec.add(r)
		if strings.Contains(r.URL.Path, "/old/") {
			WriteError(w, Errorf(CodeDeviceNotAttached, "attach first"))
			return
		}
		fmt.Fprint(w, `{"ok":true}`)
	}))
	defer hs.Close()
	c := prefixedClient(hs)
	c.SetLease("old", "held")
	var got string
	c.SetReattach(func(_ context.Context, id, _ string) (string, error) { got = id; return "new", nil })
	if _, err := c.Command(context.Background(), "old", "tapOn", "OK", true); err != nil {
		t.Fatal(err)
	}
	seen := rec.all()
	if got != "old" || len(seen) != 2 || seen[1].path != testPrefix+"/devices/new/commands/tapOn" {
		t.Fatalf("recover got %q; requests %v", got, seen)
	}
}

// Under the prefix, LEASE_EXPIRED clears the device's lease, and
// LEASE_NOT_STARTED swaps to the other lease the client holds.
func TestClientWith_PrefixLeases(t *testing.T) {
	t.Run("expired", func(t *testing.T) {
		hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			WriteError(w, Errorf(CodeLeaseExpired, "the lease ended"))
		}))
		defer hs.Close()
		c := prefixedClient(hs)
		c.SetLease("mock-1", "L1")
		var told string
		c.OnLeaseExpired = func(device, lease, _ string) { told = device + "/" + lease }
		_, err := c.Command(context.Background(), "mock-1", "tapOn", "OK", true)
		if codeOf(t, err) != CodeLeaseExpired || c.LeaseOf("mock-1") != "" || told != "mock-1/L1" {
			t.Fatalf("%v; lease %q; told %q", err, c.LeaseOf("mock-1"), told)
		}
	})
	t.Run("not started", func(t *testing.T) {
		rec := &recorder{}
		hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rec.add(r)
			if r.Header.Get(HeaderLease) == "L1" {
				WriteError(w, Errorf(CodeLeaseNotStarted, "not yet"))
				return
			}
			fmt.Fprint(w, `{"ok":true}`)
		}))
		defer hs.Close()
		c := prefixedClient(hs)
		c.SetLease("mock-1", "L1")
		var asked string
		c.OtherLease = func(device, failed string) string { asked = device + "/" + failed; return "L2" }
		if _, err := c.Command(context.Background(), "mock-1", "tapOn", "OK", true); err != nil {
			t.Fatal(err)
		}
		seen := rec.all()
		if asked != "mock-1/L1" || c.LeaseOf("mock-1") != "L2" || len(seen) != 2 || seen[1].header.Get(HeaderLease) != "L2" {
			t.Fatalf("asked %q, lease %q, %d requests", asked, c.LeaseOf("mock-1"), len(seen))
		}
	})
}

// A Mason node's own refusal, {error: "<sentence>"}, is the sentence with
// the status's code; an envelope is decoded as before.
func TestClientWith_NodeRefusals(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
		code   Code
		exit   int
		msg    string
	}{
		{401, `{"error":"An API key is required"}`, CodeUsage, 2, "An API key is required"},
		{403, `{"error":"A tester may only list devices and leases"}`, CodeForbidden, 2, "A tester may only list devices and leases"},
		{404, `{"error":"Not found"}`, CodeDeviceNotFound, 4, "Not found"},
		{426, `{"error":"This node needs mason 2.1.0 or later","oldest":"2.1.0","version":"2.1.0"}`, CodeCommandFailed, 1, "This node needs mason 2.1.0 or later"},
		{502, `{"error":"The device engine is not answering"}`, CodeDaemonUnavailable, 3, "The device engine is not answering"},
		{503, `{"error":"The device engine is restarting"}`, CodeDaemonUnavailable, 3, "The device engine is restarting"},
		{404, `{"ok":false,"exitCode":4,"error":{"code":"DEVICE_NOT_FOUND","message":"no device x"}}`, CodeDeviceNotFound, 4, "no device x"},
		{500, `not json`, CodeInternal, 4, "HTTP 500: not json"},
	} {
		t.Run(fmt.Sprint(tc.status, " ", tc.msg), func(t *testing.T) {
			hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer hs.Close()
			_, err := prefixedClient(hs).Devices(context.Background(), "")
			var de *Error
			if !asDaemonErr(err, &de) || de.Code != tc.code || de.ExitCode() != tc.exit || de.Message != tc.msg {
				t.Fatalf("%v (%T)", err, err)
			}
		})
	}
	if CodeFromHTTPStatus(http.StatusBadGateway) != CodeDeviceError || CodeFromHTTPStatus(http.StatusUpgradeRequired) != CodeInternal {
		t.Error("CodeFromHTTPStatus changed")
	}
}

func asDaemonErr(err error, out **Error) bool {
	de, ok := err.(*Error)
	*out = de
	return ok
}

// The pin replaces the chain: the server's own key is accepted, another
// is refused with an error naming the origin.
func TestClientWith_Pin(t *testing.T) {
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"ok":true}`)
	}))
	defer hs.Close()
	if _, err := prefixedClient(hs).Devices(context.Background(), ""); err != nil {
		t.Fatalf("own pin: %v", err)
	}
	other := "sha256//" + strings.Repeat("A", 43) + "="
	c, err := NewHTTPClientWith(hs.URL, HTTPOptions{Prefix: testPrefix, Pin: other})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Devices(context.Background(), "")
	var de *Error
	if !asDaemonErr(err, &de) || de.Code != CodeDaemonUnavailable || !strings.Contains(de.Message, hs.URL) || !strings.Contains(de.Message, "does not match the pin") {
		t.Fatalf("another pin: %v", err)
	}
}

// A redirect is followed only on the base URL's own origin. Go would copy
// the token to the same host name over http:// on another port; the plain
// server never sees the request, and the error names the refused URL.
func TestClientWith_RedirectsStayOnTheOrigin(t *testing.T) {
	plain := &recorder{}
	ps := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		plain.add(r)
		fmt.Fprint(w, `{"ok":true,"devices":[]}`)
	}))
	defer ps.Close()
	var (
		mu       sync.Mutex
		redirect string
		auth     string
	)
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if to := redirect; to != "" && r.URL.Query().Get("moved") == "" {
			http.Redirect(w, r, to, http.StatusTemporaryRedirect)
			return
		}
		auth = r.Header.Get("Authorization")
		fmt.Fprint(w, `{"ok":true,"devices":[]}`)
	}))
	defer hs.Close()
	set := func(to string) {
		mu.Lock()
		defer mu.Unlock()
		redirect, auth = to, ""
	}
	c := prefixedClient(hs)
	ctx := context.Background()
	set(testPrefix + "/devices?moved=1")
	if _, err := c.Devices(ctx, ""); err != nil || auth != "Bearer k1" {
		t.Fatalf("same origin: %v, %q", err, auth)
	}
	away := ps.URL + testPrefix + "/devices?moved=1"
	if !strings.HasPrefix(away, "http://127.0.0.1:") || !strings.HasPrefix(hs.URL, "https://127.0.0.1:") {
		t.Fatalf("the servers do not share a host name: %s, %s", hs.URL, ps.URL)
	}
	set(away)
	_, err := c.Devices(ctx, "")
	var de *Error
	if !asDaemonErr(err, &de) || de.Code != CodeDaemonUnavailable || !strings.Contains(de.Message, "refusing a redirect to "+away+", another origin") {
		t.Fatalf("to http on the same host: %v", err)
	}
	if got := plain.all(); len(got) != 0 {
		t.Fatalf("the plain server was asked, with %q", got[0].header.Get("Authorization"))
	}
}

// A pin needs an https base URL: over http:// nothing would check it and
// the token would go out in the clear, so the client is refused, and the
// plain server is never asked.
func TestClientWith_PinNeedsHTTPS(t *testing.T) {
	rec := &recorder{}
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec.add(r)
		fmt.Fprint(w, `{"ok":true}`)
	}))
	defer hs.Close()
	pin := "sha256//" + strings.Repeat("A", 43) + "="
	for _, base := range []string{hs.URL, strings.TrimPrefix(hs.URL, "http://")} {
		c, err := NewHTTPClientWith(base, HTTPOptions{Token: "k1", Prefix: testPrefix, Pin: pin})
		var de *Error
		if c != nil || !asDaemonErr(err, &de) || de.Code != CodeUsage || !strings.Contains(de.Message, "a pin needs an https origin, not "+base) {
			t.Fatalf("%s: %v %v", base, c, err)
		}
	}
	if c, err := NewHTTPClientWith(hs.URL, HTTPOptions{Prefix: testPrefix, Pin: "nope"}); c != nil || err == nil {
		t.Fatalf("a malformed pin: %v", err)
	}
	if len(rec.all()) != 0 {
		t.Fatalf("the plain server was asked: %v", rec.all())
	}
}

// NewHTTPClient is unchanged: /v1 paths and no extra headers.
func TestClient_NoPrefixUnchanged(t *testing.T) {
	rec := &recorder{}
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec.add(r)
		fmt.Fprint(w, `{"ok":true}`)
	}))
	defer hs.Close()
	c := NewHTTPClient(hs.URL, "t", nil)
	if _, err := c.Devices(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	seen := rec.all()
	if len(seen) != 1 || seen[0].path != "/v1/devices" || seen[0].header.Get("X-Mason-Cli-Version") != "" || c.wire("/v1/x") != "/v1/x" || c.logical("/v1/x") != "/v1/x" {
		t.Fatalf("%v", seen)
	}
	p := &Client{prefix: testPrefix}
	for in, want := range map[string]string{"/v1/devices": testPrefix + "/devices", "/v1": testPrefix, "/v1?x=1": testPrefix + "?x=1", "/v10/x": "/v10/x", "/other": "/other"} {
		if got := p.wire(in); got != want {
			t.Errorf("wire(%q) = %q, want %q", in, got, want)
		}
	}
	for in, want := range map[string]string{testPrefix + "/devices/a": "/v1/devices/a", testPrefix: "/v1", "/api/v2/test-devicesx": "/api/v2/test-devicesx", "/v1/devices": "/v1/devices"} {
		if got := p.logical(in); got != want {
			t.Errorf("logical(%q) = %q, want %q", in, got, want)
		}
	}
}
