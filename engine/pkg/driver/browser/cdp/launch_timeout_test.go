package cdp

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-rod/rod/lib/launcher"
)

// fakeBrowser writes a script that stands in for Chromium: each run records
// its pid in dir/pids and then never exits; from the run numbered
// printFrom on (0 for never), it first prints a DevTools URL for
// controlHost, as Chromium does on stderr.
func fakeBrowser(t *testing.T, dir string, printFrom int, controlHost string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fake browser is a shell script")
	}
	bin := filepath.Join(dir, "fake-chromium")
	script := fmt.Sprintf(`#!/bin/sh
echo $$ >> %[1]q
n=$(wc -l < %[1]q)
if [ %[2]d -gt 0 ] && [ "$n" -ge %[2]d ]; then
  echo "DevTools listening on ws://%[3]s/devtools/browser/fake" >&2
fi
exec sleep 600
`, filepath.Join(dir, "pids"), printFrom, controlHost)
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

// waitGone fails t unless every pid has exited within a few seconds.
func waitGone(t *testing.T, pids []int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for _, pid := range pids {
		for processAlive(pid) {
			if time.Now().After(deadline) {
				if proc, err := os.FindProcess(pid); err == nil {
					_ = proc.Kill()
				}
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
	waitGone(t, fakePids(t, dir))
}

func TestLaunchBrowserSucceedsOnALaterAttempt(t *testing.T) {
	shortLaunch(t)
	// The second launch has to print its URL inside one attempt: 300 ms is
	// too short for a shell to start on a loaded machine. The first launch
	// never prints, so it still times out.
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
	b := fakeDownload(t, "exec sleep 600")
	start := time.Now()
	if bin, err := chromiumBin(b); err != nil || bin != b.BinPath() {
		t.Errorf("chromiumBin = %q, %v; want %q", bin, err, b.BinPath())
	}
	if elapsed := time.Since(start); elapsed > 10*time.Second {
		t.Errorf("chromiumBin took %s on a stalled check", elapsed)
	}
}

// A Chromium that fails its first check and hangs in the second, taken under
// the download lock, is bounded too: go-rod's own check there has no deadline.
func TestChromiumBinDoesNotWaitOnAStalledSecondCheck(t *testing.T) {
	shortLaunch(t)
	ran := filepath.Join(t.TempDir(), "ran")
	b := fakeDownload(t, fmt.Sprintf("[ -e %q ] && exec sleep 600\ntouch %q\nexit 1", ran, ran))
	start := time.Now()
	if bin, err := chromiumBin(b); err != nil || bin != b.BinPath() {
		t.Errorf("chromiumBin = %q, %v; want %q", bin, err, b.BinPath())
	}
	if elapsed := time.Since(start); elapsed > 10*time.Second {
		t.Errorf("chromiumBin took %s on a stalled second check", elapsed)
	}
}

func TestChromiumBinKeepsADownloadWithoutItsLibraries(t *testing.T) {
	b := fakeDownload(t, "echo 'error while loading shared libraries: libnss3.so' >&2; exit 127")
	if bin, err := chromiumBin(b); err != nil || bin != b.BinPath() {
		t.Errorf("chromiumBin = %q, %v; want %q", bin, err, b.BinPath())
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

// The Chromium check makes no code-sign copy on macOS, and runs as before
// elsewhere.
func TestValidateChromiumMakesNoCodeSignClone(t *testing.T) {
	args := filepath.Join(t.TempDir(), "args")
	b := fakeDownload(t, fmt.Sprintf(`printf '%%s\n' "$@" > %q
echo '<html><head></head><body></body></html>'`, args))
	if err := validateChromium(b.BinPath()); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(args)
	if err != nil {
		t.Fatal(err)
	}
	var disabled []string
	got := strings.Fields(string(data))
	for _, arg := range got {
		if strings.HasPrefix(arg, "--disable-features") {
			disabled = append(disabled, arg)
		}
	}
	want := ""
	if runtime.GOOS == "darwin" {
		want = "--disable-features=MacAppCodeSignClone"
	}
	if strings.Join(disabled, " ") != want || got[len(got)-1] != "about:blank" {
		t.Errorf("the check ran with %q, want --disable-features %q and about:blank last", got, want)
	}
}

// A browser that started on a caller's profile (a browser device's
// per-lease one) is killed when New gives up on it after the launch, and
// the profile is kept.
func TestNewKillsTheBrowserOnACallersProfileWhenConnectFails(t *testing.T) {
	shortLaunch(t)
	launchTimeout = 5 * time.Second
	dir := t.TempDir()
	profile := filepath.Join(dir, "profile")
	bin := fakeBrowser(t, dir, 1, fakeDevTools(t))
	d, err := New(Config{Headless: true, ChromeBin: bin, UserDataDir: profile})
	if err == nil {
		_ = d.Close()
		t.Fatal("New connected to a fake browser")
	}
	if !strings.Contains(err.Error(), "connect") {
		t.Fatalf("err = %v, want a connect error", err)
	}
	waitGone(t, fakePids(t, dir))
	if _, err := os.Stat(profile); err != nil {
		t.Errorf("the caller's profile was removed: %v", err)
	}
}

// 6.harness-review.2: a pipe browser that exits before it answers puts the
// tail of what it printed into the start error, so a remote attach that
// fails says why.
func TestStartPipeBrowser_FailedStartCarriesItsOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake browser is a shell script")
	}
	dir := t.TempDir()
	bin := filepath.Join(dir, "fake-chromium")
	script := "#!/bin/sh\n" +
		"i=0; while [ $i -lt 200 ]; do echo \"noise line $i\"; i=$((i+1)); done\n" +
		"echo 'FATAL:zygote_host_impl_linux.cc No usable sandbox!' >&2\nexit 1\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	useFakeJobs(t)
	for _, inJob := range []bool{false, true} {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, err := startPipeBrowser(ctx, launcher.New().Bin(bin).UserDataDir(filepath.Join(dir, "profile")), inJob)
		if err == nil {
			t.Fatal("a browser that exited started")
		}
		msg := err.Error()
		if !strings.Contains(msg, "before it answered") || !strings.Contains(msg, "No usable sandbox!") {
			t.Fatalf("in a job %v: the error lost the browser's reason: %v", inJob, err)
		}
		if strings.Contains(msg, "noise line 0\n") || len(msg) > pipeOutputTail+200 {
			t.Fatalf("in a job %v: the error kept more than the tail: %d bytes", inJob, len(msg))
		}
	}
}

// The error of a pipe browser that ends before it answers tells how it ended:
// one that a signal ends prints nothing itself (noCrashTrace). A browser that
// only did not answer in time is killed, and its error does not say so.
func TestStartPipeBrowser_FailedStartTellsHowItEnded(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake browser is a shell script")
	}
	for name, c := range map[string]struct {
		script, want string
		limit        time.Duration
	}{
		"a signal": {"kill -SEGV $$", "the browser ended with signal: segmentation fault", 10 * time.Second},
		"a signal, and a helper holds its output": {"sleep 4 3<&- 4>&- &\nkill -SEGV $$", "the browser ended with signal: segmentation fault", 10 * time.Second},
		"a status":  {"exit 3", "the browser ended with exit status 3", 10 * time.Second},
		"no answer": {"exec sleep 30", "", 300 * time.Millisecond},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			bin := filepath.Join(dir, "fake-chromium")
			if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+c.script+"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), c.limit)
			defer cancel()
			_, err := startPipeBrowser(ctx, launcher.New().Bin(bin).UserDataDir(filepath.Join(dir, "profile")), false)
			if err == nil {
				t.Fatal("a browser that never answered started")
			}
			if c.want == "" && strings.Contains(err.Error(), "ended with") || !strings.Contains(err.Error(), c.want) {
				t.Errorf("err = %v, want %q", err, c.want)
			}
		})
	}
}

// A pipe browser that cannot be started, and one gone before the first
// message to it, are errors too. The second is what now and then failed
// TestStartPipeBrowser_FailedStartCarriesItsOutput, whose browser exits at once.
func TestStartPipeBrowser_NoBrowserToAnswer(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	dir := t.TempDir()
	missing := filepath.Join(dir, "missing")
	_, err := startPipeBrowser(ctx, launcher.New().Bin(missing).UserDataDir(filepath.Join(dir, "profile")), false)
	if err == nil || !strings.Contains(err.Error(), missing) {
		t.Errorf("err = %v, want one that names %s", err, missing)
	}

	chromeIn, ourIn, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer ourIn.Close()
	_ = chromeIn.Close()
	err = (&pipeBrowser{in: ourIn}).ready(ctx)
	if err == nil || !strings.Contains(err.Error(), "exited before it answered") {
		t.Errorf("err = %v, want one that says the browser exited before it answered", err)
	}
}
