package cli

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// wdaSessionServer is a fake WDA whose first `resets` POST /session
// requests have their connection reset; it counts them.
func wdaSessionServer(t *testing.T, resets int32) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var sessions atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/session" && sessions.Add(1) <= resets {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.(*net.TCPConn).SetLinger(0) // Close sends RST
			_ = conn.Close()
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"value":{"sessionId":"fixture","width":390,"height":844},"sessionId":"fixture","status":0}`))
	}))
	t.Cleanup(srv.Close)
	return srv, &sessions
}

// restartingRunner is a WDA runner whose Restart moves WDA to `next`.
type restartingRunner struct {
	fixtureTVRunner
	next       string
	restartErr error
	restarts   int
}

func (r *restartingRunner) Restart(context.Context) error {
	r.restarts++
	if r.restartErr != nil {
		return r.restartErr
	}
	r.url = r.next
	return nil
}
func (r *restartingRunner) IsTV() bool { return false }

// fixtureSimulator puts an xcrun on PATH that lists udid as a booted iOS
// simulator.
func fixtureSimulator(t *testing.T, udid string) {
	t.Helper()
	dir := t.TempDir()
	data := `{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-0":[{"udid":"` + udid + `","name":"Fixture iPhone","state":"Booted","isAvailable":true}]}}`
	if err := os.WriteFile(filepath.Join(dir, "xcrun"), []byte("#!/bin/sh\ncat <<'JSON'\n"+data+"\nJSON\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// U15: CreateIOSDriver hands the WDA driver an adapter over the runner: a
// session start that WDA resets runs the runner's Restart and continues at
// its BaseURL, also under the simulator's Flutter fallback.
func TestCreateIOSDriverRestartsWDAOnSessionReset(t *testing.T) {
	for _, flutterFallback := range []bool{true, false} {
		name := "flutter fallback"
		if !flutterFallback {
			name = "wda only"
		}
		t.Run(name, func(t *testing.T) {
			old, oldSessions := wdaSessionServer(t, 1)
			next, nextSessions := wdaSessionServer(t, 0)
			runner := &restartingRunner{fixtureTVRunner: fixtureTVRunner{url: old.URL}, next: next.URL}
			prev := newIOSWDARunner
			t.Cleanup(func() { newIOSWDARunner = prev })
			newIOSWDARunner = func(udid, team, bundle string) iosWDARunner { return runner }
			fixtureSimulator(t, "fixture-iphone")
			driver, closeDriver, err := CreateIOSDriver(&RunConfig{
				Devices: []string{"fixture-iphone"}, NoDriverInstall: true, NoAppInstall: true,
				NoFlutterFallback: !flutterFallback,
			})
			if err != nil {
				t.Fatal(err)
			}
			defer closeDriver()
			res := driver.Execute(&flow.LaunchAppStep{AppID: "com.apple.Preferences"})
			if !res.Success {
				t.Fatalf("launchApp: %s", res.Message)
			}
			if runner.restarts != 1 {
				t.Errorf("runner restarted %d times, want 1", runner.restarts)
			}
			if oldSessions.Load() != 1 || nextSessions.Load() != 1 {
				t.Errorf("session posts old %d, after restart %d; want 1 and 1", oldSessions.Load(), nextSessions.Load())
			}
		})
	}
}

// U15: a Restart error is returned with the reset, and the client stays put.
func TestCreateIOSDriverRestartErrorIsReturned(t *testing.T) {
	old, sessions := wdaSessionServer(t, 1)
	runner := &restartingRunner{fixtureTVRunner: fixtureTVRunner{url: old.URL}, restartErr: errors.New("xcodebuild failed")}
	prev := newIOSWDARunner
	t.Cleanup(func() { newIOSWDARunner = prev })
	newIOSWDARunner = func(udid, team, bundle string) iosWDARunner { return runner }
	fixtureSimulator(t, "fixture-iphone")
	driver, closeDriver, err := CreateIOSDriver(&RunConfig{Devices: []string{"fixture-iphone"}, NoDriverInstall: true, NoAppInstall: true, NoFlutterFallback: true})
	if err != nil {
		t.Fatal(err)
	}
	defer closeDriver()
	ensurer, ok := driver.(core.SessionEnsurer)
	if !ok {
		t.Fatal("WDA driver is not a SessionEnsurer")
	}
	err = ensurer.EnsureSession("")
	if err == nil || !strings.Contains(err.Error(), "xcodebuild failed") || !strings.Contains(err.Error(), "connection reset") {
		t.Fatalf("EnsureSession = %v", err)
	}
	if runner.restarts != 1 || sessions.Load() != 1 {
		t.Errorf("restarts %d, session posts %d; want 1 and 1", runner.restarts, sessions.Load())
	}
}

// U15: the adapter returns an empty URL with Restart's error.
func TestIOSRestartAdapter(t *testing.T) {
	runner := &restartingRunner{fixtureTVRunner: fixtureTVRunner{url: "http://old"}, next: "http://new"}
	restart := iosRestartFunc(runner)
	if u, err := restart(context.Background()); err != nil || u != "http://new" {
		t.Errorf("restart = %q, %v", u, err)
	}
	runner.restartErr = errors.New("boom")
	if u, err := restart(context.Background()); err == nil || u != "" {
		t.Errorf("restart = %q, %v; want \"\" and the error", u, err)
	}
	if runner.restarts != 2 {
		t.Errorf("restarts %d", runner.restarts)
	}
}

// U15: configuredIOSDriver with a nil restart sets no hook: the reset is
// returned and nothing restarts.
func TestConfiguredIOSDriverWithoutRestart(t *testing.T) {
	srv, sessions := wdaSessionServer(t, 1)
	info := &core.PlatformInfo{Platform: "ios", DeviceID: "fixture"}
	driver, closeDriver := configuredIOSDriver(wda.NewClientURL(srv.URL), info, &RunConfig{}, false, func() {}, nil)
	defer closeDriver()
	err := driver.(core.SessionEnsurer).EnsureSession("")
	if err == nil || !strings.Contains(err.Error(), "connection reset") {
		t.Fatalf("EnsureSession = %v, want the reset", err)
	}
	if sessions.Load() != 1 {
		t.Errorf("session posts %d, want 1", sessions.Load())
	}
}
