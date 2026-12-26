package cdp

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// cloneControlWait bounds how long a control launch, whose browser still
// makes its code-sign copy, is polled for that copy.
const cloneControlWait = 60 * time.Second

// cloneBrowser is a browser whose app bundle was cloned for this test, so its
// executable has an inode no other browser on the Mac shares. A code-sign
// copy hard-links the executable, so a copy in the real clone directory is
// this test's exactly when its executable is the same file.
type cloneBrowser struct {
	bin     string      // the cloned bundle's executable
	info    os.FileInfo // bin's
	control string      // a script that runs bin with the copy left on
	root    string      // the per-user directory browsers make copies in
}

// newCloneBrowser clones the app bundle that holds bin into a temporary
// directory and signs the clone ad hoc. Copies its launches leave are removed when the test ends.
func newCloneBrowser(t *testing.T, bin string) *cloneBrowser {
	t.Helper()
	dir := t.TempDir()
	app := filepath.Dir(filepath.Dir(filepath.Dir(bin))) // <app>/Contents/MacOS/<name>
	if out, err := exec.Command("/bin/cp", "-cR", app, dir).CombinedOutput(); err != nil {
		t.Fatalf("clone %s: %v: %s", app, err, out)
	}
	// macOS lets nothing hard-link into an app that carries its vendor's
	// signature, so Chrome would give its copy up. An ad-hoc signature, as
	// Chromium has, lifts that; the browser's own code stays as it is.
	if out, err := exec.Command("/usr/bin/codesign", "--force", "--sign", "-", filepath.Join(dir, filepath.Base(app))).CombinedOutput(); err != nil {
		t.Fatalf("sign the clone of %s: %v: %s", app, err, out)
	}
	out, err := exec.Command("/usr/bin/getconf", "DARWIN_USER_TEMP_DIR").Output()
	if err != nil {
		t.Fatal(err)
	}
	b := &cloneBrowser{
		bin:     filepath.Join(dir, filepath.Base(app), "Contents", "MacOS", filepath.Base(bin)),
		control: filepath.Join(dir, "control"),
		root:    filepath.Join(filepath.Dir(filepath.Clean(strings.TrimSpace(string(out)))), "X"),
	}
	if b.info, err = os.Stat(b.bin); err != nil {
		t.Fatal(err)
	}
	writeScript(t, b.control, fmt.Sprintf(`#!/bin/bash
args=()
for a in "$@"; do
  case "$a" in --disable-features=*) a=${a//,MacAppCodeSignClone/}; a=${a//MacAppCodeSignClone/} ;; esac
  args+=("$a")
done
exec %q "${args[@]}"
`, b.bin))
	t.Cleanup(func() { b.removeCopies(t) })
	return b
}

func writeScript(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

// copies are the code-sign copies of b's executable.
func (b *cloneBrowser) copies(t *testing.T) []string {
	t.Helper()
	name := filepath.Base(b.bin)
	parents, err := filepath.Glob(filepath.Join(b.root, "*.code_sign_clone"))
	if err != nil {
		t.Fatal(err)
	}
	var dirs []string
	for _, parent := range parents {
		entries, err := os.ReadDir(parent)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			dir := filepath.Join(parent, e.Name())
			fi, err := os.Stat(filepath.Join(dir, name+".app.bundle", "Contents", "MacOS", name))
			if err == nil && os.SameFile(fi, b.info) {
				dirs = append(dirs, dir)
			}
		}
	}
	return dirs
}

// removeCopies removes b's copies, and no other browser's.
func (b *cloneBrowser) removeCopies(t *testing.T) {
	t.Helper()
	for _, dir := range b.copies(t) {
		if err := os.RemoveAll(dir); err != nil {
			t.Errorf("remove the copy %s: %v", dir, err)
		}
	}
}

// waitCopy polls for a control launch's copy and returns the time from
// start until it appeared.
func (b *cloneBrowser) waitCopy(t *testing.T, start time.Time) time.Duration {
	t.Helper()
	for deadline := time.Now().Add(cloneControlWait); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if len(b.copies(t)) > 0 {
			took := time.Since(start)
			t.Logf("the control's copy appeared after %s", took.Round(time.Millisecond))
			return took
		}
	}
	t.Fatalf("the control launch made no copy within %s: the real launch would prove nothing", cloneControlWait)
	return 0
}

// realWait is how long a real launch runs before it is judged: twice the
// time its control took to make a copy, and at least 5 seconds.
func realWait(control time.Duration) time.Duration {
	return max(2*control, 5*time.Second)
}

// wantNone fails t when b has a copy.
func (b *cloneBrowser) wantNone(t *testing.T, when string) {
	t.Helper()
	if left := b.copies(t); len(left) > 0 {
		t.Errorf("%s: code-sign copies %v", when, left)
	}
}

// start launches bin through New and closes it when t ends.
func (b *cloneBrowser) start(t *testing.T, bin string, webOnly bool) *Driver {
	t.Helper()
	d, err := New(Config{Headless: true, ChromeBin: bin, WebOnly: webOnly})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	return d
}

// browserPID is the process id of d's browser, local or web-only.
func browserPID(t *testing.T, d *Driver) int {
	t.Helper()
	l, ok := d.launcher.(interface{ PID() int })
	if !ok || l.PID() == 0 {
		t.Fatal("no launched browser")
	}
	return l.PID()
}

func signalPID(t *testing.T, pid int, sig syscall.Signal) {
	t.Helper()
	if err := syscall.Kill(pid, sig); err != nil {
		t.Fatalf("signal %v to the browser %d: %v", sig, pid, err)
	}
}

// Browsers Mason launches leave no code_sign_clone copy, against the real
// Chromium and, when installed, the real Chrome. Each launch path first runs
// as a control with the copy left on, which must make one.
func TestCodeSignClone_RealBrowser(t *testing.T) {
	t.Run("Chromium", func(t *testing.T) {
		useBrowserDir()
		bin, err := chromiumBin(chromiumDownload())
		if err != nil {
			t.Fatal(err)
		}
		testCodeSignClone(t, bin)
	})
	t.Run("Chrome", func(t *testing.T) {
		const bin = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
		if _, err := os.Stat(bin); err != nil {
			t.Skip("Google Chrome is not installed")
		}
		testCodeSignClone(t, bin)
	})
}

// ran is how long ago the browser whose wrapper writes dir/pids started, 0
// when it never did.
func ran(t *testing.T, dir string) time.Duration {
	t.Helper()
	fi, err := os.Stat(filepath.Join(dir, "pids"))
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return time.Since(fi.ModTime())
}

func testCodeSignClone(t *testing.T, installed string) {
	// One clone serves every case: macOS checks a new app bundle on its first
	// start, which takes seconds. Each case starts with no copy.
	b := newCloneBrowser(t, installed)
	t.Run("B1 a killed browser with the feature on leaves a copy", func(t *testing.T) {
		b.removeCopies(t)
		start := time.Now()
		d := b.start(t, b.control, false)
		b.waitCopy(t, start)
		pid := browserPID(t, d)
		signalPID(t, pid, syscall.SIGKILL)
		waitGone(t, []int{pid})
		if len(b.copies(t)) == 0 {
			t.Error("the killed browser left no copy")
		}
	})

	for _, mode := range []struct {
		name    string
		webOnly bool
	}{{"local", false}, {"web-only", true}} {
		t.Run("B2 close, "+mode.name, func(t *testing.T) {
			b.removeCopies(t)
			start := time.Now()
			control := b.start(t, b.control, mode.webOnly)
			took := b.waitCopy(t, start)
			_ = control.Close()
			b.removeCopies(t)

			d := b.start(t, b.bin, mode.webOnly)
			time.Sleep(realWait(took))
			b.wantNone(t, "while it runs")
			pid := browserPID(t, d)
			if err := d.Close(); err != nil {
				t.Errorf("close: %v", err)
			}
			waitGone(t, []int{pid})
			b.wantNone(t, "after the close")
		})
	}

	t.Run("B3 a close that ends in a kill", func(t *testing.T) {
		prev := closeBrowserWait
		closeBrowserWait = time.Second
		t.Cleanup(func() { closeBrowserWait = prev })
		b.removeCopies(t)
		// stopAndClose closes a browser that cannot answer.
		stopAndClose := func(d *Driver) {
			t.Helper()
			pid := browserPID(t, d)
			signalPID(t, pid, syscall.SIGSTOP)
			if err := d.Close(); err == nil || !strings.Contains(err.Error(), "it was killed") {
				t.Errorf("close of a stopped browser: %v, want one that says it was killed", err)
			}
			waitGone(t, []int{pid})
		}
		start := time.Now()
		control := b.start(t, b.control, false)
		took := b.waitCopy(t, start)
		stopAndClose(control)
		if len(b.copies(t)) == 0 {
			t.Error("the killed control left no copy")
		}
		b.removeCopies(t)

		d := b.start(t, b.bin, false)
		time.Sleep(realWait(took))
		stopAndClose(d)
		b.wantNone(t, "after the kill")
	})

	t.Run("B4 an abandoned launch", func(t *testing.T) {
		shortLaunch(t) // restores launchTimeout and launchAttempts
		launchAttempts = 1
		b.removeCopies(t)
		// launch runs bin through a wrapper that records its pid and
		// discards its output, so no DevTools URL arrives.
		launch := func(bin string, timeout time.Duration) (pidDir string, result chan error) {
			launchTimeout = timeout
			pidDir, result = t.TempDir(), make(chan error, 1)
			wrapper := filepath.Join(pidDir, "silent")
			writeScript(t, wrapper, fmt.Sprintf("#!/bin/bash\necho $$ >> %q\nexec %q \"$@\" >/dev/null 2>&1\n",
				filepath.Join(pidDir, "pids"), bin))
			go func() {
				d, err := New(Config{Headless: true, ChromeBin: wrapper})
				if err == nil {
					_ = d.Close()
				}
				result <- err
			}()
			return pidDir, result
		}
		start := time.Now()
		dir, result := launch(b.control, cloneControlWait)
		took := b.waitCopy(t, start)
		pids := fakePids(t, dir)
		browserTook := ran(t, dir) // without the time before the browser started
		signalPID(t, pids[0], syscall.SIGKILL)
		if err := <-result; err == nil {
			t.Error("the control launch succeeded without a DevTools URL")
		}
		waitGone(t, pids)
		b.removeCopies(t)

		// go-rod's guard waits for a lock port every go-rod on the Mac shares,
		// within the launch's time, so a launch whose browser started late
		// or never proves nothing and is made again.
		var lived time.Duration
		for try := 1; try <= 4 && lived <= browserTook; try++ {
			dir, result = launch(b.bin, time.Duration(try)*realWait(took))
			if err := <-result; !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("the abandoned launch: %v, want a deadline error", err)
			}
			if lived = ran(t, dir); lived > 0 {
				waitGone(t, fakePids(t, dir))
			}
			t.Logf("abandoned launch %d: its browser started %s before it ended", try, lived.Round(time.Millisecond))
		}
		if lived <= browserTook {
			t.Errorf("the browser ran for %s, no longer than the %s the control needed to make a copy", lived, browserTook)
		}
		b.wantNone(t, "after the abandoned launch")
	})
}
