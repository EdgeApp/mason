//go:build darwin

package cdp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// MaestroDWindows builds from drivers/macos, is cached, and answers JSON
// with this Mac's window list and the Screen Recording preflight.
func TestWindowsHelperBuildsAndAnswers(t *testing.T) {
	if _, err := os.Stat("/usr/bin/xcrun"); err != nil {
		t.Skip("no xcrun")
	}
	src, _ := filepath.Abs("../../../../drivers/macos/MaestroDWindows")
	cache := t.TempDir()
	oldSrc, oldCache := windowsHelperSourceDir, windowsHelperCacheDir
	windowsHelperSourceDir = func() string { return src }
	windowsHelperCacheDir = func() string { return cache }
	resetBuilt()
	t.Cleanup(func() {
		windowsHelperSourceDir, windowsHelperCacheDir = oldSrc, oldCache
		resetBuilt()
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	first, err := ensureWindowsHelper(ctx)
	if err != nil {
		t.Fatal(err)
	}
	h, err := listHostWindows(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if h.ScreenRecording != "granted" && h.ScreenRecording != "denied" {
		t.Errorf("screenRecording %q", h.ScreenRecording)
	}
	resetBuilt()
	again, err := buildWindowsHelper(ctx, src, cache)
	if err != nil || again != first {
		t.Errorf("rebuild %q %v, want the cached %q", again, err, first)
	}
	if _, err := buildWindowsHelper(ctx, t.TempDir(), cache); err == nil {
		t.Error("a missing source built")
	}
	if tree := processTree(ctx, os.Getpid()); !tree[os.Getpid()] {
		t.Error("the process tree leaves out its root")
	}
	prepareStallCapture(true) // headless: nothing to build
}

func resetBuilt() {
	windowsBuildMu.Lock()
	windowsBuilt = nil
	windowsBuildMu.Unlock()
}

// A stall soon after a headed launch, while the helper is still building,
// waits for the build only windowsBuildWait and still captures the screen;
// a failed build is answered at once until windowsBuildRetry has passed,
// not compiled again on every stall.
func TestWindowsHelperBuildInProgressOrFailed(t *testing.T) {
	oldBuild, oldWait, oldRetry := buildWindows, windowsBuildWait, windowsBuildRetry
	oldScreens, oldTree := captureScreens, processTree
	t.Cleanup(func() {
		buildWindows, windowsBuildWait, windowsBuildRetry = oldBuild, oldWait, oldRetry
		captureScreens, processTree = oldScreens, oldTree
		resetBuilt()
	})
	resetBuilt()
	windowsBuildWait = 200 * time.Millisecond
	release := make(chan struct{})
	var builds atomic.Int32
	buildWindows = func(ctx context.Context, _, _ string) (string, error) {
		builds.Add(1)
		select {
		case <-release:
		case <-ctx.Done():
		}
		return "", errors.New("no swiftc")
	}
	captureScreens = func(context.Context, int) ([][]byte, error) { return [][]byte{[]byte("png")}, nil }
	processTree = func(context.Context, int) map[int]bool { return nil }

	prepareStallCapture(false) // the headed launch starts the build
	d := &Driver{config: Config{}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	ev, err := d.CaptureStall(ctx)
	if took := time.Since(start); took > time.Second {
		t.Errorf("the capture waited %s for the build", took)
	}
	if err == nil || !strings.Contains(ev.Err, "still building") || len(ev.Screens) != 1 {
		t.Fatalf("capture during the build: %+v %v", ev, err)
	}

	close(release) // the build fails
	if _, err := ensureWindowsHelper(ctx); err == nil || !strings.Contains(err.Error(), "no swiftc") {
		t.Fatalf("failed build: %v", err)
	}
	for range 3 {
		if ev, _ := d.CaptureStall(ctx); !strings.Contains(ev.Err, "no swiftc") || len(ev.Screens) != 1 {
			t.Errorf("capture after the failed build: %+v", ev)
		}
	}
	if n := builds.Load(); n != 1 {
		t.Errorf("%d builds, want the failure remembered", n)
	}
	windowsBuildRetry = 0
	if _, err := ensureWindowsHelper(ctx); err == nil {
		t.Fatal("retried build succeeded")
	}
	if n := builds.Load(); n != 2 {
		t.Errorf("%d builds once the retry time passed, want 2", n)
	}
}

func TestParseHostWindowsAndReadScreens(t *testing.T) {
	h, err := parseHostWindows([]byte(windowsCovered))
	if err != nil || h.Displays != 2 || len(h.Windows) != 6 || h.Windows[1].Owner != "TextEdit" {
		t.Fatalf("%+v %v", h, err)
	}
	if _, err := parseHostWindows([]byte("nope")); err == nil {
		t.Error("bad output accepted")
	}
	dir := t.TempDir()
	one := filepath.Join(dir, "1.png")
	if err := os.WriteFile(one, []byte("png1"), 0o600); err != nil {
		t.Fatal(err)
	}
	screens, err := readScreens([]string{one, filepath.Join(dir, "2.png")})
	if err != nil || len(screens) != 1 || string(screens[0]) != "png1" {
		t.Fatalf("%q %v", screens, err)
	}
	if _, err := readScreens([]string{filepath.Join(dir, "none.png")}); err == nil {
		t.Error("no image read")
	}
	if _, err := readScreens([]string{dir}); err == nil {
		t.Error("a directory read as an image")
	}
}
