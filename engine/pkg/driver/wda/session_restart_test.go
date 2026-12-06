package wda

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// resetServer resets the connection of the first `resets` POST /session
// requests and answers the rest with a session; other paths answer ok.
func resetServer(t *testing.T, resets int32) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var sessions atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/session" {
			if sessions.Add(1) <= resets {
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				// SO_LINGER 0 makes Close send RST: the client reads a reset.
				_ = conn.(*net.TCPConn).SetLinger(0)
				_ = conn.Close()
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"value":{"sessionId":"after-restart"},"sessionId":"after-restart"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"value":null}`)
	}))
	t.Cleanup(srv.Close)
	return srv, &sessions
}

func sessionlessDriver(baseURL string) *Driver {
	client := &Client{baseURL: baseURL, httpClient: http.DefaultClient}
	return NewDriver(client, &core.PlatformInfo{Platform: "ios", ScreenWidth: 390, ScreenHeight: 844}, "")
}

// U14: a reset on the first CreateSession restarts WDA once, repoints the
// client and succeeds, through EnsureSession and launchApp alike.
func TestCreateSession_ResetRestartsOnceAndRetries(t *testing.T) {
	logPath := loggerFile(t)
	for _, via := range []string{"EnsureSession", "launchApp"} {
		t.Run(via, func(t *testing.T) {
			old, _ := resetServer(t, 1)
			restarted, _ := resetServer(t, 0)
			d := sessionlessDriver(old.URL)
			hooks := 0
			d.SetRestartHook(func(ctx context.Context) (string, error) {
				hooks++
				if ctx == nil {
					t.Error("nil context")
				}
				return restarted.URL, nil
			})
			switch via {
			case "EnsureSession":
				if err := d.EnsureSession("com.apple.Preferences"); err != nil {
					t.Fatalf("EnsureSession: %v", err)
				}
			case "launchApp":
				if res := d.launchApp(&flow.LaunchAppStep{AppID: "com.apple.Preferences"}); !res.Success {
					t.Fatalf("launchApp: %s", res.Message)
				}
			}
			if hooks != 1 {
				t.Errorf("restart hook ran %d times, want 1", hooks)
			}
			if d.client.BaseURL() != restarted.URL {
				t.Errorf("client at %s, want %s", d.client.BaseURL(), restarted.URL)
			}
			if d.client.sessionID != "after-restart" {
				t.Errorf("session %q", d.client.sessionID)
			}
		})
	}
	data, _ := os.ReadFile(logPath)
	if strings.Count(string(data), "WDA: connection lost while starting a session; restarting WDA once") != 2 {
		t.Errorf("want two restart lines in log:\n%s", data)
	}
}

// U14: a second reset is returned, after one restart.
func TestCreateSession_SecondResetIsReturned(t *testing.T) {
	srv, sessions := resetServer(t, 2)
	d := sessionlessDriver(srv.URL)
	hooks := 0
	d.SetRestartHook(func(context.Context) (string, error) { hooks++; return srv.URL, nil })
	err := d.EnsureSession("")
	if err == nil || !isConnLost(err) {
		t.Fatalf("EnsureSession = %v, want the reset", err)
	}
	if hooks != 1 || sessions.Load() != 2 {
		t.Errorf("hooks %d, session posts %d; want 1 and 2", hooks, sessions.Load())
	}
}

// U14: a non-reset error never calls the hook.
func TestCreateSession_OtherErrorDoesNotRestart(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `{"value":{"error":"session not created","message":"nope"}}`)
	}))
	defer srv.Close()
	d := sessionlessDriver(srv.URL)
	hooks := 0
	d.SetRestartHook(func(context.Context) (string, error) { hooks++; return srv.URL, nil })
	if err := d.EnsureSession(""); err == nil {
		t.Fatal("EnsureSession succeeded")
	}
	if res := d.launchApp(&flow.LaunchAppStep{AppID: "com.example"}); res.Success {
		t.Fatal("launchApp succeeded")
	}
	if hooks != 0 {
		t.Errorf("hook ran %d times on a non-reset error", hooks)
	}
}

// U14: without a hook the reset is returned.
func TestCreateSession_NoHookReturnsReset(t *testing.T) {
	srv, sessions := resetServer(t, 1)
	d := sessionlessDriver(srv.URL)
	err := d.EnsureSession("")
	if err == nil || !isConnLost(err) {
		t.Fatalf("EnsureSession = %v, want the reset", err)
	}
	if sessions.Load() != 1 {
		t.Errorf("session posts %d, want 1", sessions.Load())
	}
}

// A hook that fails returns the reset and the restart's error.
func TestCreateSession_FailingRestartReturnsBoth(t *testing.T) {
	srv, _ := resetServer(t, 1)
	d := sessionlessDriver(srv.URL)
	d.SetRestartHook(func(context.Context) (string, error) { return "", errors.New("xcodebuild gone") })
	err := d.EnsureSession("")
	if err == nil || !isConnLost(err) || !strings.Contains(err.Error(), "xcodebuild gone") {
		t.Fatalf("EnsureSession = %v", err)
	}
	if d.client.BaseURL() != srv.URL {
		t.Errorf("client moved to %s after a failed restart", d.client.BaseURL())
	}
}

func TestIsConnReset(t *testing.T) {
	for _, c := range []struct {
		err  error
		want bool
	}{
		{&net.OpError{Op: "read", Err: os.NewSyscallError("read", syscall.ECONNRESET)}, true},
		{errors.New(`Post "http://localhost:8100/session": read tcp: connection reset by peer`), true},
		{&net.OpError{Op: "dial", Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}, true},
		{errors.New(`Post "http://[fd58::1]:8162/session": dial tcp [fd58::1]:8162: connect: connection refused`), true},
		{io.EOF, true},
		{&url.Error{Op: "Post", URL: "http://localhost:8100/session", Err: io.EOF}, true},
		{errors.New(`Post "http://localhost:8100/session": EOF`), true},
		{fmt.Errorf("read: %w", io.ErrUnexpectedEOF), true},
		{errors.New(`Post "http://localhost:8100/session": unexpected EOF`), true},
		{errors.New(`Post "http://localhost:8100/session": http: server closed idle connection`), true},
		{errors.New("session not created"), false},
		{errors.New("geofence not set"), false},
	} {
		if got := isConnLost(c.err); got != c.want {
			t.Errorf("isConnLost(%v) = %v", c.err, got)
		}
	}
}

func TestClientSetBaseURLDropsSession(t *testing.T) {
	c := &Client{baseURL: "http://a", sessionID: "s"}
	c.SetBaseURL("http://b")
	if c.BaseURL() != "http://b" || c.HasSession() {
		t.Errorf("client %s session %q", c.BaseURL(), c.sessionID)
	}
}

func TestClientClearSessionKeepsTheAddress(t *testing.T) {
	c := &Client{baseURL: "http://a", sessionID: "s"}
	c.ClearSession()
	if c.BaseURL() != "http://a" || c.HasSession() {
		t.Errorf("client %s session %q", c.BaseURL(), c.sessionID)
	}
}

// Q4: WDA gone between its readiness answer and the session start (the
// connection refused) restarts WDA once and starts the session there.
func TestCreateSession_RefusedRestartsOnceAndRetries(t *testing.T) {
	addr := freeAddr(t) // nothing listens: every request is refused
	next, sessions := resetServer(t, 0)
	d := sessionlessDriver("http://" + addr)
	hooks := 0
	d.SetRestartHook(func(context.Context) (string, error) { hooks++; return next.URL, nil })
	if err := d.EnsureSession(""); err != nil {
		t.Fatalf("EnsureSession: %v", err)
	}
	if hooks != 1 || sessions.Load() != 1 || d.client.BaseURL() != next.URL {
		t.Errorf("hooks %d, session posts %d, client at %s", hooks, sessions.Load(), d.client.BaseURL())
	}
}

// goneSessionServer is a WDA that does not know session "old": its requests
// answer 404 invalid session id. POST /session starts session "new"; it
// counts those and the requests on "new".
func goneSessionServer(t *testing.T) (*httptest.Server, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	var sessions, onNew atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/session":
			sessions.Add(1)
			_, _ = io.WriteString(w, `{"value":{"sessionId":"new"},"sessionId":"new"}`)
		case strings.HasPrefix(r.URL.Path, "/session/old/"):
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"value":{"error":"invalid session id","message":"Session does not exist"}}`)
		default:
			if strings.HasPrefix(r.URL.Path, "/session/new/") {
				onNew.Add(1)
			}
			_, _ = io.WriteString(w, `{"value":null}`)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &sessions, &onNew
}

// Q4: WDA restarted after the attach started its session, so it answers
// 404 for it; launchApp starts a new session once and launches there.
func TestLaunchApp_GoneSessionStartsANewOne(t *testing.T) {
	srv, sessions, onNew := goneSessionServer(t)
	d := sessionlessDriver(srv.URL)
	d.client.sessionID = "old"
	stop := true
	res := d.launchApp(&flow.LaunchAppStep{AppID: "com.apple.Preferences", StopApp: &stop})
	if !res.Success {
		t.Fatalf("launchApp: %s", res.Message)
	}
	if sessions.Load() != 1 || d.client.SessionID() != "new" {
		t.Errorf("session posts %d, session %q; want 1 and new", sessions.Load(), d.client.SessionID())
	}
	if onNew.Load() == 0 {
		t.Error("nothing sent on the new session")
	}
}

// Q4: a launch (with arguments, so it runs after the session starts) that
// fails on the new session too is returned; nothing loops.
func TestLaunchApp_GoneSessionTriesOnce(t *testing.T) {
	var sessions atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/session" {
			sessions.Add(1)
			_, _ = io.WriteString(w, `{"value":{"sessionId":"old"},"sessionId":"old"}`)
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `{"value":{"error":"invalid session id","message":"Session does not exist"}}`)
	}))
	defer srv.Close()
	d := sessionlessDriver(srv.URL)
	d.client.sessionID = "old"
	res := d.launchApp(&flow.LaunchAppStep{AppID: "com.apple.Preferences", Arguments: map[string]any{"k": "v"}})
	if res.Success || !isSessionGone(res.Error) {
		t.Fatalf("launchApp = %v, %v; want the gone session", res.Success, res.Error)
	}
	if sessions.Load() != 1 {
		t.Errorf("session posts %d, want 1", sessions.Load())
	}
}

// A WDA that closes the connection on POST /session without answering
// (EOF) restarts WDA once and starts the session there.
func TestCreateSession_EOFRestartsOnceAndRetries(t *testing.T) {
	var closed atomic.Int32
	gone := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		closed.Add(1)
		conn, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		_ = conn.Close() // FIN, no answer: the client reads EOF
	}))
	defer gone.Close()
	next, sessions := resetServer(t, 0)
	d := sessionlessDriver(gone.URL)
	hooks := 0
	d.SetRestartHook(func(context.Context) (string, error) { hooks++; return next.URL, nil })
	if err := d.EnsureSession(""); err != nil {
		t.Fatalf("EnsureSession: %v", err)
	}
	if hooks != 1 || sessions.Load() != 1 || d.client.BaseURL() != next.URL {
		t.Errorf("hooks %d, session posts %d, client at %s", hooks, sessions.Load(), d.client.BaseURL())
	}
}
