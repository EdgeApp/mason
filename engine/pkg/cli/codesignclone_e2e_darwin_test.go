package cli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// beforeEveryBrowser is an age older than 30 days and than every Chromium
// and Chrome running on this Mac, whose copies the real process list would
// otherwise protect.
func beforeEveryBrowser(t *testing.T) time.Duration {
	t.Helper()
	cmd := exec.Command("/bin/ps", "-axo", "lstart=,ucomm=")
	cmd.Env = append(os.Environ(), "LC_ALL=C", "TZ=UTC")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	age := 30 * 24 * time.Hour
	for _, line := range strings.Split(string(out), "\n") {
		if name := strings.TrimSpace(line[min(len(line), len(time.ANSIC)):]); name != "Chromium" && name != "Google Chrome" {
			continue
		}
		start, err := time.Parse(time.ANSIC, line[:len(time.ANSIC)])
		if err != nil {
			t.Fatal(err)
		}
		age = max(age, time.Since(start)+24*time.Hour)
	}
	return age
}

// The real binary's gc and a daemon's own sweep remove the orphaned
// code-sign copies of a fixture root, and keep the recent ones.
func TestE2E_CodeSignClones(t *testing.T) {
	e := newE2E(t)
	root := filepath.Join(e.cwd, "clones")
	env := []string{daemon.EnvCodeSignCloneRoot + "=" + root}
	age := beforeEveryBrowser(t)
	parents := []string{"com.google.Chrome.code_sign_clone", "org.chromium.Chromium.code_sign_clone"}
	fixture := func(id string, ago time.Duration) (dirs []string) {
		t.Helper()
		for _, parent := range parents {
			dir := filepath.Join(root, parent, "code_sign_clone."+id)
			macOS := filepath.Join(dir, "Browser.app.bundle", "Contents", "MacOS")
			if err := os.MkdirAll(macOS, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(macOS, "Browser"), []byte("x"), 0o755); err != nil {
				t.Fatal(err)
			}
			created := time.Now().Add(-ago)
			if err := os.Chtimes(dir, created, created); err != nil { // moves the creation time back too
				t.Fatal(err)
			}
			dirs = append(dirs, dir)
		}
		return dirs
	}
	there := func(dirs []string) (n int) {
		for _, dir := range dirs {
			if _, err := os.Stat(dir); err == nil {
				n++
			}
		}
		return n
	}
	old, recent := fixture("old", age), fixture("recent", time.Hour)

	r := e.okEnv(env, "gc", "--dry-run", "--json")
	var out struct {
		GC daemon.SweepResult `json:"gc"`
	}
	if err := json.Unmarshal([]byte(r.stdout), &out); err != nil {
		t.Fatalf("gc --json: %v\n%s", err, r.stdout)
	}
	var listed []string
	for _, x := range out.GC.Removed {
		listed = append(listed, x.Path)
		if x.Size != 0 || !strings.Contains(x.Reason, "size not measured") {
			t.Errorf("listed %+v", x)
		}
	}
	slices.Sort(listed)
	if !slices.Equal(listed, old) || there(old) != 2 {
		t.Fatalf("dry run listed %v and left %d of 2 old copies; want %v listed", listed, there(old), old)
	}

	r = e.okEnv(env, "gc")
	for _, dir := range old {
		if !strings.Contains(r.stdout, "Deleted "+dir+" (0 B): code-sign copy no running browser owns, over 24h0m0s old") {
			t.Errorf("gc did not name %s:\n%s", dir, r.stdout)
		}
	}
	if there(old) != 0 || there(recent) != 2 {
		t.Errorf("gc left %d old copies and %d of 2 recent ones", there(old), there(recent))
	}
	if r = e.okEnv(env, "gc"); !strings.Contains(r.stdout, "Deleted 0 path(s)") {
		t.Errorf("a second gc: %s", r.stdout)
	}

	// A daemon's own sweep.
	old = fixture("old2", age)
	e.okEnv(append(env, daemon.EnvHousekeepingInterval+"=1s"), "tapOn", "Login", "--device", "mock-1", "--platform", "mock")
	for deadline := time.Now().Add(30 * time.Second); there(old) > 0 && time.Now().Before(deadline); {
		time.Sleep(200 * time.Millisecond)
	}
	if there(old) != 0 || there(recent) != 2 {
		t.Errorf("the daemon's sweep left %d old copies and %d of 2 recent ones", there(old), there(recent))
	}
	// The daemon logs each copy just after it is gone.
	logFile := filepath.Join(e.home, "run", "default", "daemon.log")
	var log []byte
	named := func() bool {
		log, _ = os.ReadFile(logFile)
		return !slices.ContainsFunc(old, func(dir string) bool {
			return !strings.Contains(string(log), "housekeeping: deleted "+dir)
		})
	}
	for deadline := time.Now().Add(30 * time.Second); !named() && time.Now().Before(deadline); {
		time.Sleep(200 * time.Millisecond)
	}
	if !named() {
		t.Errorf("the daemon log does not name %v:\n%s", old, log)
	}
}
