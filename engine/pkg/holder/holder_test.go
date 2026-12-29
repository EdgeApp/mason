package holder

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// TestMain runs the package's tests under a temporary HOME (internal/testhome).
func TestMain(m *testing.M) { testhome.Main(m) }

const (
	idA = "hs_aaaaaaaaaaaaaaaaaaaaaaaaaa"
	idB = "hs_bbbbbbbbbbbbbbbbbbbbbbbbbb"
)

func write(t *testing.T, dir string, f File) {
	t.Helper()
	data, err := json.Marshal(f)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, fmt.Sprint(f.PID)+".json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

// listing is a resolver over dir and procs, and how often it listed them.
func listing(dir string, procs map[int]Process, err error) (resolver, *int) {
	n := new(int)
	return resolver{dir: dir, list: func() (map[int]Process, error) { *n++; return procs, err }}, n
}

func TestCurrent_Environment(t *testing.T) {
	dir := t.TempDir()
	parent := os.Getppid()
	write(t, dir, File{ID: idA, PID: parent, Started: "then"})
	r, listed := listing(dir, map[int]Process{parent: {Parent: 1, Started: "then"}}, nil)

	t.Setenv(Env, idB)
	if id, err := r.current(); id != idB || err != nil || *listed != 0 {
		t.Errorf("the environment wins: %q %v, %d listings", id, err, *listed)
	}
	for _, bad := range []string{"hs_short", "HS_" + idA[3:], idA + "a", "x"} {
		t.Setenv(Env, bad)
		var de *daemon.Error
		if id, err := r.current(); id != "" || !errors.As(err, &de) || de.Code != daemon.CodeUsage || !strings.Contains(de.Message, Env) {
			t.Errorf("%s=%q: %q %v", Env, bad, id, err)
		}
	}
}

func TestCurrent_AncestorFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	t.Setenv(Env, "")
	parent := os.Getppid()
	const grand, great = 900001, 900002
	chain := map[int]Process{parent: {grand, "p"}, grand: {great, "g"}, great: {1, "gg"}}
	loop := map[int]Process{parent: {grand, "p"}, grand: {parent, "g"}}
	for _, tc := range []struct {
		name  string
		files []File
		raw   map[string]string
		procs map[int]Process
		err   error
		want  string
	}{
		{name: "a grandparent's", files: []File{{ID: idA, PID: great, Started: "gg"}}, procs: chain, want: idA},
		{name: "the nearest", files: []File{{ID: idA, PID: great, Started: "gg"}, {ID: idB, PID: grand, Started: "g"}}, procs: chain, want: idB},
		{name: "a reused pid's is passed over", files: []File{{ID: idA, PID: great, Started: "gg"}, {ID: idB, PID: grand, Started: "earlier"}}, procs: chain, want: idA},
		{name: "a stranger's", files: []File{{ID: idA, PID: 900009, Started: "s"}}, procs: chain},
		{name: "not a holder file", raw: map[string]string{fmt.Sprint(grand): "{"}, procs: chain},
		{name: "a bad id", files: []File{{ID: "hs_x", PID: grand, Started: "g"}}, procs: chain},
		{name: "another pid's under this name", raw: map[string]string{fmt.Sprint(grand): `{"id":"` + idA + `","pid":7,"started":"g"}`}, procs: chain},
		{name: "a parent that is gone", files: []File{{ID: idA, PID: great, Started: "gg"}}, procs: map[int]Process{}},
		{name: "a loop of parents", files: []File{{ID: idA, PID: great, Started: "gg"}}, procs: loop},
		{name: "no ps", files: []File{{ID: idA, PID: parent, Started: "p"}}, err: errors.New("not permitted")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			for _, f := range tc.files {
				write(t, dir, f)
			}
			for name, body := range tc.raw {
				if err := os.WriteFile(filepath.Join(dir, name+".json"), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			r, listed := listing(dir, tc.procs, tc.err)
			if id, err := r.current(); id != tc.want || err != nil || *listed != 1 {
				t.Errorf("%q %v, %d listings; want %q", id, err, *listed, tc.want)
			}
		})
	}
}

func TestCurrent_NoFilesListsNothing(t *testing.T) {
	t.Setenv(Env, "")
	for _, dir := range []string{"", filepath.Join(t.TempDir(), "missing"), t.TempDir()} {
		r, listed := listing(dir, nil, nil)
		if id, err := r.current(); id != "" || err != nil || *listed != 0 {
			t.Errorf("dir %q: %q %v, %d listings", dir, id, err, *listed)
		}
	}
}

// Current finds this process's own ancestor through the real ps, once.
func TestCurrent_RealListingOnce(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("holder files are not used on Windows")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv(Env, "")
	dir := Dir()
	if dir != filepath.Join(home, ".mason", "holders") {
		t.Fatalf("dir %q", dir)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	procs, err := Processes()
	if err != nil {
		t.Fatal(err)
	}
	parent, ok := procs[os.Getppid()]
	if self := procs[os.Getpid()]; !ok || parent.Started == "" || self.Parent != os.Getppid() {
		t.Fatalf("ps: parent %+v, self %+v", parent, self)
	}
	write(t, dir, File{ID: idA, PID: os.Getppid(), Started: parent.Started})

	listed := 0
	old := Current
	t.Cleanup(func() { Current = old })
	Current = sync.OnceValues(resolver{dir: dir, list: func() (map[int]Process, error) { listed++; return Processes() }}.current)
	for range 2 {
		if id, err := Current(); id != idA || err != nil || listed != 1 {
			t.Errorf("%q %v after %d listings", id, err, listed)
		}
	}
	// With the file gone, a process that starts now finds none, and one
	// that has its answer keeps it.
	if err := os.Remove(filepath.Join(dir, fmt.Sprint(os.Getppid())+".json")); err != nil {
		t.Fatal(err)
	}
	if id, _ := Current(); id != idA || listed != 1 {
		t.Errorf("resolved again: %q, %d listings", id, listed)
	}
	if id, err := old(); id != "" || err != nil {
		t.Errorf("this process's own: %q %v", id, err)
	}
	t.Setenv("PATH", "")
	if _, err := Processes(); err == nil {
		t.Error("no ps on the path")
	}
	t.Setenv("HOME", "")
	if d := Dir(); d != "" {
		t.Errorf("no home: %q", d)
	}
}

func TestParseProcesses(t *testing.T) {
	got := parseProcesses("    1     0 Thu Jan  1 00:00:12 1970    \n  x 1 Thu\n12\n 98 1 Thu Jan  1 00:00:20 1970\n")
	if len(got) != 2 || got[1] != (Process{0, "Thu Jan 1 00:00:12 1970"}) || got[98].Parent != 1 {
		t.Errorf("%+v", got)
	}
}
