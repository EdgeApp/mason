package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func sample() *File {
	return &File{
		Defaults: Defaults{Test: "cedar", Builds: "maple"},
		Targets: map[string]Target{
			"maple": {URL: "https://master.example.com:9300", Pin: "sha256//x", Key: "mason_v1_a.b", KeyID: "a", Node: "master"},
			"cedar": {URL: "https://host.example.com:9300", Key: "mason_v1_c.d", KeyID: "c", Node: "host"},
		},
	}
}

func TestMissingFileIsEmpty(t *testing.T) {
	f, err := Load(filepath.Join(t.TempDir(), "config.json"))
	if err != nil || f.Version != Version || len(f.Targets) != 0 || f.Targets == nil {
		t.Fatalf("Load = %+v, %v", f, err)
	}
}

func TestSaveIsPrivateAndRoundTrips(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, ".mason", "config.json")
	if err := Save(path, sample()); err != nil {
		t.Fatal(err)
	}
	for p, want := range map[string]os.FileMode{path: 0o600, filepath.Dir(path): 0o700} {
		st, err := os.Stat(p)
		if err != nil || st.Mode().Perm() != want {
			t.Errorf("%s mode %v (%v), want %v", p, st.Mode().Perm(), err, want)
		}
	}
	got, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	want := sample()
	want.Version = Version
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Load = %+v, want %+v", got, want)
	}
	data, _ := os.ReadFile(path)
	if !strings.Contains(string(data), `"keyId": "a"`) || !strings.HasSuffix(string(data), "}\n") {
		t.Errorf("file:\n%s", data)
	}
	// A file with no targets object reads with an empty one, and saves one.
	if err := os.WriteFile(path, []byte(`{"version":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if f, err := Load(path); err != nil || f.Targets == nil {
		t.Errorf("Load = %+v, %v", f, err)
	}
	if err := Save(path, &File{}); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(path); !strings.Contains(string(data), `"targets": {}`) {
		t.Errorf("file:\n%s", data)
	}
}

func TestFailedWriteKeepsTheOldFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	if err := Save(path, sample()); err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(path)
	old := writeAll
	t.Cleanup(func() { writeAll = old })
	writeAll = func(f *os.File, data []byte) error {
		_, _ = f.Write(data[:len(data)/2])
		return errors.New("disk full")
	}
	if err := Save(path, &File{Targets: map[string]Target{"x": {URL: "https://x"}}}); err == nil || err.Error() != "disk full" {
		t.Fatalf("Save = %v", err)
	}
	after, _ := os.ReadFile(path)
	if string(after) != string(before) {
		t.Errorf("the old file changed:\n%s", after)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Errorf("left behind %v", entries)
	}
}

func TestRefusals(t *testing.T) {
	dir := t.TempDir()
	good := filepath.Join(dir, "good.json")
	if err := Save(good, sample()); err != nil {
		t.Fatal(err)
	}
	write := func(name, body string, mode os.FileMode) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(p, mode); err != nil {
			t.Fatal(err)
		}
		return p
	}
	link := filepath.Join(dir, "link.json")
	if err := os.Symlink(good, link); err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(dir, "sub")
	if err := os.Mkdir(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	for path, reason := range map[string]string{
		link: "is a symlink",
		sub:  "is not a regular file",
		write("open.json", `{"version":1}`, 0o644):  "is readable by others (mode 0644)",
		write("v2.json", `{"version":2}`, 0o600):    "has version 2; this mason reads version 1",
		write("broken.json", `{"version":`, 0o600):  "is not valid JSON",
		write("none.json", `{"targets":{}}`, 0o600): "has version 0",
	} {
		_, err := Load(path)
		var refused *Refused
		if !errors.As(err, &refused) || refused.Path != path || !strings.Contains(err.Error(), reason) {
			t.Errorf("Load(%s) = %v, want %q", filepath.Base(path), err, reason)
		}
	}
	// Writing through a symlink is refused too.
	if err := Save(link, sample()); err == nil || !strings.Contains(err.Error(), "is a symlink") {
		t.Errorf("Save(link) = %v", err)
	}
	// An unreadable path is an error, not an empty file.
	if _, err := Load(filepath.Join(good, "x")); err == nil {
		t.Error("Load below a file succeeded")
	}
}

func TestSaveFailures(t *testing.T) {
	dir := t.TempDir()
	blocker := filepath.Join(dir, "file")
	if err := os.WriteFile(blocker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Save(filepath.Join(blocker, "config.json"), sample()); err == nil {
		t.Error("Save under a file succeeded")
	}
	ro := filepath.Join(dir, "ro")
	if err := os.Mkdir(ro, 0o500); err != nil {
		t.Fatal(err)
	}
	if os.Getuid() != 0 {
		if err := Save(filepath.Join(ro, "config.json"), sample()); err == nil {
			t.Error("Save in a read-only directory succeeded")
		}
	}
}

func TestPath(t *testing.T) {
	env := map[string]string{}
	getenv := func(k string) string { return env[k] }
	if got := Path(getenv, "/home/u"); got != "/home/u/.mason/config.json" {
		t.Errorf("Path = %s", got)
	}
	env["MASON_CONFIG"] = "/etc/m.json"
	if got := Path(getenv, "/home/u"); got != "/etc/m.json" {
		t.Errorf("Path = %s", got)
	}
}

func TestDefaultsAndRemove(t *testing.T) {
	f := sample()
	if f.Default("test") != "cedar" || f.Default("builds") != "maple" {
		t.Errorf("defaults %+v", f.Defaults)
	}
	f.SetDefault("test", "maple")
	if got := f.DefaultsOf("maple"); !reflect.DeepEqual(got, []string{"test", "builds"}) {
		t.Errorf("DefaultsOf = %v", got)
	}
	if got := f.Names(); !reflect.DeepEqual(got, []string{"cedar", "maple"}) {
		t.Errorf("Names = %v", got)
	}
	f.Remove("maple")
	if _, ok := f.Targets["maple"]; ok || f.Defaults != (Defaults{}) {
		t.Errorf("after Remove: %+v", f)
	}
	f.SetDefault("builds", "cedar")
	f.Remove("nothing")
	if f.Defaults.Builds != "cedar" {
		t.Errorf("Remove of another name dropped a default: %+v", f.Defaults)
	}
}

// TestConcurrentUpdatesKeepEveryTarget: each Update holds the lock from its
// read to its write, so concurrent sign-ins lose no target.
func TestConcurrentUpdatesKeepEveryTarget(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".mason", "config.json")
	const n = 16
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		go func() {
			errs <- Update(path, func(f *File) error {
				f.Targets[fmt.Sprintf("t%d", i)] = Target{URL: "https://example.test", Key: "k"}
				return nil
			})
		}()
	}
	for i := 0; i < n; i++ {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	f, err := Load(path)
	if err != nil || len(f.Targets) != n {
		t.Fatalf("%d targets, %v", len(f.Targets), err)
	}
	// An error from change saves nothing.
	refused := errors.New("refused")
	if err := Update(path, func(f *File) error { f.Targets = nil; return refused }); !errors.Is(err, refused) {
		t.Fatal(err)
	}
	if f, _ := Load(path); len(f.Targets) != n {
		t.Errorf("a refused change was saved: %d targets", len(f.Targets))
	}
}
