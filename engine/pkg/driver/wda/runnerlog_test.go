package wda

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const timedOutWaiting = "xcodebuild: error: Timed out waiting for all destinations matching the provided destination specifier to become available"

// Two phones of one build each read their own start. The first one's
// xcodebuild cannot find it and says so while the second one starts: only the
// first fails, and the second's ready marker is not taken for the first's.
func TestStart_PhonesOfOneBuildReadTheirOwnLogs(t *testing.T) {
	fastReady(t, 5*time.Second)
	captureStdout(t)
	captureStderr(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"value":{"ready":true}}`)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	works := runnerForStart(t, uint16(port))
	lost := NewRunner("SIM-UDID-000000000002", "", "")
	lost.buildDir, lost.runtimeChecked, lost.port = works.buildDir, true, uint16(port)
	t.Cleanup(lost.Stop)
	for _, r := range []*Runner{works, lost} {
		r.checkSimulator = func() (bool, error) { return true, nil }
	}
	execCommandContext = func(ctx context.Context, _ string, args ...string) *exec.Cmd {
		script := `echo "Testing started"; sleep 3; echo "ServerURLHere->http://127.0.0.1:8100<-ServerURLHere"; exec sleep 60`
		if strings.Contains(strings.Join(args, " "), lost.deviceUDID) {
			script = `sleep 2; echo "` + timedOutWaiting + `"; exit 70`
		}
		return exec.CommandContext(ctx, "/bin/sh", "-c", script)
	}
	lostErr := make(chan error, 1)
	go func() { lostErr <- lost.Start(context.Background()) }()
	time.Sleep(time.Second)
	if err := works.Start(context.Background()); err != nil {
		t.Errorf("the working phone's start: %v", err)
	}
	err := <-lostErr
	var perm *permanentStartupError
	if !errors.As(err, &perm) || !strings.Contains(err.Error(), timedOutWaiting) {
		t.Errorf("the lost phone's start: %v", err)
	}
	if data, _ := os.ReadFile(works.runnerLog()); strings.Contains(string(data), "xcodebuild: error:") {
		t.Errorf("the working phone's log has the other's failure:\n%s", data)
	}
}

func TestRunnerLog_IsThePhonesOwn(t *testing.T) {
	a, b := NewRunner("U1", "", ""), NewRunner("U2", "", "")
	a.buildDir, b.buildDir = "/b", "/b"
	if a.runnerLog() == b.runnerLog() || !strings.HasPrefix(a.runnerLog(), "/b/logs/") {
		t.Errorf("logs %s and %s", a.runnerLog(), b.runnerLog())
	}
}

// A run clears the logs of phones that have not run for a week, and no others.
func TestPrepareRun_RemovesOldLogs(t *testing.T) {
	r := NewRunner("SIM-UDID-000000000001", "", "")
	r.buildDir = filepath.Join(t.TempDir(), "builds", "one")
	dir := filepath.Dir(r.runnerLog())
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, age := range map[string]time.Duration{
		"runner-gone.log": 8 * 24 * time.Hour, "runner.log": 8 * 24 * time.Hour, "build.log": 8 * 24 * time.Hour,
		"runner-other.log": 6 * 24 * time.Hour, filepath.Base(r.runnerLog()): time.Minute,
	} {
		file, then := filepath.Join(dir, name), time.Now().Add(-age)
		if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(file, then, then); err != nil {
			t.Fatal(err)
		}
	}
	r.prepareRun()
	t.Cleanup(r.Stop)
	left, _ := filepath.Glob(filepath.Join(dir, "*"))
	for i := range left {
		left[i] = filepath.Base(left[i])
	}
	if got := strings.Join(left, " "); got != "build.log runner-SIM-UDID-000000000001.log runner-other.log" {
		t.Errorf("left %s", got)
	}
}
