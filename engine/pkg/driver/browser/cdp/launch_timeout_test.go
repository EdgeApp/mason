package cdp

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/go-rod/rod/lib/launcher"
	"github.com/ysmood/leakless"
)

// fakeBrowser writes a script that stands in for Chromium: each run records
// its pid in dir/pids and then never exits; from the run numbered
// printFrom on (0 for never), it first prints a DevTools URL for
// controlHost, as Chromium does on stderr. A run that starts while an
// earlier run is still alive writes its pid to dir/overlaps.
func fakeBrowser(t *testing.T, dir string, printFrom int, controlHost string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake browser is a shell script")
	}
	bin := filepath.Join(dir, "fake-chromium")
	script := fmt.Sprintf(`#!/bin/sh
if [ -f %[1]q ]; then
  for p in $(cat %[1]q); do
    if kill -0 "$p" 2>/dev/null; then echo $$ >> %[4]q; fi
  done
fi
echo $$ >> %[1]q
n=$(wc -l < %[1]q)
if [ %[2]d -gt 0 ] && [ "$n" -ge %[2]d ]; then
  echo "DevTools listening on ws://%[3]s/devtools/browser/fake" >&2
fi
exec sleep 600
`, filepath.Join(dir, "pids"), printFrom, controlHost, filepath.Join(dir, "overlaps"))
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

// fakePids are the pids the fake browser's runs recorded.
func fakePids(t *testing.T, dir string) []int {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "pids"))
	if err != nil {
		t.Fatal(err)
	}
	var pids []int
	for _, f := range strings.Fields(string(data)) {
		pid, err := strconv.Atoi(f)
		if err != nil {
			t.Fatal(err)
		}
		pids = append(pids, pid)
	}
	return pids
}

// noOverlaps fails t if a fake browser run started while an earlier one
// was still alive.
func noOverlaps(t *testing.T, dir string) {
	t.Helper()
	if data, err := os.ReadFile(filepath.Join(dir, "overlaps")); err == nil {
		t.Errorf("fake browsers %s started before the killed one exited", strings.Fields(string(data)))
	}
}

// waitGone fails t unless every pid has exited within a few seconds.
func waitGone(t *testing.T, pids []int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for _, pid := range pids {
		for syscall.Kill(pid, 0) == nil {
			if time.Now().After(deadline) {
				_ = syscall.Kill(pid, syscall.SIGKILL)
				t.Errorf("fake browser %d was left running", pid)
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
}

func shortLaunch(t *testing.T) {
	t.Helper()
	prevTimeout, prevAttempts := launchTimeout, launchAttempts
	launchTimeout, launchAttempts = 300*time.Millisecond, 3
	t.Cleanup(func() { launchTimeout, launchAttempts = prevTimeout, prevAttempts })
}

func TestNewGivesUpOnABrowserThatNeverPrintsItsURL(t *testing.T) {
	shortLaunch(t)
	dir := t.TempDir()
	bin := fakeBrowser(t, dir, 0, "")

	start := time.Now()
	d, err := New(Config{Headless: true, ChromeBin: bin})
	if err == nil {
		_ = d.Close()
		t.Fatal("New succeeded with a browser that never printed its URL")
	}
	if elapsed := time.Since(start); elapsed > 30*time.Second {
		t.Errorf("New took %s to give up", elapsed)
	}
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "in 3 attempts") {
		t.Errorf("err = %v, want a deadline error naming 3 attempts", err)
	}
	pids := fakePids(t, dir)
	if len(pids) != 3 {
		t.Errorf("launched %d times, want 3", len(pids))
	}
	noOverlaps(t, dir)
	waitGone(t, pids)
}

func TestNewKeepsACallersProfileThroughLaunchRetries(t *testing.T) {
	shortLaunch(t)
	launchAttempts = 2
	dir := t.TempDir()
	profile := filepath.Join(dir, "profile")
	if _, err := New(Config{Headless: true, ChromeBin: fakeBrowser(t, dir, 0, ""), UserDataDir: profile}); err == nil {
		t.Fatal("New succeeded with a browser that never printed its URL")
	}
	if _, err := os.Stat(filepath.Join(profile, "Default", "Preferences")); err != nil {
		t.Errorf("the caller's profile did not survive: %v", err)
	}
	pids := fakePids(t, dir)
	if len(pids) != 2 {
		t.Errorf("launched %d times, want 2", len(pids))
	}
	// Each retry waits for the killed browser, which would otherwise still
	// hold the caller's profile.
	noOverlaps(t, dir)
	waitGone(t, pids)
}

func TestLaunchBrowserSucceedsOnALaterAttempt(t *testing.T) {
	shortLaunch(t)
	// The second run prints its URL at once, but on a loaded machine the
	// script and the /json/version round trip can outlast 300 ms.
	launchTimeout = 3 * time.Second
	// ResolveURL asks the printed host for /json/version.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = fmt.Fprintf(w, `{"webSocketDebuggerUrl":"ws://%s/devtools/browser/fake"}`, r.Host)
	}))
	defer srv.Close()
	host := strings.TrimPrefix(srv.URL, "http://")
	dir := t.TempDir()
	bin := fakeBrowser(t, dir, 2, host)

	var made []*launcher.Launcher
	l, controlURL, err := launchBrowser(func() *launcher.Launcher {
		nl := browserLauncher(Config{Headless: true}, bin)
		made = append(made, nl)
		return nl
	}, true)
	if err != nil {
		t.Fatal(err)
	}
	defer removeProfile(l, true)
	if want := "ws://" + host + "/devtools/browser/fake"; controlURL != want {
		t.Errorf("controlURL = %q, want %q", controlURL, want)
	}
	if len(made) != 2 || l != made[1] {
		t.Fatalf("made %d launchers, want the second one to start", len(made))
	}
	pids := fakePids(t, dir)
	waitGone(t, pids[:1])
	if dir := made[0].Get("user-data-dir"); dir != "" {
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Error("the stalled launch's profile survived")
		}
	}
	removeProfile(l, true)
	waitGone(t, pids[1:])
}

func TestLaunchBrowserReturnsOtherErrorsAtOnce(t *testing.T) {
	shortLaunch(t)
	calls := 0
	_, _, err := launchBrowser(func() *launcher.Launcher {
		calls++
		return browserLauncher(Config{Headless: true}, filepath.Join(t.TempDir(), "missing"))
	}, true)
	if err == nil || errors.Is(err, context.DeadlineExceeded) || calls != 1 {
		t.Errorf("err = %v after %d launches, want a start error after 1", err, calls)
	}
}

// fakeDownload is a Chromium "download" under a temporary RootDir whose
// binary is a script with body; its hosts refuse every download.
func fakeDownload(t *testing.T, body string) *launcher.Browser {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake browser is a shell script")
	}
	b := launcher.NewBrowser()
	b.RootDir = t.TempDir()
	b.Revision = 1
	// Its own download lock, not go-rod's shared port.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	b.LockPort = l.Addr().(*net.TCPAddr).Port
	_ = l.Close()
	b.Hosts = []launcher.Host{func(int) string { return "http://127.0.0.1:1/chromium.zip" }}
	if err := os.MkdirAll(filepath.Dir(b.BinPath()), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(b.BinPath(), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return b
}

func TestChromiumBinKeepsAWorkingDownload(t *testing.T) {
	b := fakeDownload(t, `echo '<html><head></head><body></body></html>'`)
	if bin, err := chromiumBin(b); err != nil || bin != b.BinPath() {
		t.Errorf("chromiumBin = %q, %v; want %q", bin, err, b.BinPath())
	}
}

func TestChromiumBinDoesNotWaitOnAStalledCheck(t *testing.T) {
	shortLaunch(t)
	// The stalled check starts a helper process, as Chromium does, which
	// must end with it.
	helper := filepath.Join(t.TempDir(), "helper")
	b := fakeDownload(t, fmt.Sprintf("sleep 600 &\necho $! > %q\nexec sleep 600", helper))
	start := time.Now()
	if bin, err := chromiumBin(b); err != nil || bin != b.BinPath() {
		t.Errorf("chromiumBin = %q, %v; want %q", bin, err, b.BinPath())
	}
	if elapsed := time.Since(start); elapsed > 10*time.Second {
		t.Errorf("chromiumBin took %s on a stalled check", elapsed)
	}
	data, err := os.ReadFile(helper)
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		t.Fatal(err)
	}
	waitGone(t, []int{pid})
}

// TestChromiumBinChecksUnderTheLock: while another process holds go-rod's
// download lock, having found the binary broken, and removes it to
// download again, chromiumBin waits for the lock and checks what is there
// then, rather than pass the binary that is being removed.
func TestChromiumBinChecksUnderTheLock(t *testing.T) {
	b := fakeDownload(t, `echo '<html><head></head><body></body></html>'`)
	unlock := leakless.LockPort(b.LockPort)
	type result struct {
		bin string
		err error
	}
	done := make(chan result, 1)
	go func() {
		bin, err := chromiumBin(b)
		done <- result{bin, err}
	}()
	select {
	case r := <-done:
		unlock()
		t.Fatalf("chromiumBin = %q, %v while another process held the lock", r.bin, r.err)
	case <-time.After(500 * time.Millisecond):
	}
	if err := os.RemoveAll(b.Dir()); err != nil {
		t.Fatal(err)
	}
	unlock()
	if r := <-done; r.err == nil {
		t.Errorf("chromiumBin = %q, nil; want the failed download of the removed binary", r.bin)
	}
}

func TestChromiumBinDownloadsABrokenBinaryAgain(t *testing.T) {
	for _, body := range []string{"exit 1", "echo not headless"} {
		b := fakeDownload(t, body)
		if _, err := chromiumBin(b); err == nil {
			t.Errorf("%q: chromiumBin kept a broken binary instead of downloading", body)
		}
		if _, err := os.Stat(b.BinPath()); !os.IsNotExist(err) {
			t.Errorf("%q: the broken binary was not removed for a download", body)
		}
	}
	if err := validateChromium(filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Error("validateChromium passed a missing binary")
	}
}

func TestValidateChromiumPassesMissingSharedLibraries(t *testing.T) {
	// As go-rod's Validate: downloading again cannot install them.
	b := fakeDownload(t, "echo 'error while loading shared libraries: libnss3.so' >&2\nexit 127")
	if err := validateChromium(b.BinPath()); err != nil {
		t.Errorf("validateChromium = %v, want nil", err)
	}
}
