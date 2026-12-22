package daemon

import (
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	chromiumClones = "org.chromium.Chromium.code_sign_clone"
	chromeClones   = "com.google.Chrome.code_sign_clone"
)

// cloneFixture is a clone root in a test's directory, swept with a process
// list the test chooses.
type cloneFixture struct {
	t     *testing.T
	root  string
	lists int // how often the process list was read
}

// newCloneFixture sets the clone root and a readable process list with the
// browsers in starts, each started that long ago.
func newCloneFixture(t *testing.T, starts map[string]time.Duration) *cloneFixture {
	t.Helper()
	f := &cloneFixture{t: t, root: filepath.Join(t.TempDir(), "X")}
	t.Setenv(EnvCodeSignCloneRoot, f.root)
	settle := launchSettle
	t.Cleanup(func() { launchSettle = settle })
	launchSettle = 0
	f.processes(starts, true)
	return f
}

func (f *cloneFixture) processes(starts map[string]time.Duration, listed bool) {
	real := browserStarts
	f.t.Cleanup(func() { browserStarts = real })
	browserStarts = func() (map[string]time.Time, bool) {
		f.lists++
		if !listed {
			return nil, false
		}
		m := map[string]time.Time{}
		for name, ago := range starts {
			m[name] = time.Now().Add(-ago)
		}
		return m, true
	}
}

// copy makes a copy created ago before now, its files as old as the copy.
func (f *cloneFixture) copy(parent, id string, ago time.Duration) string {
	f.t.Helper()
	dir := filepath.Join(f.root, parent, clonePrefix+id)
	writeFile(f.t, filepath.Join(dir, "Chromium.app.bundle", "Contents", "MacOS", "Chromium"), "x")
	ageTree(f.t, dir, ago) // an older modification time moves the creation time back too
	return dir
}

func (f *cloneFixture) sweep(opts SweepOptions) []string {
	f.t.Helper()
	opts.TempDir, opts.procArgs = f.t.TempDir(), noProcs
	return slices.Sorted(maps.Keys(removedPaths(Sweep(f.t.TempDir(), opts))))
}

// want checks which copies are gone and which stay after a sweep.
func (f *cloneFixture) want(swept, gone, stay []string) {
	f.t.Helper()
	if want := slices.Sorted(slices.Values(gone)); !slices.Equal(swept, want) {
		f.t.Errorf("swept %v, want %v", swept, want)
	}
	for _, p := range gone {
		if present(p) {
			f.t.Errorf("%s is still on disk", p)
		}
	}
	for _, p := range stay {
		if !present(p) {
			f.t.Errorf("%s was deleted", p)
		}
	}
}

// U4
func TestCodeSignClone_OrphanGoes(t *testing.T) {
	f := newCloneFixture(t, nil)
	old := []string{f.copy(chromiumClones, "a", 25*time.Hour), f.copy(chromeClones, "b", 25*time.Hour)}
	res := Sweep(t.TempDir(), SweepOptions{TempDir: t.TempDir(), procArgs: noProcs})
	want := []SweepEntry{}
	for _, p := range old {
		want = append(want, SweepEntry{Path: p, Reason: "code-sign copy no running browser owns, over 24h0m0s old; size not measured"})
	}
	if !slices.Equal(res.Removed, want) {
		t.Errorf("removed %+v, want %+v", res.Removed, want)
	}
	f.want(slices.Sorted(maps.Keys(removedPaths(res))), old, nil)
}

// U5
func TestCodeSignClone_RecentStays(t *testing.T) {
	f := newCloneFixture(t, nil)
	recent := f.copy(chromiumClones, "recent", 23*time.Hour)
	f.want(f.sweep(SweepOptions{}), nil, []string{recent})
	if f.lists != 0 {
		t.Errorf("the process list was read %d times with no copy old enough", f.lists)
	}

	// The directory's creation time decides, whatever its files' times say.
	oldFiles := f.copy(chromiumClones, "old-files", 25*time.Hour)
	recentOldFiles := f.copy(chromiumClones, "recent-old-files", 23*time.Hour)
	for _, dir := range []string{oldFiles, recentOldFiles} {
		ageTree(t, filepath.Join(dir, "Chromium.app.bundle"), 3*365*hkDay)
	}
	newFiles := f.copy(chromeClones, "new-files", 25*time.Hour)
	ageTree(t, filepath.Join(newFiles, "Chromium.app.bundle"), 0)
	f.want(f.sweep(SweepOptions{}), []string{oldFiles, newFiles}, []string{recent, recentOldFiles})
}

// U6
func TestCodeSignClone_LiveBrowserKeepsItsCopies(t *testing.T) {
	const started = 48 * time.Hour
	f := newCloneFixture(t, map[string]time.Duration{"Chromium": started})
	stay := []string{
		f.copy(chromiumClones, "later", 47*time.Hour),
		f.copy(chromiumClones, "same", started),
		f.copy(chromiumClones, "within-slack", started+5*time.Minute),
	}
	before := f.copy(chromiumClones, "before", started+11*time.Minute)
	f.want(f.sweep(SweepOptions{}), []string{before}, stay)

	// Of two running browsers the older decides.
	starts, ok := parseBrowserStarts(psLine(started, "Chromium") + psLine(72*time.Hour, "Chromium") + psLine(time.Hour, "Chromium"))
	if !ok {
		t.Fatal("the process list is unreadable")
	}
	f.processes(map[string]time.Duration{"Chromium": time.Since(starts["Chromium"])}, true)
	older := f.copy(chromiumClones, "between", 60*time.Hour)
	beforeBoth := f.copy(chromiumClones, "before-both", 73*time.Hour)
	f.want(f.sweep(SweepOptions{}), []string{beforeBoth}, append(stay, older))
}

// psLine is ps's line for a process started ago.
func psLine(ago time.Duration, name string) string {
	return fmt.Sprintf("%s     %-16s\n", time.Now().Add(-ago).UTC().Format(time.ANSIC), name)
}

// U7
func TestCodeSignClone_BrowserKeepsOnlyItsOwn(t *testing.T) {
	for running, parent := range map[string]string{"Google Chrome": chromeClones, "Chromium": chromiumClones} {
		t.Run(running, func(t *testing.T) {
			f := newCloneFixture(t, map[string]time.Duration{running: 48 * time.Hour})
			other := chromeClones
			if parent == chromeClones {
				other = chromiumClones
			}
			own := f.copy(parent, "a", 30*time.Hour)
			orphan := f.copy(other, "a", 30*time.Hour)
			f.want(f.sweep(SweepOptions{}), []string{orphan}, []string{own})
		})
	}
}

// U8
func TestCodeSignClone_UnreadableProcessList(t *testing.T) {
	f := newCloneFixture(t, nil)
	f.processes(nil, false)
	stay := []string{f.copy(chromiumClones, "young", 6*hkDay), f.copy(chromeClones, "young", 6*hkDay)}
	gone := []string{f.copy(chromiumClones, "old", 8*hkDay), f.copy(chromeClones, "old", 8*hkDay)}
	res := Sweep(t.TempDir(), SweepOptions{TempDir: t.TempDir(), procArgs: noProcs})
	f.want(slices.Sorted(maps.Keys(removedPaths(res))), gone, stay)
	for _, e := range res.Removed {
		if e.Reason != "code-sign copy over 168h0m0s old; size not measured" {
			t.Errorf("reason %q", e.Reason)
		}
	}
}

// U9
func TestCodeSignClone_OnlyCopiesAreCandidates(t *testing.T) {
	f := newCloneFixture(t, nil)
	f.want(f.sweep(SweepOptions{}), nil, nil) // no root
	gone := f.copy(chromiumClones, "a", 30*hkDay)
	f.want(f.sweep(SweepOptions{}), []string{gone}, []string{filepath.Join(f.root, chromiumClones)}) // no Chrome parent

	parent := filepath.Join(f.root, chromeClones)
	file := filepath.Join(parent, clonePrefix+"file")
	writeFile(t, file, "x")
	otherName := filepath.Join(parent, "something_else")
	noID := filepath.Join(parent, clonePrefix)
	otherParent := filepath.Join(f.root, "com.google.Chrome.beta.code_sign_clone", clonePrefix+"a")
	for _, dir := range []string{otherName, noID, otherParent} {
		writeFile(t, filepath.Join(dir, "f"), "x")
	}
	target := filepath.Join(t.TempDir(), "target")
	writeFile(t, filepath.Join(target, "f"), "x")
	link := filepath.Join(parent, clonePrefix+"link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	stay := []string{file, otherName, noID, otherParent, target, link}
	for _, p := range stay {
		ageTree(t, p, 30*hkDay)
	}
	f.want(f.sweep(SweepOptions{}), nil, append(stay, parent))

	// A parent that cannot be listed stops nothing.
	if err := os.RemoveAll(filepath.Join(f.root, chromiumClones)); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(f.root, chromiumClones), "a file")
	gone = f.copy(chromeClones, "a", 30*hkDay)
	f.want(f.sweep(SweepOptions{}), []string{gone}, stay)
}

// A copy that cannot be deleted is not reported, and the others still go.
func TestCodeSignClone_UndeletableCopy(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	f := newCloneFixture(t, nil)
	stuck := f.copy(chromiumClones, "a", 30*hkDay)
	locked := filepath.Join(stuck, "Chromium.app.bundle", "Contents", "MacOS")
	if err := os.Chmod(locked, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o755) })
	gone := f.copy(chromiumClones, "b", 30*hkDay)
	f.want(f.sweep(SweepOptions{}), []string{gone}, []string{stuck})
}

// U10
func TestCodeSignClone_DryRun(t *testing.T) {
	f := newCloneFixture(t, map[string]time.Duration{"Chromium": 48 * time.Hour})
	old := []string{f.copy(chromiumClones, "a", 50*time.Hour), f.copy(chromeClones, "b", 25*time.Hour)}
	stay := []string{f.copy(chromiumClones, "live", 30*time.Hour), f.copy(chromeClones, "recent", time.Hour)}
	listed := f.sweep(SweepOptions{DryRun: true})
	for _, p := range append(old, stay...) {
		if !present(p) {
			t.Errorf("the dry run deleted %s", p)
		}
	}
	swept := f.sweep(SweepOptions{})
	f.want(swept, old, stay)
	if !slices.Equal(listed, swept) {
		t.Errorf("the dry run listed %v, the sweep removed %v", listed, swept)
	}
}

// U11
func TestCodeSignClone_ParseBrowserStarts(t *testing.T) {
	const ps = "Sat Dec 19 22:49:14 2026     Chromium        \n" +
		"Sun Dec  6 01:02:03 2026     Google Chrome   \n" +
		"Mon Dec 21 16:41:20 2026     Chromium        \n" +
		"Tue Dec  1 00:00:00 2026     Chromium Helper \n" +
		"Tue Dec  1 00:00:00 2026     Google Chrome He\n" +
		"Tue Dec  1 00:00:00 2026     Google Chrome Be\n" +
		"Tue Dec  1 00:00:00 2026     Google Chrome Ca\n" +
		"Tue Dec  1 00:00:00 2026     launchd         \n\n"
	want := map[string]time.Time{
		"Chromium":      time.Date(2026, 12, 19, 22, 49, 14, 0, time.UTC),
		"Google Chrome": time.Date(2026, 12, 6, 1, 2, 3, 0, time.UTC),
	}
	if got, ok := parseBrowserStarts(ps); !ok || !maps.Equal(got, want) {
		t.Errorf("parsed %v, %v; want %v", got, ok, want)
	}
	if got, ok := parseBrowserStarts("Tue Dec  1 00:00:00 2026     launchd\n"); !ok || len(got) != 0 {
		t.Errorf("no browser: %v, %v; want a readable, empty list", got, ok)
	}
	for name, out := range map[string]string{
		"empty":     "",
		"blank":     "\n  \n",
		"short":     ps + "Chromium\n",
		"malformed": ps + "the 19th of December, 2026     Chromium\n",
	} {
		if got, ok := parseBrowserStarts(out); ok {
			t.Errorf("%s: read as %v, want unreadable", name, got)
		}
	}
}

func TestCodeSignClone_ReadBrowserStarts(t *testing.T) {
	if _, ok := readBrowserStarts(); !ok {
		t.Error("this Mac's process list is unreadable")
	}
	real := psPath
	t.Cleanup(func() { psPath = real })
	// It asks for UTC and the C locale, whatever the caller has.
	t.Setenv("TZ", "Asia/Tokyo")
	t.Setenv("LC_ALL", "ja_JP.UTF-8")
	psPath = fakeTool(t, `[ "$LC_ALL $TZ $*" = "C UTC -axo lstart=,ucomm=" ] && echo "Sat Dec 19 22:49:14 2026     Chromium"`)
	if got, ok := readBrowserStarts(); !ok || len(got) != 1 {
		t.Errorf("read %v, %v", got, ok)
	}
	for _, script := range []string{"exit 1", "exit 0"} {
		psPath = fakeTool(t, script)
		if got, ok := readBrowserStarts(); ok {
			t.Errorf("ps %q: read as %v, want unreadable", script, got)
		}
	}
}

// fakeTool writes a shell script and returns its path.
func fakeTool(t *testing.T, script string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "tool")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// U12. It computes the real root and never sweeps it.
func TestCodeSignClone_Root(t *testing.T) {
	t.Setenv(EnvCodeSignCloneRoot, "/scratch/X")
	if got, err := cloneRoot(); err != nil || got != "/scratch/X" {
		t.Errorf("cloneRoot() = %q, %v; want the variable's", got, err)
	}
	t.Setenv(EnvCodeSignCloneRoot, "")
	real := getconfPath
	t.Cleanup(func() { getconfPath = real })
	t.Setenv("TMPDIR", t.TempDir()) // not where browsers make copies
	if got, err := cloneRoot(); err != nil || !strings.HasPrefix(got, "/var/folders/") || filepath.Base(got) != "X" {
		t.Errorf("cloneRoot() = %q, %v; want X in this user's /var/folders directory", got, err)
	}
	getconfPath = fakeTool(t, `[ "$1" = DARWIN_USER_TEMP_DIR ] && echo /var/folders/ab/cd/T/`)
	if got, err := cloneRoot(); err != nil || got != "/var/folders/ab/cd/X" {
		t.Errorf("cloneRoot() = %q, %v", got, err)
	}
	for _, script := range []string{"exit 1", "exit 0"} {
		getconfPath = fakeTool(t, script)
		if got, err := cloneRoot(); err == nil {
			t.Errorf("getconf %q: cloneRoot() = %q, want an error", script, got)
		}
		if res := Sweep(t.TempDir(), SweepOptions{TempDir: t.TempDir(), procArgs: noProcs}); len(res.Removed) != 0 {
			t.Errorf("getconf %q: swept %v", script, res.Removed)
		}
	}
}

// U13
func TestCodeSignClone_ReadsTheProcessListOnce(t *testing.T) {
	f := newCloneFixture(t, nil)
	var gone, stay []string
	for _, parent := range []string{chromiumClones, chromeClones} {
		for i := range 3 {
			gone = append(gone, f.copy(parent, fmt.Sprintf("old%d", i), 30*time.Hour))
			stay = append(stay, f.copy(parent, fmt.Sprintf("new%d", i), time.Hour))
		}
	}
	f.want(f.sweep(SweepOptions{}), gone, stay)
	if f.lists != 1 {
		t.Errorf("the process list was read %d times, want once", f.lists)
	}
}

// U14
func TestCodeSignClone_Budget(t *testing.T) {
	f := newCloneFixture(t, nil)
	fill := func() []string {
		return []string{f.copy(chromeClones, "c", 25*time.Hour), f.copy(chromiumClones, "a", 25*time.Hour), f.copy(chromiumClones, "b", 25*time.Hour)}
	}
	all := fill()
	home := t.TempDir()
	sweep := func(opts SweepOptions) int {
		t.Helper()
		opts.TempDir, opts.procArgs = t.TempDir(), noProcs
		res := Sweep(home, opts) // one home: a sweep that kept the lock would make the next one Skipped
		if res.Skipped {
			t.Fatal("the sweep before still holds the housekeeping lock")
		}
		return len(res.Removed)
	}
	if n := sweep(SweepOptions{DryRun: true, CloneBudget: 1}); n != 3 {
		t.Errorf("a dry run listed %d copies under a budget, want 3", n)
	}
	for left := 2; left >= 0; left-- {
		if n := sweep(SweepOptions{CloneBudget: 1}); n != 1 {
			t.Errorf("a sweep past its budget removed %d copies, want 1", n)
		}
		n := 0
		for _, p := range all {
			if present(p) {
				n++
			}
		}
		if n != left {
			t.Errorf("%d copies left, want %d", n, left)
		}
	}
	fill()
	if n := sweep(SweepOptions{}); n != 3 {
		t.Errorf("a sweep with no budget removed %d copies, want 3", n)
	}
	if got := (&Server{}).sweepOptions().CloneBudget; got != 2*time.Minute {
		t.Errorf("a daemon's budget is %v, want 2m", got)
	}
}

// Every orphan a sweep takes on loses its executable, a hard link to the
// installed browser's, before any copy is deleted; the browser itself, also
// one a symlink in a copy names, stays.
func TestCodeSignClone_ExecutablesGoFirst(t *testing.T) {
	f := newCloneFixture(t, nil)
	const macOS = "Chromium.app.bundle/Contents/MacOS"
	app := filepath.Join(t.TempDir(), "Chromium.app")
	installed := filepath.Join(app, "Contents", "MacOS", "Chromium")
	writeFile(t, installed, "browser")
	var copies []string
	for _, id := range []string{"a", "b"} {
		dir := f.copy(chromiumClones, id, 25*time.Hour)
		exe := filepath.Join(dir, macOS, "Chromium")
		if err := os.Remove(exe); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(installed, exe); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(app, filepath.Join(dir, "Linked.app")); err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(dir, "Chromium.app.bundle", "Contents", "Frameworks", "lib"), "x")
		copies = append(copies, dir)
	}
	recent := filepath.Join(f.copy(chromiumClones, "recent", time.Hour), macOS, "Chromium")

	f.sweep(SweepOptions{DryRun: true})
	for _, dir := range copies {
		if !present(filepath.Join(dir, macOS, "Chromium")) {
			t.Errorf("a dry run unlinked %s's executable", dir)
		}
	}
	f.want(f.sweep(SweepOptions{CloneBudget: 1}), copies[:1], []string{
		installed, recent, filepath.Join(copies[1], "Chromium.app.bundle", "Contents", "Frameworks", "lib")})
	if present(filepath.Join(copies[1], macOS, "Chromium")) {
		t.Error("the copy left for the next sweep still has its executable")
	}
	f.want(f.sweep(SweepOptions{}), copies[1:], []string{installed, recent})
}

// A sweep with a budget unlinks and deletes at most cloneSweepMax copies,
// leaves the rest whole and counts them in the log. One without a budget, and
// a dry run, take them all.
func TestCodeSignClone_BudgetBoundsTheUnlinking(t *testing.T) {
	f := newCloneFixture(t, nil)
	most := cloneSweepMax
	t.Cleanup(func() { cloneSweepMax = most })
	cloneSweepMax = 2
	log := daemonLog(t)
	var copies []string
	for _, id := range []string{"a", "b", "c", "d", "e"} {
		copies = append(copies, f.copy(chromiumClones, id, 25*time.Hour))
	}
	exe := func(dir string) string {
		return filepath.Join(dir, "Chromium.app.bundle", "Contents", "MacOS", "Chromium")
	}
	if listed := f.sweep(SweepOptions{DryRun: true, CloneBudget: time.Hour}); !slices.Equal(listed, copies) {
		t.Errorf("the dry run listed %v, want all of %v", listed, copies)
	}
	f.want(f.sweep(SweepOptions{CloneBudget: time.Hour}), copies[:2], []string{exe(copies[2]), exe(copies[3]), exe(copies[4])})
	if got := log(); !strings.Contains(got, "3 code-sign copies left for the next sweep") {
		t.Errorf("the log does not count the 3 copies left:\n%s", got)
	}
	// A budget that ends first counts the unlinked copy it left as well.
	f.want(f.sweep(SweepOptions{CloneBudget: 1}), copies[2:3], []string{copies[3], exe(copies[4])})
	if got := log(); !strings.Contains(got, "2 code-sign copies left for the next sweep") {
		t.Errorf("the log does not count the 2 copies left:\n%s", got)
	}
	cloneSweepMax = 1
	f.want(f.sweep(SweepOptions{}), copies[3:], nil)
}

// A launch taken for a copy just before its executable went still finds the
// libraries: they stay for launchSettle, also when the copy is the only one.
// A sweep that deletes nothing does not wait.
func TestCodeSignClone_LibrariesOutliveTheExecutable(t *testing.T) {
	f := newCloneFixture(t, nil)
	recent := f.copy(chromiumClones, "recent", time.Hour)
	launchSettle = time.Hour // a sweep that waited would time the test out
	f.want(f.sweep(SweepOptions{}), nil, []string{recent})
	dir := f.copy(chromiumClones, "a", 25*time.Hour)
	if listed := f.sweep(SweepOptions{DryRun: true}); !slices.Equal(listed, []string{dir}) {
		t.Errorf("the dry run listed %v", listed)
	}
	launchSettle = time.Second

	exe := filepath.Join(dir, "Chromium.app.bundle", "Contents", "MacOS", "Chromium")
	lib := filepath.Join(dir, "Chromium.app.bundle", "Contents", "Frameworks", "lib")
	writeFile(t, lib, "x")
	ageTree(t, dir, 25*time.Hour)
	unlinked := make(chan time.Time, 1)
	go func() {
		for present(exe) {
			time.Sleep(time.Millisecond)
		}
		unlinked <- time.Now()
	}()
	libGone := make(chan time.Time, 1)
	go func() {
		for present(lib) {
			time.Sleep(time.Millisecond)
		}
		libGone <- time.Now()
	}()
	f.want(f.sweep(SweepOptions{}), []string{dir}, []string{recent})
	if kept := (<-libGone).Sub(<-unlinked); kept < launchSettle/2 {
		t.Errorf("the library went %v after the executable, want about %v", kept, launchSettle)
	}
}
