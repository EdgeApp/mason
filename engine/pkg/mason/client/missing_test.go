package client

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// lacking is a node that lacks every call: it answers status and body, and
// GET /api/v2/node with node.
type lacking struct {
	status     int
	body, node string
	nodeStatus int
	reads      int
	readKey    string
}

func (l *lacking) serve(t *testing.T) (*Client, string) {
	t.Helper()
	s, pin, _ := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v2/node" {
			l.reads++
			l.readKey = r.Header.Get("Authorization")
			w.WriteHeader(l.nodeStatus)
			fmt.Fprint(w, l.node)
			return
		}
		w.WriteHeader(l.status)
		fmt.Fprint(w, l.body)
	})
	c, err := New(s.URL, pin, "the-key", "2.18.0")
	if err != nil {
		t.Fatal(err)
	}
	return c, s.URL
}

func daemonBody(msg string) string {
	return `{"ok":false,"exitCode":2,"error":{"code":"USAGE","message":"` + msg + `","details":{"a":1}}}`
}

func TestMissingCallNamesBothVersions(t *testing.T) {
	const node = `{"role":"master","version":"2.13.2"}`
	both := func(origin string) string { return " (" + origin + " runs Mason 2.13.2; this mason CLI is 2.18.0)" }
	for _, c := range []struct {
		name         string
		status       int
		body, prefix string // the message is prefix, then suffix
		suffix       func(origin string) string
		reads        int
	}{
		{"masond", 404, `{"error":"Not found"}`, "Not found", both, 1},
		{"a route", 400, daemonBody("no route for POST /v1/example"), "no route for POST /v1/example", both, 1},
		{"a command", 400, daemonBody(`unknown command 'example'`), "unknown command 'example'", both, 1},
		{"the node named", 400, daemonBody("no route for GET /v1/x (node worker runs Mason 2.13.2)"), "no route for GET /v1/x",
			func(string) string { return " (node worker runs Mason 2.13.2; this mason CLI is 2.18.0)" }, 0},
		{"both named", 400, daemonBody("no route for GET /v1/x (this node runs Mason 2.19.0; the client is mason 2.18.0)"), "no route for GET /v1/x",
			func(string) string { return " (this node runs Mason 2.19.0; the client is mason 2.18.0)" }, 0},
	} {
		l := &lacking{status: c.status, body: c.body, node: node, nodeStatus: 200}
		cl, origin := l.serve(t)
		want := c.prefix + c.suffix(origin)
		for i := 0; i < 2; i++ {
			a, err := cl.Do(context.Background(), http.MethodPost, "/api/v2/example", nil, "")
			if err != nil {
				t.Fatal(err)
			}
			if a.Status != c.status || string(a.Body) != strings.Replace(c.body, c.prefix+originalNote(c.body), want, 1) {
				t.Errorf("%s: %d %s, want %s", c.name, a.Status, a.Body, want)
			}
		}
		if l.reads != c.reads || l.readKey != "" {
			t.Errorf("%s: %d version reads, with the key %q", c.name, l.reads, l.readKey)
		}
	}
}

// originalNote is the note a test body's message already ends with.
func originalNote(body string) string {
	if i := strings.Index(body, " ("); i >= 0 {
		return body[i : strings.Index(body, `)"`)+1]
	}
	return ""
}

func TestMissingCallLeavesOtherAnswers(t *testing.T) {
	large := `{"error":"no route for ` + strings.Repeat("a", daemon.MissingBodyMax) + `"}`
	for _, c := range []struct {
		status int
		body   string
	}{
		{404, `{"error":"No run r1"}`}, {404, `Not found`}, {404, ``}, {404, `{"error":{}}`},
		{409, `{"error":"Not found"}`}, {200, `{"error":"Not found"}`}, {400, large},
	} {
		l := &lacking{status: c.status, body: c.body, nodeStatus: 200}
		cl, _ := l.serve(t)
		a, err := cl.Do(context.Background(), http.MethodGet, "/api/v2/x", nil, "")
		if err != nil || a.Status != c.status || string(a.Body) != c.body || l.reads != 0 {
			t.Errorf("%d %.60s: %v, %d reads", c.status, c.body, err, l.reads)
		}
	}
}

func TestMissingCallVersionUnread(t *testing.T) {
	for _, l := range []*lacking{
		{nodeStatus: 503, node: `{"version":"2.13.2"}`}, {nodeStatus: 200, node: `no`}, {nodeStatus: 200, node: `{"version":"banana"}`},
	} {
		l.status, l.body = 404, `{"error":"Not found"}`
		cl, _ := l.serve(t)
		for i := 0; i < 2; i++ {
			a, err := cl.Do(context.Background(), http.MethodGet, "/api/v2/x", nil, "")
			if err != nil || string(a.Body) != `{"error":"Not found (this mason CLI is 2.18.0)"}` {
				t.Errorf("%s: %v %s", l.node, err, a.Body)
			}
		}
		if l.reads != 1 {
			t.Errorf("%s: read %d times", l.node, l.reads)
		}
	}
}

// roundTripper is a transport of one function; it counts its idle closes.
type roundTripper struct {
	do     func(*http.Request) (*http.Response, error)
	closed int
}

func (f *roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f.do(r) }
func (f *roundTripper) CloseIdleConnections()                             { f.closed++ }

func answer(status int, body io.Reader) *http.Response {
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(body)}
}

func TestMissingCallTransport(t *testing.T) {
	reads, hold := 0, true
	inner := &roundTripper{}
	inner.do = func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/api/v2/node" {
			reads++
			if d, ok := r.Context().Deadline(); !ok || time.Until(d) > nodeReadLimit {
				t.Error("the version read has no 5 s limit")
			}
			if hold {
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			return answer(200, strings.NewReader(`{"version":"2.13.2"}`)), nil
		}
		return answer(404, strings.NewReader(`{"error":"Not found"}`)), nil
	}
	c := &http.Client{Transport: NameVersions("https://h:9300/", "2.18.0")(inner)}
	get := func(ctx context.Context, method string, hdr ...string) string {
		req, _ := http.NewRequestWithContext(ctx, method, "https://h:9300/x", nil)
		for i := 0; i+1 < len(hdr); i += 2 {
			req.Header.Set(hdr[i], hdr[i+1])
		}
		res, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return string(b)
	}
	// A read its own request ended is not the answer for the next.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if got := get(ctx, http.MethodGet); got != `{"error":"Not found (this mason CLI is 2.18.0)"}` {
		t.Errorf("ended: %s", got)
	}
	hold = false
	if got := get(context.Background(), http.MethodGet); got != `{"error":"Not found (https://h:9300 runs Mason 2.13.2; this mason CLI is 2.18.0)"}` || reads != 2 {
		t.Errorf("the next: %s after %d reads", got, reads)
	}
	// A refused upgrade of a released node has no body, or bare text.
	inner.do = func(*http.Request) (*http.Response, error) { return answer(404, strings.NewReader("")), nil }
	if got := get(context.Background(), http.MethodGet, "Upgrade", "websocket"); got != "Not found (https://h:9300 runs Mason 2.13.2; this mason CLI is 2.18.0)\n" {
		t.Errorf("upgrade: %q", got)
	}
	if got := get(context.Background(), http.MethodGet); got != "" {
		t.Errorf("an empty 404: %q", got)
	}
	// A body that breaks off is passed as it came, with its error.
	broken := errors.New("broke off")
	inner.do = func(*http.Request) (*http.Response, error) {
		return answer(404, io.MultiReader(bytes.NewReader([]byte("half")), brokenReader{broken})), nil
	}
	res, err := c.Get("https://h:9300/x")
	if err != nil {
		t.Fatal(err)
	}
	if b, err := io.ReadAll(res.Body); string(b) != "half" || !errors.Is(err, broken) {
		t.Errorf("broken body: %q %v", b, err)
	}
	inner.do = func(*http.Request) (*http.Response, error) { return nil, broken }
	if _, err := c.Get("https://h:9300/x"); !errors.Is(err, broken) {
		t.Errorf("a failed request: %v", err)
	}
	c.CloseIdleConnections()
	if inner.closed != 1 {
		t.Error("the inner transport's idle connections stay open")
	}
}

type brokenReader struct{ err error }

func (b brokenReader) Read([]byte) (int, error) { return 0, b.err }

func TestWorkerMissingRoute(t *testing.T) {
	const note = " (https://h runs Mason 2.13.2; this mason CLI is 2.18.0)"
	for _, x := range []struct {
		msg, note string
		ok        bool
	}{
		{"Not found", "", true},
		{"Not found" + note, note, true},
		{"This worker runs Mason 2.18.0 and has no GET /x, which mason 2.11.1 asked for. A worker serves only calls about itself; ask a master or a host.", "", true},
		{"This master runs Mason 2.18.0 and has no GET /x, which mason 2.11.1 asked for. Run `mason update`.", "", false},
		{"This host runs Mason 2.18.0 and has no GET /x, which mason 2.19.0 asked for. Update this host.", "", false},
		{"No run r1", "", false},
		{"Not found here", "", false},
	} {
		if got, ok := (&StatusError{Status: 404, Message: x.msg}).WorkerMissingRoute(); got != x.note || ok != x.ok {
			t.Errorf("%s: %q %v", x.msg, got, ok)
		}
	}
	if _, ok := (&StatusError{Status: 400, Message: "Not found"}).WorkerMissingRoute(); ok {
		t.Error("a 400 is no missing route")
	}
}

// A refused WebSocket dial names both versions.
func TestMissingUpgrade(t *testing.T) {
	s, pin, _ := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v2/node" {
			fmt.Fprint(w, `{"version":"2.13.2"}`)
			return
		}
		w.WriteHeader(404)
	})
	_, err := DialWebSocket(context.Background(), s.URL, pin, "k", "2.18.0", "/api/v2/example")
	if err == nil || !strings.Contains(err.Error(), "runs Mason 2.13.2; this mason CLI is 2.18.0") {
		t.Errorf("dial: %v", err)
	}
}

// A host answers GET /api/v2/node for itself and relays its master's
// refusals, so its version is not given as that of the node that lacks a call.
func TestMissingCallThroughAHostNamesNoWrongVersion(t *testing.T) {
	l := &lacking{status: 404, body: `{"error":"Not found"}`, node: `{"role":"host","version":"2.17.0"}`, nodeStatus: 200}
	cl, _ := l.serve(t)
	a, err := cl.Do(context.Background(), http.MethodGet, "/api/v2/example", nil, "")
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"error":"Not found (this mason CLI is 2.18.0)"}`; string(a.Body) != want {
		t.Errorf("body %s, want %s", a.Body, want)
	}
	// A host on this release names its master itself.
	l.body = `{"error":"Not found (this master runs Mason 2.17.0; mason is 2.18.0)"}`
	if a, err = cl.Do(context.Background(), http.MethodGet, "/api/v2/example", nil, ""); err != nil {
		t.Fatal(err)
	}
	if string(a.Body) != l.body {
		t.Errorf("body %s, want it unchanged", a.Body)
	}
}
