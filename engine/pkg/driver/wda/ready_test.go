package wda

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/driver/xcodecache"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// fastReady shortens waitWDAReady's poll and budget for a test.
func fastReady(t *testing.T, budget time.Duration) {
	t.Helper()
	prevBudget, prevPoll := wdaReadyBudget, wdaReadyPoll
	wdaReadyBudget, wdaReadyPoll = budget, 20*time.Millisecond
	t.Cleanup(func() { wdaReadyBudget, wdaReadyPoll = prevBudget, prevPoll })
}

// loggerFile points pkg/logger at a temp file and returns its path.
func loggerFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(path); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	return path
}

// freeAddr returns a loopback address nothing listens on.
func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

// U12: refused, then 503, then 200 with ready false, then ready true.
func TestWaitWDAReady_WaitsThroughRefusedUnavailableAndNotReady(t *testing.T) {
	fastReady(t, 10*time.Second)
	logPath := loggerFile(t)
	addr := freeAddr(t)
	var calls atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/status" {
			t.Errorf("path %s", r.URL.Path)
		}
		switch calls.Add(1) {
		case 1:
			w.WriteHeader(http.StatusServiceUnavailable)
		case 2:
			_, _ = io.WriteString(w, `{"value":{"ready":false}}`)
		default:
			_, _ = io.WriteString(w, `{"value":{"ready":true,"message":"WebDriverAgent is ready to accept commands"}}`)
		}
	}))
	baseURL := "http://" + addr
	// The first polls are refused: nothing listens until the server starts.
	go func() {
		time.Sleep(100 * time.Millisecond)
		l, err := net.Listen("tcp", addr)
		if err != nil {
			t.Errorf("listen: %v", err)
			return
		}
		srv.Listener = l
		srv.Start()
	}()
	defer func() {
		if srv.Listener != nil {
			srv.Close()
		}
	}()
	if err := waitWDAReady(context.Background(), baseURL, ""); err != nil {
		t.Fatalf("waitWDAReady: %v", err)
	}
	if calls.Load() != 3 {
		t.Errorf("/status answered %d times, want 3 (503, not ready, ready)", calls.Load())
	}
	data, _ := os.ReadFile(logPath)
	re := regexp.MustCompile(`WDA ready: GET ` + regexp.QuoteMeta(baseURL) + `/status answered 200 after (\d+) attempts in \S+`)
	m := re.FindStringSubmatch(string(data))
	if m == nil {
		t.Fatalf("no readiness line in log:\n%s", data)
	}
	if n, _ := strconv.Atoi(m[1]); n < 4 {
		t.Errorf("attempts = %d, want at least 4 (refused, 503, not ready, ready)", n)
	}
}

// U12: a body without ready counts as ready.
func TestWaitWDAReady_BodyWithoutReadyCountsAsReady(t *testing.T) {
	fastReady(t, time.Second)
	for _, body := range []string{`{"value":{"message":"ok"}}`, `not json`, ``} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, body)
		}))
		if err := waitWDAReady(context.Background(), srv.URL, ""); err != nil {
			t.Errorf("body %q: %v", body, err)
		}
		srv.Close()
	}
}

// U12: past the budget the error is retryable and names the URL and the
// last failure.
func TestWaitWDAReady_TimeoutIsRetryableAndNamesLastFailure(t *testing.T) {
	fastReady(t, 200*time.Millisecond)
	logPath := loggerFile(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	start := time.Now()
	err := waitWDAReady(context.Background(), srv.URL, "")
	if err == nil {
		t.Fatal("waitWDAReady succeeded against a 503")
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("took %s, budget 200ms", took)
	}
	var perm *permanentStartupError
	if errors.As(err, &perm) {
		t.Errorf("readiness timeout is permanent: %v", err)
	}
	if !strings.Contains(err.Error(), srv.URL+"/status") || !strings.Contains(err.Error(), "HTTP 503") {
		t.Errorf("error %q does not name the URL and the last failure", err)
	}
	data, _ := os.ReadFile(logPath)
	if !strings.Contains(string(data), "WDA not ready: GET "+srv.URL+"/status after ") {
		t.Errorf("no not-ready line in log:\n%s", data)
	}
}

// statusAfter answers GET /status 503 until delay has passed since it was
// first asked, then 200 ready, so a slow setup before Start takes nothing
// off the wait; it reports whether stdout held "WebDriverAgent
// started" when the first 200 went out.
type statusAfter struct {
	srv          *httptest.Server
	stdout       string
	mu           sync.Mutex
	asked        time.Time
	first200     time.Time
	startedAt200 bool
}

func newStatusAfter(t *testing.T, delay time.Duration, stdout string) *statusAfter {
	s := &statusAfter{stdout: stdout}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		if s.asked.IsZero() {
			s.asked = time.Now()
		}
		if time.Since(s.asked) < delay {
			s.mu.Unlock()
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if s.first200.IsZero() {
			s.first200 = time.Now()
			out, _ := os.ReadFile(s.stdout)
			s.startedAt200 = strings.Contains(string(out), "WebDriverAgent started")
		}
		s.mu.Unlock()
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	t.Cleanup(s.srv.Close)
	return s
}

// runnerForStart readies a fresh build dir with an xctestrun and the fake
// xcodebuild, for Start.
func runnerForStart(t *testing.T, port uint16) *Runner {
	t.Helper()
	if _, err := exec.LookPath("plutil"); err != nil {
		t.Skip("plutil (macOS) edits the xctestrun")
	}
	fakeXcodebuild(t)
	buildDir := filepath.Join(t.TempDir(), "build")
	products := filepath.Join(buildDir, "DerivedData", "Build", "Products")
	if err := os.MkdirAll(products, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(buildDir, "logs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(products, "WebDriverAgentRunner.xctestrun"), []byte(minimalXctestrun), 0o644); err != nil {
		t.Fatal(err)
	}
	r := NewRunner("SIM-UDID-000000000001", "", "")
	r.buildDir = buildDir
	r.runtimeChecked = true
	r.port = port
	t.Cleanup(r.Stop)
	return r
}

// captureStderr sends os.Stderr to a temp file for the test.
func captureStderr(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "stderr")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	prev := os.Stderr
	os.Stderr = f
	t.Cleanup(func() { os.Stderr = prev; _ = f.Close() })
	return path
}

// captureStdout sends os.Stdout to a temp file for the test.
func captureStdout(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "stdout")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	prev := os.Stdout
	os.Stdout = f
	t.Cleanup(func() { os.Stdout = prev; _ = f.Close() })
	return path
}

type closerFunc func() error

func (f closerFunc) Close() error { return f() }

// U13: "WebDriverAgent started" is printed only after /status first answers
// 200, on the simulator and on the usbmux device path.
func TestStart_DeclaresStartedOnlyAfterStatusAnswers(t *testing.T) {
	for _, path := range []string{"simulator", "usbmux device"} {
		t.Run(path, func(t *testing.T) {
			fastReady(t, 10*time.Second)
			stdout := captureStdout(t)
			status := newStatusAfter(t, time.Second, stdout)
			_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(status.srv.URL, "http://"))
			port, _ := strconv.Atoi(portStr)
			r := runnerForStart(t, uint16(port))
			forwarded := 0
			if path == "simulator" {
				r.checkSimulator = func() (bool, error) { return true, nil }
			} else {
				r.checkSimulator = func() (bool, error) { return false, nil }
				r.reach = &reachDeps{
					usbmuxForward: func(udid string, p uint16) (io.Closer, error) {
						forwarded++
						return closerFunc(func() error { return nil }), nil
					},
				}
			}
			start := time.Now()
			if err := r.Start(context.Background()); err != nil {
				t.Fatalf("Start: %v", err)
			}
			if time.Since(start) < time.Second {
				t.Errorf("Start returned after %s, before /status answered", time.Since(start))
			}
			status.mu.Lock()
			defer status.mu.Unlock()
			if status.first200.IsZero() {
				t.Fatal("Start returned without a 200 from /status")
			}
			if status.startedAt200 {
				t.Error(`"WebDriverAgent started" printed before /status answered 200`)
			}
			out, _ := os.ReadFile(stdout)
			if !strings.Contains(string(out), "WebDriverAgent started") {
				t.Errorf("stdout lacks the started line:\n%s", out)
			}
			if path == "usbmux device" {
				if forwarded != 1 {
					t.Errorf("usbmux forwarded %d times, want 1", forwarded)
				}
				if r.BaseURL() != fmt.Sprintf("http://localhost:%d", port) {
					t.Errorf("BaseURL = %s", r.BaseURL())
				}
			}
		})
	}
}

// A WDA that never answers ready fails each attempt; Start retries and
// then names the readiness failure.
func TestStart_ReadinessTimeoutRetriesThenFails(t *testing.T) {
	fastReady(t, 100*time.Millisecond)
	captureStdout(t)
	stderr := captureStderr(t)
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return false, nil }
	forwards := 0
	r.reach = &reachDeps{usbmuxForward: func(string, uint16) (io.Closer, error) {
		forwards++
		return closerFunc(func() error { return nil }), nil
	}}
	err := r.Start(context.Background())
	if err == nil || !strings.Contains(err.Error(), "WDA not ready") || !strings.Contains(err.Error(), fmt.Sprintf("after %d attempts", maxStartupAttempts)) {
		t.Fatalf("Start = %v, want a readiness failure after %d attempts", err, maxStartupAttempts)
	}
	if forwards != maxStartupAttempts {
		t.Errorf("port forwarded %d times, want %d (one per attempt)", forwards, maxStartupAttempts)
	}
	if r.cmd != nil {
		t.Error("xcodebuild left running after the last attempt")
	}
	if out, _ := os.ReadFile(stderr); strings.Contains(string(out), "WDA started on attempt") {
		t.Errorf("a started line for an attempt whose readiness failed:\n%s", out)
	}
}

// U15: Restart stops the process and port forward before starting again.
func TestRunnerRestart_StopsThenStarts(t *testing.T) {
	fastReady(t, 5*time.Second)
	captureStdout(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return false, nil }
	var events []string
	n := 0
	r.reach = &reachDeps{usbmuxForward: func(string, uint16) (io.Closer, error) {
		n++
		id := n
		events = append(events, fmt.Sprintf("forward %d", id))
		return closerFunc(func() error { events = append(events, fmt.Sprintf("close forward %d", id)); return nil }), nil
	}}
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	first := r.cmd
	if first == nil || first.Process == nil {
		t.Fatal("no xcodebuild after Start")
	}
	finds := 0
	r.checkSimulator = func() (bool, error) { finds++; return false, nil }
	_ = os.WriteFile(filepath.Join(r.buildDir, "DerivedData", "Build", "Products", "AAA.xctestrun"), []byte(minimalXctestrun), 0o644)
	xctestrun := r.xctestrun
	if err := r.Restart(context.Background()); err != nil {
		t.Fatalf("Restart: %v", err)
	}
	// The restart reuses the first start's simulator check and xctestrun,
	// and keeps the first run's result bundle (its session log says why
	// that WDA went) until Stop.
	if finds != 0 || r.xctestrun != xctestrun {
		t.Errorf("Restart checked the simulator %d times and uses %s, want 0 and %s", finds, r.xctestrun, xctestrun)
	}
	if got := bundlesIn(t, r.buildDir); len(got) != 2 {
		t.Errorf("result bundles after Restart = %q, want the first run's and the restart's", got)
	}
	defer func() {
		r.Stop()
		if got := bundlesIn(t, r.buildDir); len(got) != 0 {
			t.Errorf("result bundles after Stop = %q", got)
		}
	}()
	if want := []string{"forward 1", "close forward 1", "forward 2"}; strings.Join(events, ",") != strings.Join(want, ",") {
		t.Errorf("events = %v, want %v", events, want)
	}
	if r.cmd == nil || r.cmd == first {
		t.Error("Restart did not start a new xcodebuild")
	}
	// The first xcodebuild was killed.
	deadline := time.Now().Add(5 * time.Second)
	for first.Process.Signal(syscall.Signal(0)) == nil {
		if time.Now().After(deadline) {
			t.Fatal("first xcodebuild still running after Restart")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// A restart whose port forward fails (usbmux has not listed the device
// again yet) ends only the process: the result bundles and the build's
// in-use stamp stay until Stop, which then removes and releases them.
func TestRunnerRestart_PortForwardFailureKeepsBundlesAndStamp(t *testing.T) {
	fastReady(t, 5*time.Second)
	captureStdout(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return false, nil }
	r.reach = &reachDeps{usbmuxForward: func(string, uint16) (io.Closer, error) {
		return closerFunc(func() error { return nil }), nil
	}}
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	failing := failingDeps(t)
	r.reach = &failing
	if err := r.Restart(context.Background()); err == nil || !strings.Contains(err.Error(), "port forwarding") {
		t.Fatalf("Restart = %v, want a port-forwarding failure", err)
	}
	if r.cmd != nil {
		t.Error("xcodebuild left running after the restart's port forward failed")
	}
	if got := bundlesIn(t, r.buildDir); len(got) != 2 {
		t.Errorf("result bundles after the failed restart = %q, want the first run's and the restart's", got)
	}
	if r.releaseUse == nil || !xcodecache.HeldByLiveRunner(r.buildDir) {
		t.Error("the failed restart released the build's in-use stamp")
	}
	r.Stop()
	if got := bundlesIn(t, r.buildDir); len(got) != 0 {
		t.Errorf("result bundles after Stop = %q", got)
	}
	if xcodecache.HeldByLiveRunner(r.buildDir) {
		t.Error("Stop kept the build's in-use stamp")
	}
}

// Q4: an answer naming another start (an earlier WDA still on the port) is
// not ready; the wait goes on through it, and through the refusals while
// the earlier WDA goes, until this start's WDA answers.
func TestWaitWDAReady_WaitsOutAnEarlierStartsWDA(t *testing.T) {
	fastReady(t, 10*time.Second)
	logPath := loggerFile(t)
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch n := calls.Add(1); {
		case n <= 2:
			_, _ = io.WriteString(w, `{"value":{"ready":true,"build":{"upgradedAt":"earlier"}}}`)
		default:
			_, _ = io.WriteString(w, `{"value":{"ready":true,"build":{"upgradedAt":"this"}}}`)
		}
	}))
	defer srv.Close()
	if err := waitWDAReady(context.Background(), srv.URL, "this"); err != nil {
		t.Fatalf("waitWDAReady: %v", err)
	}
	if calls.Load() != 3 {
		t.Errorf("/status answered %d times, want 3 (earlier, earlier, this)", calls.Load())
	}
	data, _ := os.ReadFile(logPath)
	if strings.Count(string(data), "is an earlier start's (upgradedAt earlier, this start this)") != 1 {
		t.Errorf("want one earlier-start line in log:\n%s", data)
	}
}

// Q4: only an earlier WDA answering runs out the budget, naming it.
func TestWaitWDAReady_EarlierWDAOnlyTimesOut(t *testing.T) {
	fastReady(t, 150*time.Millisecond)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"value":{"ready":true,"build":{"upgradedAt":"earlier"}}}`)
	}))
	defer srv.Close()
	err := waitWDAReady(context.Background(), srv.URL, "this")
	if err == nil || !strings.Contains(err.Error(), "earlier WDA (upgradedAt earlier)") {
		t.Fatalf("waitWDAReady = %v", err)
	}
}

// Q4: a WDA that reports no upgradedAt counts, with or without a start ID;
// without a start ID any upgradedAt counts.
func TestWaitWDAReady_UpgradedAtAbsentOrUnchecked(t *testing.T) {
	fastReady(t, time.Second)
	for _, c := range []struct{ body, id string }{
		{`{"value":{"ready":true,"build":{"time":"x"}}}`, "this"},
		{`{"value":{"ready":true,"build":{"upgradedAt":"earlier"}}}`, ""},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, c.body)
		}))
		if err := waitWDAReady(context.Background(), srv.URL, c.id); err != nil {
			t.Errorf("body %s id %q: %v", c.body, c.id, err)
		}
		srv.Close()
	}
}

// Q4: each start attempt writes its own ID into the xctestrun's
// UPGRADE_TIMESTAMP, next to USE_PORT, and waits for /status to echo it.
func TestStart_InjectsStartIDAndWaitsForIt(t *testing.T) {
	fastReady(t, 10*time.Second)
	captureStdout(t)
	var r *Runner
	var stale atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		// An earlier WDA answers twice before this start's does.
		if stale.Add(1) <= 2 {
			_, _ = io.WriteString(w, `{"value":{"ready":true,"build":{"upgradedAt":"earlier"}}}`)
			return
		}
		// The runner's own copy, which its xcodebuild reads.
		out, err := exec.Command("plutil", "-convert", "json", "-o", "-", r.runXctestrun).Output()
		if err != nil {
			t.Error(err)
		}
		m := regexp.MustCompile(`"UPGRADE_TIMESTAMP":"([^"]+)"`).FindSubmatch(out)
		if m == nil {
			t.Errorf("xctestrun lacks UPGRADE_TIMESTAMP: %s", out)
			return
		}
		_, _ = fmt.Fprintf(w, `{"value":{"ready":true,"build":{"upgradedAt":%q}}}`, m[1])
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r = runnerForStart(t, uint16(port))
	// A format-1 xctestrun with the runner's test target.
	xctestrun := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>WebDriverAgentRunner</key><dict><key>EnvironmentVariables</key><dict/></dict><key>__xctestrun_metadata__</key><dict><key>FormatVersion</key><integer>1</integer></dict></dict></plist>
`
	if err := os.WriteFile(filepath.Join(r.buildDir, "DerivedData", "Build", "Products", "WebDriverAgentRunner.xctestrun"), []byte(xctestrun), 0o644); err != nil {
		t.Fatal(err)
	}
	r.checkSimulator = func() (bool, error) { return true, nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if stale.Load() != 3 || r.startID == "" {
		t.Errorf("/status answered %d times, start ID %q", stale.Load(), r.startID)
	}
	first := r.startID
	if err := r.Restart(context.Background()); err != nil {
		t.Fatalf("Restart: %v", err)
	}
	if r.startID == first {
		t.Error("Restart reused the start ID")
	}
}

// A restart asked for under one step's context runs WDA under Start's
// context: the new xcodebuild outlives the step's context, and a step
// context that already ended leaves the running WDA alone.
func TestRunnerRestart_OutlivesTheStepContext(t *testing.T) {
	fastReady(t, 5*time.Second)
	captureStdout(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return true, nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	ended, cancel := context.WithCancel(context.Background())
	cancel()
	first := r.cmd
	if err := r.Restart(ended); !errors.Is(err, context.Canceled) {
		t.Fatalf("Restart under an ended context = %v, want context.Canceled", err)
	}
	if r.cmd != first || first.Process.Signal(syscall.Signal(0)) != nil {
		t.Fatal("Restart under an ended context stopped the running WDA")
	}

	step, endStep := context.WithCancel(context.Background())
	if err := r.Restart(step); err != nil {
		t.Fatalf("Restart: %v", err)
	}
	restarted := r.cmd
	if restarted == nil || restarted == first {
		t.Fatal("Restart did not start a new xcodebuild")
	}
	endStep()
	time.Sleep(300 * time.Millisecond)
	if err := restarted.Process.Signal(syscall.Signal(0)); err != nil {
		t.Fatalf("the restarted xcodebuild ended with the step's context: %v", err)
	}
}

// A start attempt that fails readiness is followed by one that waits for
// its own xcodebuild's ready marker: the earlier attempt's marker, still in
// the appended runner.log, does not end the next attempt's startup.
func TestStart_ReadinessRetryWaitsForItsOwnMarker(t *testing.T) {
	fastReady(t, 300*time.Millisecond)
	captureStdout(t)
	t.Setenv("WDA_FAKE_MARKER_DELAY", "1500ms")
	var r *Runner
	markers := func() int {
		data, _ := os.ReadFile(filepath.Join(r.buildDir, "logs", "runner.log"))
		return strings.Count(string(data), "ServerURLHere->")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		// Only the second attempt's WDA answers ready.
		if markers() < 2 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r = runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return true, nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if n := markers(); n != 2 {
		t.Errorf("runner.log holds %d ready markers, want 2 (one per attempt)", n)
	}
}

// The attempt's own output is what startup reads: an earlier marker before
// logStart is not this attempt's ready marker.
func TestWaitForStartup_ReadsOnlyThisAttemptsOutput(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "runner.log")
	earlier := "ServerURLHere->http://127.0.0.1:8100<-ServerURLHere\n=== attempt 2/4 ===\n"
	if err := os.WriteFile(logPath, []byte(earlier), 0o644); err != nil {
		t.Fatal(err)
	}
	r := &Runner{logStart: int64(len(earlier))}
	done := make(chan error, 1)
	go func() { done <- r.waitForStartup(logPath, make(chan error)) }()
	select {
	case err := <-done:
		t.Fatalf("startup ended on the earlier attempt's marker: %v", err)
	case <-time.After(1200 * time.Millisecond):
	}
	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(f, "ServerURLHere->http://127.0.0.1:8100<-ServerURLHere\n")
	_ = f.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("waitForStartup: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("startup did not end on this attempt's marker")
	}
}

// A restart appends to runner.log: the output of the WDA that went stays.
func TestRunnerRestart_KeepsTheLog(t *testing.T) {
	fastReady(t, 5*time.Second)
	captureStdout(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return true, nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	logPath := filepath.Join(r.buildDir, "logs", "runner.log")
	if _, err := r.logFile.WriteString("Test crashed with signal kill\n"); err != nil {
		t.Fatal(err)
	}
	if err := r.Restart(context.Background()); err != nil {
		t.Fatalf("Restart: %v", err)
	}
	time.Sleep(200 * time.Millisecond)
	data, _ := os.ReadFile(logPath)
	log := string(data)
	crash := strings.Index(log, "Test crashed with signal kill")
	banner := strings.Index(log, "=== restart: WDA reset or refused the connection; starting it again ===")
	if crash < 0 || banner < crash || strings.Count(log, "ServerURLHere->") != 2 {
		t.Errorf("runner.log after Restart:\n%s", log)
	}
}

// A readiness wait whose context ends returns ctx.Err() without waiting out
// the budget; Start then ends instead of retrying.
func TestWaitWDAReady_EndsWithTheContext(t *testing.T) {
	fastReady(t, 10*time.Second)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel)
	start := time.Now()
	if err := waitWDAReady(ctx, srv.URL, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("waitWDAReady = %v, want context.Canceled", err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("took %s after the context ended", took)
	}

	// Start's context ends while it waits for readiness.
	ctx, cancel = context.WithCancel(context.Background())
	var once sync.Once
	waiting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		once.Do(func() { time.AfterFunc(100*time.Millisecond, cancel) })
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer waiting.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(waiting.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return true, nil }
	captureStdout(t)
	stderr := captureStderr(t)
	start = time.Now()
	if err := r.Start(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Start = %v, want context.Canceled", err)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("Start took %s", took)
	}
	if out, _ := os.ReadFile(stderr); strings.Contains(string(out), "Retrying") {
		t.Errorf("Start retried after its context ended:\n%s", out)
	}
}

// Two runners on one build directory (two devices of the same iOS version)
// each write their own copy of the build's xctestrun, so neither changes the
// port or start ID the other's xcodebuild reads; the build's own is left as
// it was, findXctestrun still finds it, and each Stop removes its copy.
func TestInjectPort_TwoRunnersOnOneBuildDirectory(t *testing.T) {
	if _, err := exec.LookPath("plutil"); err != nil {
		t.Skip("plutil (macOS) edits the xctestrun")
	}
	buildDir := t.TempDir()
	products := filepath.Join(buildDir, "DerivedData", "Build", "Products")
	if err := os.MkdirAll(products, 0o755); err != nil {
		t.Fatal(err)
	}
	orig := filepath.Join(products, "WebDriverAgentRunner_iphoneos26.0-arm64.xctestrun")
	xctestrun := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>WebDriverAgentRunner</key><dict><key>EnvironmentVariables</key><dict/></dict><key>__xctestrun_metadata__</key><dict><key>FormatVersion</key><integer>1</integer></dict></dict></plist>
`
	if err := os.WriteFile(orig, []byte(xctestrun), 0o644); err != nil {
		t.Fatal(err)
	}
	a, b := NewRunner("DEVICE-A", "", ""), NewRunner("DEVICE-B", "", "")
	for i, r := range []*Runner{a, b} {
		r.buildDir = buildDir
		r.port = uint16(8100 + i)
		r.startID = fmt.Sprintf("start-%d", i)
		r.runXctestrun = xcodecache.RunXctestrunPath(orig, r.seq)
	}
	// A injects, then B, before A's xcodebuild would read its file.
	for _, r := range []*Runner{a, b} {
		if err := r.injectPort(orig, r.runXctestrun); err != nil {
			t.Fatal(err)
		}
	}
	env := func(path string) string {
		out, err := exec.Command("plutil", "-convert", "json", "-o", "-", path).Output()
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	if a.runXctestrun == b.runXctestrun {
		t.Fatalf("both runners write %s", a.runXctestrun)
	}
	for i, r := range []*Runner{a, b} {
		got := env(r.runXctestrun)
		if !strings.Contains(got, fmt.Sprintf(`"UPGRADE_TIMESTAMP":"start-%d"`, i)) || !strings.Contains(got, fmt.Sprintf(`"USE_PORT":"%d"`, 8100+i)) {
			t.Errorf("runner %d's xctestrun: %s", i, got)
		}
	}
	if got := env(orig); strings.Contains(got, "UPGRADE_TIMESTAMP") || strings.Contains(got, "USE_PORT") {
		t.Errorf("the build's xctestrun was changed: %s", got)
	}
	if found, err := a.findXctestrun(); err != nil || found != orig {
		t.Errorf("findXctestrun = %s, %v; want %s", found, err, orig)
	}
	copyA := a.runXctestrun
	a.Stop()
	if _, err := os.Stat(copyA); !os.IsNotExist(err) {
		t.Error("Stop left the runner's xctestrun copy")
	}
	if _, err := os.Stat(b.runXctestrun); err != nil {
		t.Errorf("A's Stop removed B's copy: %v", err)
	}
	b.Stop()

	// A copy whose process is gone is removed by the next run's prepareRun.
	orphan := filepath.Join(products, "run-999999999-1.xctestrun")
	if err := os.WriteFile(orphan, []byte(xctestrun), 0o644); err != nil {
		t.Fatal(err)
	}
	c := NewRunner("DEVICE-C", "", "")
	c.buildDir = buildDir
	c.prepareRun()
	defer c.Stop()
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Error("prepareRun left an orphan xctestrun copy")
	}
	if _, err := os.Stat(orig); err != nil {
		t.Errorf("prepareRun removed the build's xctestrun: %v", err)
	}
}

// shortRestartRetry shortens restartRetryInterval for a test.
func shortRestartRetry(t *testing.T, d time.Duration) {
	t.Helper()
	prev := restartRetryInterval
	restartRetryInterval = d
	t.Cleanup(func() { restartRetryInterval = prev })
}

// A step context that ends while WDA restarts ends the step's wait at once
// with that context's error; the restart goes on under Start's context, and
// the next Restart takes its result instead of restarting WDA again.
func TestRunnerRestart_StepContextEndsDuringTheRestart(t *testing.T) {
	fastReady(t, 5*time.Second)
	captureStdout(t)
	var ready atomic.Bool
	ready.Store(true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return true, nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer r.Stop()
	runs := r.runs

	ready.Store(false)
	step, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	began := time.Now()
	err := r.Restart(step)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Restart under a step that ended = %v, want context.DeadlineExceeded", err)
	}
	if took := time.Since(began); took > 2*time.Second {
		t.Errorf("Restart returned %s after the step's 300ms deadline", took)
	}

	ready.Store(true)
	if err := r.Restart(context.Background()); err != nil {
		t.Fatalf("Restart after the step ended: %v", err)
	}
	if r.runs != runs+1 {
		t.Errorf("xcodebuild runs %d after two Restart calls, want %d (one restart)", r.runs, runs+1)
	}
}

// A failed restart is remembered: a session start after it gets its error
// at once rather than another restart, until restartRetryInterval passes.
func TestRunnerRestart_RemembersAFailedRestart(t *testing.T) {
	fastReady(t, 100*time.Millisecond)
	shortRestartRetry(t, time.Hour)
	captureStdout(t)
	var ready atomic.Bool
	ready.Store(true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return true, nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer r.Stop()

	ready.Store(false)
	first := r.Restart(context.Background())
	if first == nil {
		t.Fatal("Restart succeeded against a WDA that never answers ready")
	}
	runs := r.runs

	// The next session start, refused by the WDA that is gone, gets the
	// failure at once from its restart hook.
	gone, _ := resetServer(t, 1)
	d := sessionlessDriver(gone.URL)
	d.SetRestartHook(func(ctx context.Context) (string, error) {
		if err := r.Restart(ctx); err != nil {
			return "", err
		}
		return r.BaseURL(), nil
	})
	began := time.Now()
	second := d.EnsureSession("")
	if second == nil || !strings.Contains(second.Error(), first.Error()) {
		t.Fatalf("session start after a failed restart = %v, want the earlier failure %v", second, first)
	}
	if took := time.Since(began); took > time.Second {
		t.Errorf("the remembered failure took %s", took)
	}
	if r.runs != runs {
		t.Errorf("xcodebuild ran %d more times after the failed restart", r.runs-runs)
	}

	// Past restartRetryInterval, a restart is tried again.
	restartRetryInterval = 0
	ready.Store(true)
	if err := r.Restart(context.Background()); err != nil {
		t.Fatalf("Restart past the retry interval: %v", err)
	}
	if r.runs != runs+1 {
		t.Errorf("xcodebuild runs %d past the retry interval, want %d", r.runs, runs+1)
	}
}

// Stop ends a restart that is running and waits for it.
func TestRunnerStop_EndsARunningRestart(t *testing.T) {
	fastReady(t, time.Minute)
	captureStdout(t)
	var ready atomic.Bool
	ready.Store(true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !ready.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	r := runnerForStart(t, uint16(port))
	r.checkSimulator = func() (bool, error) { return true, nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	ready.Store(false)
	step, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if err := r.Restart(step); err == nil {
		t.Fatal("Restart answered ready")
	}
	began := time.Now()
	r.Stop()
	if took := time.Since(began); took > 5*time.Second {
		t.Errorf("Stop took %s to end the restart", took)
	}
	if r.cmd != nil {
		t.Error("Stop left an xcodebuild running")
	}
}

// sec-browser.1: a simulator's WDA listens on 127.0.0.1 only (USE_IP), so
// neither the network nor a page in a browser on the same Mac reaches it
// at the Mac's own address; a physical device's WDA gets no USE_IP, since
// usbmuxd, CoreDevice or its printed address reach it from outside.
func TestInjectPort_SimulatorBindsLoopback(t *testing.T) {
	if _, err := exec.LookPath("plutil"); err != nil {
		t.Skip("plutil (macOS) edits the xctestrun")
	}
	dir := t.TempDir()
	orig := filepath.Join(dir, "WebDriverAgentRunner.xctestrun")
	xctestrun := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>TestConfigurations</key><array><dict><key>TestTargets</key><array><dict><key>EnvironmentVariables</key><dict/></dict></array></dict></array><key>__xctestrun_metadata__</key><dict><key>FormatVersion</key><integer>2</integer></dict></dict></plist>
`
	if err := os.WriteFile(orig, []byte(xctestrun), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, sim := range []bool{true, false} {
		r := NewRunner("SIM-A", "", "")
		r.isSimulatorCache = sim
		dst := filepath.Join(dir, fmt.Sprintf("run-%v.xctestrun", sim))
		if err := r.injectPort(orig, dst); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command("plutil", "-convert", "json", "-o", "-", dst).Output()
		if err != nil {
			t.Fatal(err)
		}
		got := string(out)
		if has := strings.Contains(got, `"USE_IP":"127.0.0.1"`); has != sim || !strings.Contains(got, `"USE_PORT"`) {
			t.Errorf("simulator %v: %s", sim, got)
		}
	}
}
