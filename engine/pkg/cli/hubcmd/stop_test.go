package hubcmd

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// fakeHub serves h on a unix socket and records it, with pid, as this
// home's running hub.
func fakeHub(t *testing.T, pid int, h http.HandlerFunc) {
	t.Helper()
	t.Setenv(daemon.EnvHome, t.TempDir())
	dir, err := os.MkdirTemp("", "hs-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	if err := os.MkdirAll(daemon.HubRunDir(), 0700); err != nil {
		t.Fatal(err)
	}
	if err := daemon.WriteInfo(&daemon.Info{Name: "hub", RunDir: daemon.HubRunDir(), SocketPath: path, PID: pid}); err != nil {
		t.Fatal(err)
	}
}

func hubStopOpts(t *testing.T, args ...string) (*daemonOpts, []string) {
	t.Helper()
	o, a, err := parseDaemonArgs(args, hubStopFlags, nil)
	if err != nil {
		t.Fatal(err)
	}
	return o, a.Positional
}

func TestHubStopEndLeases(t *testing.T) {
	got := make(chan string, 1)
	fakeHub(t, os.Getpid(), func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/hub" {
			daemon.WriteJSON(w, 200, daemon.Envelope{OK: true})
			return
		}
		got <- r.Method + " " + r.URL.RequestURI()
		daemon.WriteError(w, daemon.Forbidden("test: stop here before waiting for process exit"))
	})
	o, args := hubStopOpts(t, "--end-leases")
	err := runHubStop(t.Context(), o, args)
	requireCode(t, err, daemon.CodeForbidden, 2)
	if req := <-got; req != "POST /v1/shutdown?endLeases=true" {
		t.Fatal(req)
	}
}

// hub stop asks the hub before it stops it: a hub that does not answer
// its status is not sent a shutdown, and its error is stop's.
func TestHubStopStatusRefused(t *testing.T) {
	var shutdown atomic.Bool
	fakeHub(t, os.Getpid(), func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/hub" {
			daemon.WriteError(w, daemon.Forbidden("test: no status"))
			return
		}
		shutdown.Store(true)
		daemon.WriteJSON(w, 200, daemon.Envelope{OK: true})
	})
	o, args := hubStopOpts(t)
	requireCode(t, runHubStop(t.Context(), o, args), daemon.CodeForbidden, 2)
	if shutdown.Load() {
		t.Fatal("a hub that refused its status was shut down")
	}
}

// A hub that accepts the shutdown but is still running after --timeout
// seconds fails the stop with DAEMON_UNAVAILABLE, naming its pid.
func TestHubStopTimesOut(t *testing.T) {
	fakeHub(t, os.Getpid(), func(w http.ResponseWriter, r *http.Request) {
		daemon.WriteJSON(w, 200, daemon.Envelope{OK: true})
	})
	o, args := hubStopOpts(t, "--timeout", "1")
	if o.StartTimeout != 1 {
		t.Fatalf("--timeout: %d", o.StartTimeout)
	}
	err := runHubStop(t.Context(), o, args)
	if !isCode(err, daemon.CodeDaemonUnavailable) || !strings.Contains(err.Error(), "did not exit") {
		t.Fatalf("a hub that stays up: %v", err)
	}
}

// Once the hub process exits, hub stop --json reports it stopped.
func TestHubStopJSON(t *testing.T) {
	proc := exec.Command("sleep", "60")
	if err := proc.Start(); err != nil {
		t.Skipf("no sleep here: %v", err)
	}
	t.Cleanup(func() { _ = proc.Process.Kill() })
	fakeHub(t, proc.Process.Pid, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/shutdown" {
			_ = proc.Process.Kill()
			_ = proc.Wait()
		}
		daemon.WriteJSON(w, 200, daemon.Envelope{OK: true})
	})
	o, args := hubStopOpts(t, "--json", "--timeout", "10")
	var err error
	out := captureStdout(t, func() { err = runHubStop(t.Context(), o, args) })
	if err != nil {
		t.Fatal(err)
	}
	var res struct {
		OK      bool     `json:"ok"`
		Stopped []string `json:"stopped"`
	}
	if json.Unmarshal([]byte(out), &res) != nil || !res.OK || len(res.Stopped) != 1 || res.Stopped[0] != DefaultHubDaemon {
		t.Fatalf("stop --json: %q", out)
	}
}
