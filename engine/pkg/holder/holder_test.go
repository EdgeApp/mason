package holder

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
)

// TestMain runs the package's tests under a temporary HOME (internal/testhome).
func TestMain(m *testing.M) { testhome.Main(m) }

const (
	idA = "hs_aaaaaaaaaaaaaaaaaaaaaaaaaa"
	idB = "hs_bbbbbbbbbbbbbbbbbbbbbbbbbb"

	masterA = "https://a.example"
	masterB = "https://b.example"
	hostOfA = "https://host.example"
)

var keyK, keyL = KeyFingerprint("k"), KeyFingerprint("l")

func save(t *testing.T, dir string, files ...File) {
	t.Helper()
	for _, f := range files {
		if err := Save(dir, f); err != nil {
			t.Fatal(err)
		}
	}
}

func saved(t *testing.T, dir string, pid int, origin, key string) *File {
	t.Helper()
	f, err := Read(dir, pid, origin, key)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func remove(t *testing.T, dir string, f File) {
	t.Helper()
	if err := Remove(dir, f); err != nil {
		t.Fatal(err)
	}
}

func sessionsIn(t *testing.T, dir string) []File {
	t.Helper()
	all, unread, err := files(dir)
	if err != nil || len(unread) != 0 {
		t.Fatal(err, unread)
	}
	return all
}

func pathsIn(t *testing.T, dir string) []string {
	t.Helper()
	found, err := paths(dir)
	if err != nil {
		t.Fatal(err)
	}
	return found
}

// unreadable puts at path what is there and cannot be read as a file, by
// root either.
func unreadable(t *testing.T, path string) {
	t.Helper()
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
}

// table is a look over procs, and how often it was asked.
func table(procs map[int]Process, err error) (func(int) (*Process, error), *int) {
	n := new(int)
	return func(pid int) (*Process, error) {
		*n++
		if p, ok := procs[pid]; ok && err == nil {
			return &p, nil
		}
		return nil, err
	}, n
}

func TestResolve_Environment(t *testing.T) {
	never := func() ([][]File, error) { t.Error("looked for files"); return nil, nil }
	t.Setenv(Env, idB)
	if id, err := resolve(masterA, "k", never); id != idB || err != nil {
		t.Errorf("the environment wins: %q %v", id, err)
	}
	for _, bad := range []string{"hs_short", "HS_" + idA[3:], idA + "a", "x"} {
		t.Setenv(Env, bad)
		var de *daemon.Error
		if id, err := resolve(masterA, "k", never); id != "" || !errors.As(err, &de) || de.Code != daemon.CodeUsage || !strings.Contains(de.Message, Env) {
			t.Errorf("%s=%q: %q %v", Env, bad, id, err)
		}
	}
}

func TestResolve_AncestorFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	t.Setenv(Env, "")
	parent := os.Getppid()
	const grand, great = 900001, 900002
	chain := map[int]Process{parent: {Parent: grand, Started: "p"}, grand: {Parent: great, Started: "g"}, great: {Parent: 1, Started: "gg"}, 1: {Started: "one"}}
	loop := map[int]Process{parent: {Parent: grand, Started: "p"}, grand: {Parent: parent, Started: "g"}}
	at := func(id string, pid int, started, url string) File {
		return File{ID: id, PID: pid, Started: started, URL: url, Key: keyK}
	}
	atL := func(id string, pid int, started, url string) File {
		return File{ID: id, PID: pid, Started: started, URL: url, Key: keyL}
	}
	idC := NewID()
	for _, tc := range []struct {
		name   string
		files  []File
		raw    map[string]string
		procs  map[int]Process
		err    error
		origin string
		want   string
		// refused is part of the error.
		refused string
	}{
		{name: "a grandparent's", files: []File{at(idA, great, "gg", masterA)}, procs: chain, want: idA},
		{name: "process 1's, in a container", files: []File{at(idA, 1, "one", masterA)}, procs: chain, want: idA},
		{name: "the nearest", files: []File{at(idA, great, "gg", masterA), at(idB, grand, "g", masterA)}, procs: chain, want: idB},
		{name: "a reused pid's is passed over", files: []File{at(idA, great, "gg", masterA), at(idB, grand, "earlier", masterA)}, procs: chain, want: idA},
		{name: "a stranger's", files: []File{at(idA, 900009, "s", masterA)}, procs: chain},
		{name: "not a holder file", raw: map[string]string{Path("", grand, masterA, keyK): "{"}, procs: chain},
		{name: "a bad id", raw: map[string]string{Path("", grand, masterA, keyK): `{"id":"hs_x","pid":900001,"started":"g","url":"` + masterA + `","key":"` + keyK + `"}`}, procs: chain},
		{name: "another pid's under this name", raw: map[string]string{Path("", grand, masterA, keyK): `{"id":"` + idA + `","pid":7,"started":"g","url":"` + masterA + `","key":"` + keyK + `"}`}, procs: chain},
		{name: "a parent that is gone", files: []File{at(idA, great, "gg", masterA)}, procs: map[int]Process{}},
		{name: "a loop of parents", files: []File{at(idA, great, "gg", masterA)}, procs: loop},
		{name: "in a loop of parents", files: []File{at(idA, grand, "g", masterA)}, procs: loop, want: idA},
		{name: "processes that cannot be looked at", files: []File{at(idA, parent, "p", masterA)}, err: errors.New("not permitted"), refused: "not permitted"},
		{name: "each master its own", files: []File{at(idA, great, "gg", masterA), at(idB, great, "gg", masterB)}, procs: chain, origin: masterB, want: idB},
		{name: "a master's own from further up", files: []File{at(idA, great, "gg", masterA), at(idB, grand, "g", masterB)}, procs: chain, want: idA},
		{name: "a host's address takes its master's", files: []File{at(idA, great, "gg", masterA)}, procs: chain, origin: hostOfA, want: idA},
		{name: "another key's at the same master", files: []File{atL(idB, grand, "g", masterA)}, procs: chain},
		{name: "each key its own", files: []File{atL(idB, great, "gg", masterA), at(idA, great, "gg", masterA)}, procs: chain, want: idA},
		{name: "another key's from nearer", files: []File{atL(idB, grand, "g", masterA), at(idA, great, "gg", masterA)}, procs: chain, want: idA},
		{name: "a host's address takes the session of its key", files: []File{at(idA, great, "gg", masterA), atL(idB, great, "gg", masterB), atL(idC, grand, "g", masterB)}, procs: chain, origin: hostOfA, want: idA},
		{name: "a master this key has no session at", files: []File{atL(idA, great, "gg", masterA), atL(idB, great, "gg", masterB)}, procs: chain, origin: hostOfA},
		{name: "a host's address with two masters'", files: []File{at(idA, great, "gg", masterA), at(idB, great, "gg", masterB)}, procs: chain, origin: hostOfA, refused: "none at " + hostOfA},
		{name: "a host's address takes the nearest agent's", files: []File{at(idA, great, "gg", masterA), at(idB, great, "gg", masterB), at(idC, grand, "g", masterB)}, procs: chain, origin: hostOfA, want: idC},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			save(t, dir, tc.files...)
			for name, body := range tc.raw {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.origin == "" {
				tc.origin = masterA
			}
			look, _ := table(tc.procs, tc.err)
			r := resolver{root: dir, dir: dir, look: look}
			id, err := resolve(tc.origin, "k", r.ancestors)
			var de *daemon.Error
			if tc.refused != "" {
				if id != "" || !errors.As(err, &de) || de.Code != daemon.CodeUsage || !strings.Contains(de.Message, tc.refused) || !strings.Contains(de.Message, Env) {
					t.Errorf("%q %v, want refused: %s", id, err, tc.refused)
				}
			} else if id != tc.want || err != nil {
				t.Errorf("%q %v; want %q", id, err, tc.want)
			}
			f, ferr := r.find(tc.origin, "k")
			if (ferr != nil) != (err != nil) || (f != nil) != (tc.want != "") || (f != nil && (f.ID != tc.want || f.File == nil || f.FromEnv)) {
				t.Errorf("find: %+v %v", f, ferr)
			}
		})
	}
}

func TestAncestors_NoFilesLooksAtNothing(t *testing.T) {
	for _, dir := range []string{"", filepath.Join(t.TempDir(), "missing"), t.TempDir()} {
		look, asked := table(nil, errors.New("asked"))
		if near, err := (resolver{root: dir, dir: dir, look: look}).ancestors(); near != nil || err != nil || *asked != 0 {
			t.Errorf("dir %q: %v %v, asked %d times", dir, near, err, *asked)
		}
	}
}

// Where this computer's own files cannot be told from another's, a command
// goes on only when there are none at all.
func TestAncestors_UnknownComputer(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	r := resolver{root: filepath.Join(t.TempDir(), "holders"), err: errors.New("no /proc here")}
	if near, err := r.ancestors(); near != nil || err != nil {
		t.Errorf("no files: %v %v", near, err)
	}
	if err := os.MkdirAll(filepath.Join(r.root, "other"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := r.ancestors(); err == nil || !strings.Contains(err.Error(), "no /proc here") {
		t.Errorf("with files: %v", err)
	}
}

// Find reaches this process's own ancestor through the real processes.
func TestFind_RealProcesses(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv(Env, "")
	dir := Dir()
	if filepath.Dir(dir) != filepath.Join(home, ".mason", "holders") || dir != Dir() {
		t.Fatalf("dir %q, then %q", dir, Dir())
	}
	if f, err := Find(masterA, "k"); err != nil || f != nil {
		t.Errorf("none: %+v %v", f, err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	self, err := Look(os.Getpid())
	if err != nil || self == nil || self.Parent != os.Getppid() || self.Exited || !strings.HasPrefix(filepath.Base(os.Args[0]), self.Name) {
		t.Fatalf("self %+v %v", self, err)
	}
	mine := File{ID: idA, PID: os.Getppid(), Started: StartedAt(os.Getppid()), URL: masterA, Key: keyK}
	other := File{ID: idB, PID: 900001, Started: "s", Beater: 7, URL: masterA}
	save(t, dir, mine, other)
	if f, err := Find(masterA, "k"); err != nil || f == nil || f.ID != idA || f.FromEnv || *f.File != mine {
		t.Errorf("from the file: %+v %v", f, err)
	}
	t.Setenv(Env, idB)
	if f, err := Find(masterB, "k"); err != nil || f == nil || f.ID != idB || !f.FromEnv || f.File == nil || *f.File != other {
		t.Errorf("from the environment, with its file: %+v %v", f, err)
	}
	t.Setenv(Env, NewID())
	if f, err := Find(masterA, "k"); err != nil || f == nil || f.File != nil {
		t.Errorf("from the environment alone: %+v %v", f, err)
	}
	t.Setenv(Env, "nope")
	if f, err := Find(masterA, "k"); err == nil || f != nil {
		t.Errorf("malformed: %+v %v", f, err)
	}
	t.Setenv("HOME", "")
	if d := Dir(); d != "" {
		t.Errorf("no home: %q", d)
	}
}

func TestSaveRead(t *testing.T) {
	dir := t.TempDir()
	f := File{ID: idA, PID: 900001, Started: "s", Beater: 5, BeaterStarted: "b", URL: masterA, Key: keyK}
	save(t, dir, f)
	if got := saved(t, dir, f.PID, masterA, keyK); got == nil || *got != f {
		t.Errorf("%+v", got)
	}
	if got := saved(t, dir, f.PID, masterB, keyK); got != nil {
		t.Errorf("another master's: %+v", got)
	}
	if got := saved(t, dir, f.PID, masterA, keyL); got != nil {
		t.Errorf("another key's: %+v", got)
	}
	// A session under each key, and neither key in the directory.
	l := f
	l.ID, l.Key = idB, keyL
	save(t, dir, l)
	if got := sessionsIn(t, dir); len(got) != 2 {
		t.Errorf("under two keys: %+v", got)
	}
	remove(t, dir, l)
	if st, err := os.Stat(Path(dir, f.PID, masterA, keyK)); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("mode: %v %v", st, err)
	}
	remove(t, dir, File{ID: idB, PID: f.PID, URL: masterA, Key: keyK})
	if saved(t, dir, f.PID, masterA, keyK) == nil {
		t.Error("another session's end removed the file")
	}
	remove(t, dir, f)
	remove(t, dir, f)
	if saved(t, dir, f.PID, masterA, keyK) != nil {
		t.Error("the file stayed")
	}
	if err := Save(filepath.Join(dir, "missing"), f); err == nil {
		t.Error("saved into no directory")
	}
}

// A session that begins while the one before it is removed keeps its file: it
// takes the file before Remove looks, or after it has deleted.
func TestRemove_StartMeanwhile(t *testing.T) {
	dir := t.TempDir()
	old := File{ID: idA, PID: 900001, Started: "s", URL: masterA, Key: keyK}
	next := old
	next.ID = idB
	save(t, dir, old)
	t.Cleanup(func() { removeFile = os.Remove })
	waits := false
	removeFile = func(path string) error {
		// The start comes here, after the look and before the deletion.
		lock, err := fsage.TryLockFile(filepath.Join(dir, ".lock"))
		if waits = errors.Is(err, fsage.ErrLocked); !waits {
			if err != nil {
				t.Fatal(err)
			}
			save(t, dir, next)
			fsage.UnlockFile(lock)
		}
		return os.Remove(path)
	}
	remove(t, dir, old)
	if waits {
		if err := Locked(dir, func() error { return Save(dir, next) }); err != nil {
			t.Fatal(err)
		}
	}
	if f := saved(t, dir, old.PID, old.URL, old.Key); f == nil || f.ID != next.ID {
		t.Errorf("the new session's file: %+v", f)
	}
	// Removing the old one again leaves the new one's.
	remove(t, dir, old)
	if f := saved(t, dir, old.PID, old.URL, old.Key); f == nil || f.ID != next.ID {
		t.Errorf("after a second removal: %+v", f)
	}
	// Where there is no directory there is no file; one not known is an error.
	remove(t, filepath.Join(dir, "missing"), old)
	if err := Remove("", old); err == nil {
		t.Error("removed from no directory")
	}
}

// Prune looks at this computer's processes alone: another's files, in a home
// they share, go only once no beater has touched them for a month.
func TestPrune(t *testing.T) {
	root := t.TempDir()
	dir, busy, idle := filepath.Join(root, "here"), filepath.Join(root, "busy"), filepath.Join(root, "idle")
	live := File{ID: idA, PID: 900002, Started: "s", URL: masterA}
	unseen := File{ID: idA, PID: 900005, Started: "s", URL: masterA}
	gone := File{ID: idB, PID: 900004, Started: "s", URL: masterA}
	for _, d := range []string{dir, busy, idle} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
		save(t, d, gone)
	}
	save(t, dir, live, unseen, File{ID: idA, PID: 900003, Started: "earlier", URL: masterA})
	bad := filepath.Join(dir, "bad.json")
	if err := os.WriteFile(bad, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	long := now.Add(-unusedKeep - time.Hour)
	for _, d := range []string{busy, idle, dir} {
		for _, path := range append(pathsIn(t, d), d) {
			if err := os.Chtimes(path, long, long); err != nil {
				t.Fatal(err)
			}
		}
	}
	Touch(busy, gone)
	prune(dir, func(pid int) (*Process, error) {
		switch pid {
		case unseen.PID:
			return nil, errors.New("busy")
		case gone.PID:
			return nil, nil
		}
		return &Process{Started: "s"}, nil
	}, now)
	if left := sessionsIn(t, dir); len(left) != 2 || left[0] != live || left[1] != unseen {
		t.Errorf("left %v", left)
	}
	if _, err := os.Stat(bad); err == nil {
		t.Error("a file that is no session stayed")
	}
	if len(sessionsIn(t, busy)) != 1 {
		t.Error("another computer's live session lost its file")
	}
	if _, err := os.Stat(idle); err == nil {
		t.Error("a directory nobody uses stayed")
	}
}

// A file that cannot be read is not a missing one: it is reported, and stays.
func TestUnreadable(t *testing.T) {
	dir := t.TempDir()
	f := File{ID: idA, PID: 900001, Started: "s", URL: masterA, Key: keyK}
	path := Path(dir, f.PID, f.URL, f.Key)
	unreadable(t, path)
	if got, err := Read(dir, f.PID, f.URL, f.Key); got != nil || err == nil {
		t.Errorf("read: %+v %v", got, err)
	}
	if got, err := Read("", f.PID, f.URL, f.Key); got != nil || err == nil {
		t.Errorf("in no directory: %+v %v", got, err)
	}
	if err := Remove(dir, f); err == nil {
		t.Error("a file that could not be read counts as removed")
	}
	prune(dir, func(int) (*Process, error) { return nil, nil }, time.Now())
	if _, err := os.Stat(path); err != nil {
		t.Errorf("pruned: %v", err)
	}
	// A path through a file leads to no session.
	plain := filepath.Join(dir, "plain")
	if err := os.WriteFile(plain, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := saved(t, filepath.Join(plain, "x"), f.PID, f.URL, f.Key); got != nil {
		t.Errorf("through a file: %+v", got)
	}
	if got := sessionsIn(t, filepath.Join(plain, "x")); got != nil {
		t.Errorf("in a file: %+v", got)
	}
}

// Another computer's directory stays while it cannot be told when a beater
// last touched it.
func TestPrune_UnreadableDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	root := t.TempDir()
	dir, other := filepath.Join(root, "here"), filepath.Join(root, "other")
	for _, d := range []string{dir, other} {
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// A link to itself is there, and cannot be looked at by root either.
	if err := os.Symlink("1-a.json", filepath.Join(other, "1-a.json")); err != nil {
		t.Fatal(err)
	}
	look := func(int) (*Process, error) { return nil, nil }
	later := time.Now().Add(2 * unusedKeep)
	prune(dir, look, later)
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("deleted: %v", err)
	}
	if err := os.Remove(filepath.Join(other, "1-a.json")); err != nil {
		t.Fatal(err)
	}
	prune(dir, look, later)
	if _, err := os.Stat(other); err == nil {
		t.Error("a directory nobody uses stayed")
	}
}

// A command whose agent's file cannot be read is refused, and does not go
// on under no session; a stranger's says nothing of it.
func TestLookup_Unreadable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	t.Setenv(Env, "")
	parent := os.Getppid()
	look, _ := table(map[int]Process{parent: {Parent: 1, Started: "p"}, 1: {Started: "one"}}, nil)
	dir := t.TempDir()
	r := resolver{root: dir, dir: dir, look: look}
	check := func(what, want string) {
		t.Helper()
		id, err := resolve(masterA, "k", r.ancestors)
		f, ferr := r.find(masterA, "k")
		if refused := want == ""; id != want || (err != nil) != refused || (ferr != nil) != refused || (f != nil) == refused {
			t.Errorf("%s: %q %v, find %+v %v", what, id, err, f, ferr)
		}
	}
	unreadable(t, Path(dir, parent, masterA, keyK))
	check("its agent's", "")
	if err := os.Remove(Path(dir, parent, masterA, keyK)); err != nil {
		t.Fatal(err)
	}
	save(t, dir, File{ID: idA, PID: parent, Started: "p", URL: masterA, Key: keyK})
	unreadable(t, Path(dir, 900009, masterA, keyK))
	unreadable(t, filepath.Join(dir, "bad.json"))
	check("a stranger's", idA)

	// MASON_HOLDER names the session; its file may be the unreadable one.
	t.Setenv(Env, idA)
	if f, err := r.find(masterA, "k"); err != nil || f == nil || f.File == nil {
		t.Errorf("named, and read: %+v %v", f, err)
	}
	t.Setenv(Env, idB)
	if f, err := r.find(masterA, "k"); err == nil || !strings.Contains(err.Error(), idB) {
		t.Errorf("named, and perhaps not read: %+v %v", f, err)
	}
	if id, err := resolve(masterA, "k", r.ancestors); id != idB || err != nil {
		t.Errorf("the name is enough for a request: %q %v", id, err)
	}
	r.err = errors.New("no /proc here")
	if f, err := r.find(masterA, "k"); err == nil {
		t.Errorf("named, at a computer that cannot be told: %+v", f)
	}
}

// What could not be read once is looked up again, and what was read is kept.
func TestKnown(t *testing.T) {
	asked := 0
	get := known(func() ([][]File, error) {
		if asked++; asked == 1 {
			return nil, errors.New("too many open files")
		}
		return [][]File{{{ID: idA}}}, nil
	})
	if _, err := get(); err == nil {
		t.Error("the error was lost")
	}
	for range 2 {
		if f, err := get(); err != nil || len(f) != 1 {
			t.Errorf("%v %v", f, err)
		}
	}
	if asked != 2 {
		t.Errorf("asked %d times", asked)
	}
}

func TestKeyFingerprint(t *testing.T) {
	if keyK == keyL || keyK != KeyFingerprint("k") || len(keyK) != 64 || strings.Contains(KeyFingerprint("mason_secret"), "secret") {
		t.Errorf("%q %q", keyK, keyL)
	}
}

func TestNewID(t *testing.T) {
	a, b := NewID(), NewID()
	if !daemon.ValidHolderID(a) || !daemon.ValidHolderID(b) || a == b {
		t.Errorf("%q %q", a, b)
	}
}

func TestAgent(t *testing.T) {
	named := func(parent int, name string) Process { return Process{Parent: parent, Name: name} }
	host := map[int]Process{10: named(9, "zsh"), 9: named(8, "timeout"), 8: named(1, "node"), 1: named(0, "launchd"), 20: named(1, "bash"), 30: named(31, "sh"), 31: named(30, "sh"), 40: named(99, "sh")}
	container := map[int]Process{10: named(1, "sh"), 1: named(0, "node")}
	shell := map[int]Process{10: named(1, "sh"), 1: named(0, "sh")}
	for _, tc := range []struct {
		procs      map[int]Process
		from, want int
	}{{host, 10, 8}, {host, 8, 8}, {host, 20, 0}, {host, 30, 0}, {host, 40, 0}, {host, 1, 0}, {container, 10, 1}, {shell, 10, 0}} {
		look, _ := table(tc.procs, nil)
		if got, p, _, err := Agent(look, tc.from); got != tc.want || (p != nil) != (tc.want != 0) || err != nil {
			t.Errorf("from %d: %d %v, want %d", tc.from, got, err, tc.want)
		}
	}
	look, _ := table(nil, errors.New("busy"))
	if _, _, _, err := Agent(look, 10); err == nil {
		t.Error("no answer is taken for no process")
	}
}

// A script run by its own name is its shell, and an agent is what it is by
// both of its names.
func TestAgent_Programs(t *testing.T) {
	for _, tc := range []struct {
		name, program string
		agent         bool
	}{
		{"setup.sh", "bash", false}, {"setup.sh", "dash", false}, {"setup.sh", "zsh5", false}, {"setup.sh", "ksh93", false},
		{"setup.sh", "bash-static", false}, {"setup.sh", "busybox", false}, {"sh", "busybox", false},
		{"timeout", "coreutils", false}, {"bash", "", false},
		{"claude", "node", true}, {"agent.py", "python3.12", true}, {"node", "node", true}, {"MainThread", "node", true}, {"agent", "", true}, {"7", "7", true},
	} {
		look, _ := table(map[int]Process{10: {Parent: 9, Name: tc.name, Program: tc.program}, 9: {Parent: 1, Name: "harness"}}, nil)
		want := 9
		if tc.agent {
			want = 10
		}
		if pid, _, _, err := Agent(look, 10); err != nil || pid != want {
			t.Errorf("%s run by %q: %d %v, want %d", tc.name, tc.program, pid, err, want)
		}
	}
}

// The scripts that Agent goes past are named, the nearest first, also when it
// finds no agent; shells and wrappers are not.
func TestAgent_Skipped(t *testing.T) {
	procs := map[int]Process{
		10: {Parent: 9, Name: "bash", Program: "bash"},
		9:  {Parent: 8, Name: "setup.sh", Program: "bash", Script: true},
		8:  {Parent: 7, Name: "timeout", Program: "timeout"},
		7:  {Parent: 1, Name: "agent.sh", Program: "dash", Script: true},
		1:  {Name: "tmux"},
	}
	want := []Skipped{{9, "setup.sh"}, {7, "agent.sh"}}
	for top, agent := range map[string]int{"tmux": 1, "systemd": 0} {
		procs[1] = Process{Name: top}
		look, _ := table(procs, nil)
		if pid, _, scripts, err := Agent(look, 10); err != nil || pid != agent || !slices.Equal(scripts, want) {
			t.Errorf("under %s: %d %v %v", top, pid, scripts, err)
		}
	}
}

// The real kernel's names: a script with a shell's #! line, run by its own
// name, is no agent, and what runs it is found above it.
func TestAgent_ExecutableScript(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	script := filepath.Join(t.TempDir(), "setup.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho up\nread line\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(script)
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = in.Close()
		_ = cmd.Wait()
	})
	if _, err := out.Read(make([]byte, 3)); err != nil {
		t.Fatal(err)
	}
	pid, p, scripts, err := Agent(Look, cmd.Process.Pid)
	if err != nil || pid != os.Getpid() {
		script, _ := Look(cmd.Process.Pid)
		t.Errorf("the agent above %+v is %d %+v (%v), not this process %d", script, pid, p, err, os.Getpid())
	}
	// macOS does not tell a script from its shell.
	var want []Skipped
	if runtime.GOOS == "linux" {
		want = []Skipped{{cmd.Process.Pid, "setup.sh"}}
	}
	if !slices.Equal(scripts, want) {
		t.Errorf("skipped %v, want %v", scripts, want)
	}
}

func TestAlive(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	pid := cmd.Process.Pid
	started := StartedAt(pid)
	if started == "" || !Alive(pid, started) {
		t.Fatalf("running: started %q", started)
	}
	if Alive(0, "") || Alive(-1, started) {
		t.Error("no process at all")
	}
	if Alive(pid, started+"1") {
		t.Error("another process's pid")
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	// Killed and not reaped: gone, though the pid still exists.
	for deadline := time.Now().Add(10 * time.Second); Alive(pid, started); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("a zombie counts as alive")
		}
	}
	_ = cmd.Wait()
	if Alive(pid, started) || StartedAt(pid) != "" {
		t.Error("alive after it was reaped")
	}
	// Looking at a process starts none: there is no ps on this path.
	t.Setenv("PATH", t.TempDir())
	if !Alive(os.Getpid(), StartedAt(os.Getpid())) {
		t.Error("this process is not alive")
	}
}
