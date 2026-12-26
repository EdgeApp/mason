package client

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestSocketPathMatchesTypeScript checks both paths against what
// src/node/control.ts's controlSocketPath answered for the same inputs
// (testdata/control-socket-paths.json).
func TestSocketPathMatchesTypeScript(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "control-socket-paths.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		UID   int    `json:"uid"`
		Tmp   string `json:"tmp"`
		Cases []struct {
			Dir  string `json:"dir"`
			Path string `json:"path"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(data, &fx); err != nil {
		t.Fatal(err)
	}
	short, long := 0, 0
	for _, c := range fx.Cases {
		got := socketPath(c.Dir, func(string) int { return fx.UID }, fx.Tmp)
		if got != c.Path {
			t.Errorf("socketPath(%s) = %s, want %s", c.Dir, got, c.Path)
		}
		if strings.HasPrefix(c.Path, c.Dir) {
			short++
		} else {
			long++
		}
	}
	if short < 3 || long < 3 {
		t.Errorf("fixtures: %d short, %d long", short, long)
	}
}

func TestSocketPathOnThisComputer(t *testing.T) {
	dir := t.TempDir()
	if got := SocketPath("/var/m"); got != "/var/m/control.sock" {
		t.Errorf("SocketPath = %s", got)
	}
	long := filepath.Join(dir, strings.Repeat("d", 100))
	if err := os.Mkdir(long, 0o700); err != nil {
		t.Fatal(err)
	}
	tmp, _ := filepath.EvalSymlinks("/tmp")
	got := SocketPath(long)
	if filepath.Dir(got) != filepath.Join(tmp, "mason-control-"+strconv.Itoa(os.Getuid())) || len(filepath.Base(got)) != 29 {
		t.Errorf("SocketPath(long) = %s", got)
	}
	if ownerOf(filepath.Join(dir, "missing")) != os.Getuid() || ownerOf(dir) != os.Getuid() {
		t.Error("ownerOf")
	}
}

// fakeNode serves one data directory's control socket with handle.
func fakeNode(t *testing.T, handle func(line string, conn net.Conn)) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "mc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	dir, _ = filepath.EvalSymlinks(dir)
	l, err := net.Listen("unix", filepath.Join(dir, "control.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				line, _ := bufio.NewReader(conn).ReadString('\n')
				handle(line, conn)
			}()
		}
	}()
	return dir
}

func TestControlRoundTrip(t *testing.T) {
	var got string
	dir := fakeNode(t, func(line string, conn net.Conn) {
		got = line
		_, _ = conn.Write([]byte(`{"ok":true,"result":{"web":"https://h:9300","pin":"sha256//p"}}` + "\n"))
	})
	c, err := NewControl(dir, "2.17.0")
	if err != nil {
		t.Fatal(err)
	}
	var st struct{ Web, Pin string }
	if err := c.Request("status", nil, &st); err != nil {
		t.Fatal(err)
	}
	if got != `{"command":"status","args":{},"version":"2.17.0"}`+"\n" || st.Web != "https://h:9300" || st.Pin != "sha256//p" {
		t.Errorf("sent %q, got %+v", got, st)
	}
	if err := c.Request("runs.list", map[string]string{"branch": "b"}, nil); err != nil {
		t.Fatal(err)
	}
	if got != `{"command":"runs.list","args":{"branch":"b"},"version":"2.17.0"}`+"\n" {
		t.Errorf("sent %q", got)
	}
	if err := c.Request("x", func() {}, nil); err == nil {
		t.Error("unmarshalable args were sent")
	}
}

func TestControlAnswers(t *testing.T) {
	reply := ""
	dir := fakeNode(t, func(_ string, conn net.Conn) { _, _ = conn.Write([]byte(reply)) })
	c, _ := NewControl(dir, "2.17.0")
	for answer, want := range map[string]string{
		`{"ok":false,"error":"No such key"}`: "No such key",
		`{"ok":false}`:                       "Command failed",
		`not json`:                           "Invalid control reply",
	} {
		reply = answer
		err := c.Request("keys.revoke", nil, nil)
		if err == nil || err.Error() != want {
			t.Errorf("%s: %v, want %s", answer, err, want)
		}
	}
	reply = `{"ok":false,"error":"x"}`
	var ce *ControlError
	if err := c.Request("x", nil, nil); !errors.As(err, &ce) {
		t.Errorf("ok:false is %T", err)
	}
}

func TestControlNotRunning(t *testing.T) {
	dir := t.TempDir()
	c, _ := NewControl(dir, "2.17.0")
	err := c.Request("status", nil, nil)
	var nr *NotRunning
	if !errors.As(err, &nr) || err.Error() != "No Mason node is running at "+dir {
		t.Errorf("missing socket: %v", err)
	}
	// A socket nobody listens on.
	live := fakeNode(t, func(string, net.Conn) {})
	_ = os.Remove(filepath.Join(live, "control.sock"))
	l, err := net.Listen("unix", filepath.Join(live, "control.sock"))
	if err != nil {
		t.Fatal(err)
	}
	l.(*net.UnixListener).SetUnlinkOnClose(false)
	l.Close()
	c, _ = NewControl(live, "2.17.0")
	if err := c.Request("status", nil, nil); !errors.As(err, &nr) {
		t.Errorf("refused socket: %v", err)
	}
	// Something else at the path: an error (Linux says ECONNREFUSED, which
	// is "not running" as in control.ts; macOS says it is not a socket).
	other := t.TempDir()
	if err := os.WriteFile(filepath.Join(other, "control.sock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	c, _ = NewControl(other, "2.17.0")
	if err := c.Request("status", nil, nil); err == nil {
		t.Error("a file at the socket path answered")
	}
}

func TestControlTimesOut(t *testing.T) {
	dir := fakeNode(t, func(string, net.Conn) { time.Sleep(2 * time.Second) })
	c, _ := NewControl(dir, "2.17.0")
	c.Timeout = 100 * time.Millisecond
	start := time.Now()
	err := c.Request("status", nil, nil)
	if err == nil || !strings.Contains(err.Error(), "did not answer within 100ms") || time.Since(start) > time.Second {
		t.Errorf("slow node: %v after %v", err, time.Since(start))
	}
	if ControlTimeout != 30*time.Second {
		t.Error("the default limit")
	}
	// A zero Timeout is the default limit.
	quick := fakeNode(t, func(_ string, conn net.Conn) { _, _ = conn.Write([]byte(`{"ok":true,"result":null}`)) })
	if err := (&Control{Dir: quick}).Request("status", nil, nil); err != nil {
		t.Error(err)
	}
}

// A node on Mason 2.14 or earlier answers an unknown command with a bare
// sentence: the client names the command and both versions, the node's from
// its status.
func TestControlUnknownCommand(t *testing.T) {
	status := `{"ok":true,"result":{"version":"2.13.2"}}`
	refusal := `{"ok":false,"error":"Unknown control command"}`
	var sent []string
	dir := fakeNode(t, func(line string, conn net.Conn) {
		sent = append(sent, line)
		if strings.Contains(line, `"command":"status"`) {
			_, _ = conn.Write([]byte(status))
			return
		}
		_, _ = conn.Write([]byte(refusal))
	})
	c, _ := NewControl(dir, "2.17.0")
	ask := func(want string) {
		t.Helper()
		var ce *ControlError
		if err := c.Request("example", nil, nil); !errors.As(err, &ce) || err.Error() != want {
			t.Errorf("got %v, want %s", err, want)
		}
	}
	ask(`Unknown control command "example" (this node runs Mason 2.13.2; this mason CLI is 2.17.0)`)
	if len(sent) != 2 {
		t.Errorf("sent %q", sent)
	}
	for _, status = range []string{`{"ok":false,"error":"No"}`, `{"ok":true,"result":{"version":"banana"}}`, ``} {
		ask(`Unknown control command "example" (this mason CLI is 2.17.0)`)
	}
	sent = nil
	named := `Unknown control command "example": this master runs Mason 2.18.0; the client is mason 2.17.0`
	refusal = `{"ok":false,"error":` + strconv.Quote(named) + `}`
	ask(named)
	if len(sent) != 1 {
		t.Errorf("a refusal that names both was followed by %q", sent)
	}
}
