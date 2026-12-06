package cmds

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// reachStandIn is a master's side of the outbound reach: it checks the
// bearer, upgrades, and hands each link to the test.
type reachStandIn struct {
	*httptest.Server
	pin     string
	token   string
	mu      sync.Mutex
	bearers []string
	paths   []string
	links   chan net.Conn
	refuse  int // the status to answer instead of upgrading, when not 0
}

func newReachStandIn(t *testing.T, token string) *reachStandIn {
	t.Helper()
	r := &reachStandIn{token: token, links: make(chan net.Conn, 16)}
	r.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		bearer := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
		r.mu.Lock()
		r.bearers = append(r.bearers, bearer)
		r.paths = append(r.paths, req.URL.Path)
		refuse := r.refuse
		r.mu.Unlock()
		if refuse != 0 || bearer != r.token {
			if refuse == 0 {
				refuse = 401
			}
			w.WriteHeader(refuse)
			io.WriteString(w, "The reach token is not valid for tm-agent\n")
			return
		}
		c, err := websocket.Accept(w, req, nil)
		if err != nil {
			return
		}
		conn := websocket.NetConn(context.Background(), c, websocket.MessageBinary)
		r.links <- conn
	}))
	t.Cleanup(r.Close)
	r.pin = client.PinOf(r.Certificate().RawSubjectPublicKeyInfo)
	return r
}

func (r *reachStandIn) setRefuse(status int) {
	r.mu.Lock()
	r.refuse = status
	r.mu.Unlock()
}

func (r *reachStandIn) seen() ([]string, []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.bearers), slices.Clone(r.paths)
}

func writeReach(t *testing.T, cfg any) string {
	t.Helper()
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "reach.json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestReachConfig(t *testing.T) {
	good := map[string]string{"origin": "https://127.0.0.1:19401", "pin": "sha256//x", "id": "tm-abcdefghij", "token": "tok"}
	cfg, err := readReachConfig(writeReach(t, good))
	if err != nil || cfg.Origin != good["origin"] || cfg.ID != good["id"] || cfg.Token != "tok" || cfg.Pin != "sha256//x" {
		t.Fatalf("good: %+v %v", cfg, err)
	}
	for name, tc := range map[string]struct {
		cfg  map[string]string
		want string
	}{
		"http":     {map[string]string{"origin": "http://x", "id": "tm-a", "token": "t"}, "is not an https:// origin"},
		"no host":  {map[string]string{"origin": "https://", "id": "tm-a", "token": "t"}, "is not an https:// origin"},
		"bad id":   {map[string]string{"origin": "https://x", "id": "../x", "token": "t"}, "is not a test machine id"},
		"no token": {map[string]string{"origin": "https://x", "id": "tm-a"}, "holds no reach token"},
	} {
		if _, err := readReachConfig(writeReach(t, tc.cfg)); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := readReachConfig(filepath.Join(t.TempDir(), "none.json")); err == nil {
		t.Error("a missing file was read")
	}
	junk := filepath.Join(t.TempDir(), "junk.json")
	_ = os.WriteFile(junk, []byte("{"), 0o600)
	if _, err := readReachConfig(junk); err == nil || !strings.Contains(err.Error(), "is not a reach file") {
		t.Errorf("junk: %v", err)
	}
}

func TestMachineAgentUsage(t *testing.T) {
	for _, argv := range [][]string{
		{"machine-agent"},
		{"machine-agent", "--config"},
		{"machine-agent", "--config", "a", "--config", "b"},
		{"machine-agent", "--config", "a", "extra"},
	} {
		if _, _, err := runSSH(nil, nil, argv...); exitCode(err) != 2 {
			t.Errorf("%v: %v", argv, err)
		}
	}
	if _, _, err := runSSH(nil, nil, "machine-agent", "--config", filepath.Join(t.TempDir(), "none")); err == nil || exitCode(err) == 2 {
		t.Errorf("missing config: %v", err)
	}
	out, _, err := runSSH(nil, nil, "machine-agent", "--help")
	if err != nil || !strings.Contains(out, "mason machine-agent --config <file>") || !strings.Contains(out, "doubling to 30 s") {
		t.Errorf("help: %v %q", err, out)
	}
}

// sshdStandIn is a local listener standing in for sshd: it echoes, prefixed.
func sshdStandIn(t *testing.T) (string, *int32) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	var accepted int32
	var mu sync.Mutex
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			accepted++
			mu.Unlock()
			go func() {
				defer c.Close()
				buf := make([]byte, 4096)
				for {
					n, err := c.Read(buf)
					if err != nil {
						return
					}
					if _, err := c.Write(append([]byte("sshd:"), buf[:n]...)); err != nil {
						return
					}
				}
			}()
		}
	}()
	return l.Addr().String(), &accepted
}

func expectRead(t *testing.T, c net.Conn, want string) {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	got := make([]byte, len(want))
	if _, err := io.ReadFull(c, got); err != nil || string(got) != want {
		t.Fatalf("read %q (%v), want %q", got, err, want)
	}
}

func TestMachineAgentPipesAndRedials(t *testing.T) {
	r := newReachStandIn(t, "the-token")
	sshd, _ := sshdStandIn(t)
	var log bytes.Buffer
	var logMu sync.Mutex
	cfg := reachConfig{Origin: r.URL, Pin: r.pin, ID: "tm-agent", Token: "the-token"}
	ag := newAgent(cfg, "1.2.2", sshd, writerFunc(func(p []byte) (int, error) {
		logMu.Lock()
		defer logMu.Unlock()
		return log.Write(p)
	}))
	var sleeps []time.Duration
	var sleepMu sync.Mutex
	ag.sleep = func(ctx context.Context, d time.Duration) {
		sleepMu.Lock()
		sleeps = append(sleeps, d)
		sleepMu.Unlock()
	}
	// Each link lives 10 s on the agent's clock: past the floor.
	var clock time.Time
	ag.now = func() time.Time {
		clock = clock.Add(10 * time.Second)
		return clock
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		ag.run(ctx)
		close(done)
	}()
	// The link: pinned, with the bearer, on the machine's reach path; the
	// master speaks first and the agent connects it to sshd.
	link := <-r.links
	if _, err := link.Write([]byte("SSH-2.0-master\r\n")); err != nil {
		t.Fatal(err)
	}
	expectRead(t, link, "sshd:SSH-2.0-master\r\n")
	if _, err := link.Write([]byte("more")); err != nil {
		t.Fatal(err)
	}
	expectRead(t, link, "sshd:more")
	bearers, paths := r.seen()
	if !slices.Equal(bearers, []string{"the-token"}) || !slices.Equal(paths, []string{"/api/v2/test-machines/tm-agent/reach"}) {
		t.Errorf("bearers %v paths %v", bearers, paths)
	}
	// The master ends a link that lived past the floor: the agent dials
	// again at once, no wait.
	link.Close()
	link = <-r.links
	sleepMu.Lock()
	if len(sleeps) != 0 {
		t.Errorf("slept %v before redialling an accepted link", sleeps)
	}
	sleepMu.Unlock()
	if _, err := link.Write([]byte("again")); err != nil {
		t.Fatal(err)
	}
	expectRead(t, link, "sshd:again")
	cancel()
	<-done
	logMu.Lock()
	defer logMu.Unlock()
	if !strings.Contains(log.String(), "tm-agent is connected to "+r.URL) || !strings.Contains(log.String(), "ended; dialling again") {
		t.Errorf("log: %q", log.String())
	}
	if strings.Contains(log.String(), "the-token") {
		t.Error("the log holds the token")
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

// livedConn is an accepted link that ends on its first read, having lived
// `lived` on the agent's clock.
type livedConn struct {
	net.Conn
	pass func()
}

func (c livedConn) Read(p []byte) (int, error) {
	c.pass()
	return c.Conn.Read(p)
}

func TestMachineAgentBacksOff(t *testing.T) {
	var log bytes.Buffer
	ag := newAgent(reachConfig{Origin: "https://127.0.0.1:1", ID: "tm-agent", Token: "t"}, "1.2.2", "127.0.0.1:1", &log)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// Seven failures, a link of 10 s, two of 1 s, one of 10 s, then two
	// failures and stop: 0 is a failed dial, else the link's life.
	script := []time.Duration{0, 0, 0, 0, 0, 0, 0, 10 * time.Second, time.Second, time.Second, 10 * time.Second, 0, 0}
	var sleeps []time.Duration
	var clock time.Time
	dials := 0
	ag.now = func() time.Time { return clock }
	ag.dial = func(context.Context) (net.Conn, error) {
		if dials >= len(script) {
			cancel()
			return nil, errors.New("stopped")
		}
		lived := script[dials]
		dials++
		if lived == 0 {
			return nil, &client.UpgradeRefused{Status: 503, Body: "away"}
		}
		a, b := net.Pipe()
		b.Close()
		return livedConn{Conn: a, pass: func() { clock = clock.Add(lived) }}, nil
	}
	ag.sleep = func(_ context.Context, d time.Duration) {
		sleeps = append(sleeps, d)
		clock = clock.Add(d)
	}
	ag.run(ctx)
	// No wait after a 10 s link, which also starts the backoff over; a 1 s
	// link waits as a failed dial does.
	want := []time.Duration{1, 2, 4, 8, 16, 30, 30, 1, 2, 1, 2}
	for i := range want {
		want[i] *= time.Second
	}
	if !slices.Equal(sleeps, want) {
		t.Errorf("sleeps %v, want %v", sleeps, want)
	}
	if !strings.Contains(log.String(), "the link to https://127.0.0.1:1 ended after 1s; again in 1s") {
		t.Errorf("log: %q", log.String())
	}
}

func TestMachineAgentRefusedAndSshdDown(t *testing.T) {
	r := newReachStandIn(t, "the-token")
	r.setRefuse(410)
	var log bytes.Buffer
	ag := newAgent(reachConfig{Origin: r.URL, Pin: r.pin, ID: "tm-agent", Token: "the-token"}, "1.2.2", "127.0.0.1:1", &log)
	ctx, cancel := context.WithCancel(context.Background())
	ag.sleep = func(context.Context, time.Duration) { cancel() }
	ag.run(ctx)
	if !strings.Contains(log.String(), "refused the link: 410 The reach token") {
		t.Errorf("log: %q", log.String())
	}
	// Accepted, but sshd is not listening: the link is closed and dialled again.
	r.setRefuse(0)
	log.Reset()
	ctx, cancel = context.WithCancel(context.Background())
	ag.sleep = func(context.Context, time.Duration) {}
	done := make(chan struct{})
	go func() {
		ag.run(ctx)
		close(done)
	}()
	link := <-r.links
	_, _ = link.Write([]byte("SSH-2.0-master\r\n"))
	_ = link.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, err := link.Read(make([]byte, 1)); err == nil {
		t.Error("the link stayed open with no sshd")
	}
	<-r.links
	cancel()
	<-done
	if !strings.Contains(log.String(), "cannot reach sshd") {
		t.Errorf("log: %q", log.String())
	}
	// A wrong pin never reaches the server.
	before, _ := r.seen()
	ag = newAgent(reachConfig{Origin: r.URL, Pin: "sha256//" + strings.Repeat("A", 43) + "=", ID: "tm-agent", Token: "the-token"}, "1.2.2", "127.0.0.1:1", &log)
	log.Reset()
	ctx, cancel = context.WithCancel(context.Background())
	ag.sleep = func(context.Context, time.Duration) { cancel() }
	ag.run(ctx)
	after, _ := r.seen()
	if len(after) != len(before) || !strings.Contains(log.String(), "does not match the pin") {
		t.Errorf("wrong pin: %d → %d upgrades, log %q", len(before), len(after), log.String())
	}
}
