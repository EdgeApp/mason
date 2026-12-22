package daemon

// codesignclone_darwin.go: the housekeeping step for the copies of their app
// bundle Chromium and Chrome make as they start on macOS (the
// MacAppCodeSignClone feature), so that an update cannot invalidate a
// running browser's signature on disk. A browser that is killed, or that
// loses the race with its killer on a clean exit, leaves its copy behind.
// Mason's own browsers make none (pkg/driver/browser/cdp).

import (
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const (
	// clonePrefix starts the name of every copy.
	clonePrefix = "code_sign_clone."
	// cloneStartSlack absorbs a clock correction between a browser's start
	// time and the creation time the file system gave its copy.
	cloneStartSlack = 10 * time.Minute
)

// cloneDirs are the directories under the clone root the sweep reads, each
// with the executable name (ps's ucomm) of the browser whose copies it holds.
var cloneDirs = []struct{ name, browser string }{
	{"org.chromium.Chromium.code_sign_clone", "Chromium"},
	{"com.google.Chrome.code_sign_clone", "Google Chrome"},
}

// Variable seams for tests.
var (
	getconfPath   = "/usr/bin/getconf"
	psPath        = "/bin/ps"
	browserStarts = readBrowserStarts
	// launchSettle is how long a sweep waits between unlinking the copies'
	// executables and deleting the rest: longer than a browser that started
	// from one of them needs to load its libraries.
	launchSettle = 5 * time.Second
	// cloneSweepMax is how many copies a sweep with a CloneBudget takes on:
	// about twice what a daemon's budget has time to delete, at some 60 ms a
	// copy. It keeps the unlinking before the first deletion, about 1 ms a
	// copy, to seconds whatever the backlog.
	cloneSweepMax = 4000
)

// codeSignClone is one copy on disk.
type codeSignClone struct {
	path    string
	browser string // the executable name of the browser that makes such copies
	created time.Time
}

// codeSignClones removes the copies no running browser can own. Nothing on
// disk ties a copy to a process, but a browser makes its copy after its
// process starts, so a copy older than every running browser of its kind is
// an orphan. CloneBudget bounds the removals, and with cloneSweepMax the
// unlinking before them; the next sweep continues.
func (s *sweeper) codeSignClones() {
	root, err := cloneRoot()
	if err != nil {
		logger.Warn("housekeeping: code-sign copies not swept: %v", err)
		return
	}
	old := oldClones(root, time.Now())
	if len(old) == 0 {
		return // the process list is read only when a copy is old enough to matter
	}
	starts, listed := browserStarts()
	reason := fmt.Sprintf("code-sign copy no running browser owns, over %v old; size not measured", orphanMaxAge)
	if !listed {
		reason = fmt.Sprintf("code-sign copy over %v old; size not measured", orphanMaxAgeNoPS)
	}
	var orphans []codeSignClone
	for _, c := range old {
		if listed {
			if start, running := starts[c.browser]; running && !c.created.Before(start.Add(-cloneStartSlack)) {
				continue
			}
		} else if time.Since(c.created) < orphanMaxAgeNoPS {
			continue
		}
		orphans = append(orphans, c)
	}
	budget := s.opts.CloneBudget
	if s.opts.DryRun {
		budget = 0
	}
	left := 0
	if budget > 0 && len(orphans) > cloneSweepMax {
		// The rest keep their executables too: a launch taken for one of
		// them finds a whole copy.
		left = len(orphans) - cloneSweepMax
		orphans = orphans[:cloneSweepMax]
	}
	began := time.Now()
	if !s.opts.DryRun && len(orphans) > 0 {
		for _, c := range orphans {
			unlinkExecutables(c.path)
		}
		time.Sleep(launchSettle)
	}
	for i, c := range orphans {
		// Checked after the first removal, so every sweep makes progress.
		if i > 0 && budget > 0 && time.Since(began) >= budget {
			left += len(orphans) - i
			break
		}
		// Unsized: a copy shares its blocks with the installed browser, so
		// its files' total says little about the space it frees.
		s.delete(c.path, 0, reason)
	}
	if left > 0 {
		logger.Info("housekeeping: %d code-sign copies left for the next sweep", left)
	}
}

// unlinkExecutables removes the executables of the copy at path, before any
// of the files they load. A copy's main executable is a hard link to the
// installed browser's, and macOS can take a browser launched from the
// installed path for the copy whose link was looked up last. A launch while
// that copy is half deleted then aborts for a missing library. Once the
// executable is gone no new launch is taken for the copy, and launchSettle
// lets one that already was finish loading. os.Root keeps a symlink in the
// copy from leading to a file outside it. An error is left to the removal of
// the copy, which meets it again.
func unlinkExecutables(path string) {
	root, err := os.OpenRoot(path)
	if err != nil {
		return
	}
	defer root.Close()
	names, _ := fs.Glob(root.FS(), "*/Contents/MacOS/*")
	for _, name := range names {
		_ = root.Remove(name)
	}
}

// oldClones lists the copies under root created at least orphanMaxAge
// before now. Only the copy's own directory has a time that says when it was
// made: the files inside carry the app bundle's.
func oldClones(root string, now time.Time) []codeSignClone {
	var old []codeSignClone
	for _, d := range cloneDirs {
		parent := filepath.Join(root, d.name)
		entries, err := os.ReadDir(parent)
		if err != nil && !os.IsNotExist(err) {
			logger.Warn("housekeeping: list code-sign copies: %v", err)
		}
		for _, e := range entries {
			if !e.IsDir() || len(e.Name()) <= len(clonePrefix) || !strings.HasPrefix(e.Name(), clonePrefix) {
				continue
			}
			fi, err := e.Info()
			if err != nil {
				continue // gone since the listing
			}
			created, ok := createdAt(fi)
			if ok && now.Sub(created) >= orphanMaxAge {
				old = append(old, codeSignClone{filepath.Join(parent, e.Name()), d.browser, created})
			}
		}
	}
	return old
}

// createdAt is when the file system made fi's file.
func createdAt(fi fs.FileInfo) (time.Time, bool) {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return time.Time{}, false
	}
	return time.Unix(st.Birthtimespec.Unix()), true
}

// cloneRoot is the directory browsers make their copies' directories in:
// EnvCodeSignCloneRoot, else X beside the per-user temporary directory the
// system reports. $TMPDIR can name another directory, so it is not used.
func cloneRoot() (string, error) {
	if root := os.Getenv(EnvCodeSignCloneRoot); root != "" {
		return root, nil
	}
	out, err := exec.Command(getconfPath, "DARWIN_USER_TEMP_DIR").Output()
	if err != nil {
		return "", fmt.Errorf("getconf DARWIN_USER_TEMP_DIR: %w", err)
	}
	tmp := strings.TrimSpace(string(out))
	if !filepath.IsAbs(tmp) {
		return "", fmt.Errorf("getconf DARWIN_USER_TEMP_DIR printed %q", tmp)
	}
	return filepath.Join(filepath.Dir(filepath.Clean(tmp)), "X"), nil
}

// readBrowserStarts lists the running processes and returns when the oldest
// browser of each name in cloneDirs started; false when they cannot be
// listed. It reads the kernel's executable names, never a command line.
func readBrowserStarts() (map[string]time.Time, bool) {
	cmd := exec.Command(psPath, "-axo", "lstart=,ucomm=")
	cmd.Env = append(os.Environ(), "LC_ALL=C", "TZ=UTC")
	out, err := cmd.Output()
	if err != nil {
		return nil, false
	}
	return parseBrowserStarts(string(out))
}

// parseBrowserStarts reads ps's "lstart ucomm" lines, in UTC. ucomm holds at
// most 16 characters, so a helper ("Google Chrome He") or another channel
// ("Google Chrome Be") never equals a browser's name. A list with no
// process, or with a line that does not parse, is unreadable: a browser
// could be missing from it.
func parseBrowserStarts(out string) (map[string]time.Time, bool) {
	starts := map[string]time.Time{}
	listed := false
	for _, line := range strings.Split(out, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if len(line) < len(time.ANSIC) {
			return nil, false
		}
		start, err := time.Parse(time.ANSIC, line[:len(time.ANSIC)])
		if err != nil {
			return nil, false
		}
		listed = true
		name := strings.TrimSpace(line[len(time.ANSIC):])
		for _, d := range cloneDirs {
			if first, seen := starts[name]; name == d.browser && (!seen || start.Before(first)) {
				starts[name] = start
			}
		}
	}
	return starts, listed
}
