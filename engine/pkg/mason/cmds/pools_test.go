package cmds

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// vncStandIn is a master's side of mason pools vnc: the password at
// GET /api/v2/vnc/linux-local/3, and the WebSocket on that path, which
// echoes bytes.
type vncStandIn struct {
	*httptest.Server
	pin     string
	mu      sync.Mutex
	sockets []string // each upgrade's bearer
}

func newVncStandIn(t *testing.T) *vncStandIn {
	t.Helper()
	v := &vncStandIn{}
	v.Server = httptest.NewTLSServer(http.HandlerFunc(v.serve))
	t.Cleanup(v.Close)
	v.pin = client.PinOf(v.Certificate().RawSubjectPublicKeyInfo)
	return v
}

func (v *vncStandIn) serve(w http.ResponseWriter, req *http.Request) {
	machine, ok := strings.CutPrefix(req.URL.Path, "/api/v2/vnc/linux-local/")
	if !ok || (machine != "3" && machine != "refused") {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(404)
		fmt.Fprintf(w, `{"error":"No machine %s in the linux-local pool"}`, machine)
		return
	}
	if req.Header.Get("Upgrade") == "" {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"pool":"linux-local","machine":"3","name":"mason-pool-ab-linux-local-3","password":"s3cret"}`)
		return
	}
	v.mu.Lock()
	v.sockets = append(v.sockets, strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer "))
	v.mu.Unlock()
	if machine == "refused" {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(409)
		fmt.Fprint(w, "mason-x has no VNC server running\n")
		return
	}
	c, err := websocket.Accept(w, req, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	for {
		typ, data, err := c.Read(req.Context())
		if err != nil {
			return
		}
		if err := c.Write(req.Context(), typ, data); err != nil {
			return
		}
	}
}

// startPoolsVnc runs mason pools vnc until the test cancels it, and
// answers its printed lines, its stderr and its end.
func startPoolsVnc(t *testing.T, env []string, argv ...string) (*bufio.Reader, *syncBuffer, context.CancelFunc, chan error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	previous := poolsContext
	poolsContext = func() (context.Context, context.CancelFunc) { return ctx, cancel }
	t.Cleanup(func() { poolsContext = previous })
	outR, outW := io.Pipe()
	errOut := &syncBuffer{}
	app := &cli.App{Name: "mason", Commands: Commands("1.2.2"), Reader: strings.NewReader(""), Writer: outW, ErrWriter: errOut, ExitErrHandler: func(*cli.Context, error) {}}
	SetEnv(app, env)
	done := make(chan error, 1)
	go func() {
		err := app.Run(append([]string{"mason", "pools", "vnc"}, argv...))
		_ = outW.Close()
		done <- err
	}()
	t.Cleanup(cancel)
	return bufio.NewReader(outR), errOut, cancel, done
}

// syncBuffer is a bytes.Buffer safe for a writer and a reader goroutine.
type syncBuffer struct {
	mu  sync.Mutex
	buf strings.Builder
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

var vncLine = regexp.MustCompile(`^Screen sharing 3 \(mason-pool-ab-linux-local-3\) at vnc://:s3cret@127\.0\.0\.1:(\d+)\n$`)

func TestPoolsVncCarriesEachConnection(t *testing.T) {
	v := newVncStandIn(t)
	env := []string{"HOME=" + sshHomeFor(t, v.URL, v.pin)}
	lines, _, cancel, done := startPoolsVnc(t, env, "--target", "scratch", "linux-local", "3")
	first, err := lines.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	m := vncLine.FindStringSubmatch(first)
	if m == nil {
		t.Fatalf("first line %q", first)
	}
	if next, _ := lines.ReadString('\n'); next != "Open it with: open 'vnc://:s3cret@127.0.0.1:"+m[1]+"'\n" {
		t.Errorf("second line %q", next)
	}
	// Two connections, one after the other, each over its own WebSocket.
	for _, msg := range []string{"RFB 003.008\n", strings.Repeat("x", 100000)} {
		conn, err := net.Dial("tcp", "127.0.0.1:"+m[1])
		if err != nil {
			t.Fatal(err)
		}
		go func() { _, _ = conn.Write([]byte(msg)) }()
		buf := make([]byte, len(msg))
		_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
		if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != msg {
			t.Fatalf("echo: %v", err)
		}
		conn.Close()
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("vnc: %v", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("mason pools vnc did not stop when interrupted")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if !slices.Equal(v.sockets, []string{"test-key", "test-key"}) {
		t.Errorf("sockets %v", v.sockets)
	}
}

func TestPoolsVncAtAPortAndARefusal(t *testing.T) {
	v := newVncStandIn(t)
	env := []string{"HOME=" + sshHomeFor(t, v.URL, v.pin)}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	lines, errOut, cancel, done := startPoolsVnc(t, env, "--target", "scratch", "--port", fmt.Sprint(port), "linux-local", "refused")
	first, _ := lines.ReadString('\n')
	if !strings.Contains(first, fmt.Sprintf("@127.0.0.1:%d\n", port)) {
		t.Fatalf("first line %q", first)
	}
	conn, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatal(err)
	}
	// The master refused the WebSocket: the connection is closed, and why is on stderr.
	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	if n, err := conn.Read(make([]byte, 1)); n != 0 || err == nil {
		t.Errorf("read %d %v", n, err)
	}
	conn.Close()
	cancel()
	<-done
	if !strings.Contains(errOut.String(), "mason: the master refused screen sharing:") || !strings.Contains(errOut.String(), "mason-x has no VNC server running") {
		t.Errorf("stderr %q", errOut.String())
	}
}

func TestPoolsVncUsageAndErrors(t *testing.T) {
	v := newVncStandIn(t)
	env := []string{"HOME=" + sshHomeFor(t, v.URL, v.pin)}
	for _, argv := range [][]string{
		{"pools"},
		{"pools", "ssh", "a", "b"},
		{"pools", "vnc", "linux-local"},
		{"pools", "vnc", "linux-local", "3", "extra"},
		{"pools", "vnc", "--port", "0", "linux-local", "3"},
		{"pools", "vnc", "--port", "x", "linux-local", "3"},
		{"pools", "vnc", "--port", "5901", "--port", "5902", "linux-local", "3"},
	} {
		_, _, err := runSSH(env, nil, argv...)
		var ue *UsageError
		if !errors.As(err, &ue) {
			t.Errorf("%v: %v", argv, err)
		}
	}
	// A control socket has no pools.
	_, _, err := runSSH(env, nil, "pools", "vnc", "--data", t.TempDir(), "linux-local", "3")
	if err == nil || !strings.Contains(err.Error(), "needs an HTTPS target: pools are the master's") {
		t.Errorf("--data: %v", err)
	}
	// An unknown machine is the master's 404.
	_, _, err = runSSH(env, nil, "pools", "vnc", "--target", "scratch", "linux-local", "9")
	if err == nil || !strings.Contains(err.Error(), "No machine 9 in the linux-local pool") {
		t.Errorf("unknown: %v", err)
	}
}

// sshHomeFor is a HOME whose config.json names url as target scratch with key test-key.
func sshHomeFor(t *testing.T, url, pin string) string {
	t.Helper()
	home := t.TempDir()
	writeTarget(t, home, "scratch", url, pin, "test-key")
	return home
}
