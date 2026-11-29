package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const diff = `diff --git a/pkg/a/a.go b/pkg/a/a.go
--- a/pkg/a/a.go
+++ b/pkg/a/a.go
@@ -3,0 +4,3 @@ func x() {
+	one()
+	two()
+	three()
@@ -20 +23 @@ func y() {
-	old()
+	new()
@@ -30,2 +33,0 @@ func z() {
diff --git a/pkg/a/a_test.go b/pkg/a/a_test.go
+++ b/pkg/a/a_test.go
@@ -1,0 +1,2 @@
+package a
+
diff --git a/pkg/daemon/commands_gen.go b/pkg/daemon/commands_gen.go
+++ b/pkg/daemon/commands_gen.go
@@ -1,0 +1,1 @@
+x
diff --git a/gone.go b/gone.go
+++ /dev/null
@@ -1,0 +1,1 @@
`

func TestParseDiff(t *testing.T) {
	out := map[string]map[int]bool{}
	if err := parseDiff(strings.NewReader(diff), out); err != nil {
		t.Fatal(err)
	}
	if len(out) != 1 {
		t.Fatalf("files = %v, want only pkg/a/a.go", out)
	}
	got := out["pkg/a/a.go"]
	for _, l := range []int{4, 5, 6, 23} {
		if !got[l] {
			t.Errorf("line %d not marked", l)
		}
	}
	if len(got) != 4 {
		t.Errorf("lines = %v; a pure deletion adds none", got)
	}
}

const profile = `mode: atomic
example.com/m/pkg/a/a.go:3.10,5.2 2 1
example.com/m/pkg/a/a.go:6.1,6.20 1 0
example.com/m/pkg/a/a.go:22.1,24.2 3 0
example.com/m/pkg/a/a.go:40.1,41.2 5 0
example.com/m/pkg/daemon/commands_gen.go:1.1,2.2 9 0
`

const e2eProfile = `mode: set
example.com/m/pkg/a/a.go:22.1,24.2 3 1
`

func TestReport(t *testing.T) {
	blocks := map[blockKey]*block{}
	for _, p := range []string{profile, e2eProfile} {
		if err := readProfile(strings.NewReader(p), "example.com/m", blocks); err != nil {
			t.Fatal(err)
		}
	}
	changed := map[string]map[int]bool{"pkg/a/a.go": {4: true, 6: true, 23: true}, "pkg/daemon/commands_gen.go": {1: true}}
	var out bytes.Buffer
	// Blocks 3–5 (2, covered), 6 (1, not), 22–24 (3, covered by e2e); 40–41 is unchanged.
	if code := report(blocks, changed, 80, &out); code != 0 || !strings.Contains(out.String(), "5/6") || !strings.Contains(out.String(), "83.3%") {
		t.Errorf("code %d:\n%s", code, out.String())
	}
	out.Reset()
	if code := report(blocks, changed, 90, &out); code != 1 || !strings.Contains(out.String(), "FAIL") {
		t.Errorf("below the bar: code %d:\n%s", code, out.String())
	}
	out.Reset()
	if code := report(blocks, map[string]map[int]bool{}, 90, &out); code != 0 || !strings.Contains(out.String(), "no measured statements") {
		t.Errorf("nothing changed: code %d:\n%s", code, out.String())
	}
}

func TestReadProfile_Bad(t *testing.T) {
	for _, p := range []string{"no-colon-here", "x.go:1.1,2 z"} {
		if err := readProfile(strings.NewReader(p), "m", map[blockKey]*block{}); err == nil {
			t.Errorf("%q accepted", p)
		}
	}
}

func TestModulePath(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "go.mod")
	_ = os.WriteFile(p, []byte("// c\nmodule example.com/m\n\ngo 1.23\n"), 0o644)
	if m, err := modulePath(p); err != nil || m != "example.com/m" {
		t.Errorf("module = %q, %v", m, err)
	}
	_ = os.WriteFile(p, []byte("go 1.23\n"), 0o644)
	if _, err := modulePath(p); err == nil {
		t.Error("no module line accepted")
	}
	if _, err := modulePath(filepath.Join(dir, "missing")); err == nil {
		t.Error("missing go.mod accepted")
	}
}

func TestCounted(t *testing.T) {
	for path, want := range map[string]bool{
		"pkg/a/a.go": true, "pkg/a/a_test.go": false, "pkg/daemon/commands_gen.go": false,
		"pkg/hub/hubtest/proxy.go": false, "pkg/aicheck/aichecktest/aichecktest.go": false, "pkg/hub/link.go": true, "README.md": false,
	} {
		if counted(path) != want {
			t.Errorf("counted(%s) = %v", path, !want)
		}
	}
}

// changedRepo makes a git repository whose module sits at moduleDir under
// its root ("." for the root itself). The second commit changes line 3 of
// pkg/a/a.go and the root's other/x.go; line 5 is changed but not
// committed, and pkg/b/b.go is untracked. It returns the module's directory.
func changedRepo(t *testing.T, moduleDir string) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("needs git:", err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	for _, k := range []string{"GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"} {
		t.Setenv(k, "covchanged")
	}
	for _, k := range []string{"GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"} {
		t.Setenv(k, "covchanged@example.com")
	}
	root := t.TempDir()
	mod := filepath.Join(root, moduleDir)
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
		}
	}
	a := filepath.Join(mod, "pkg", "a", "a.go")
	outside := filepath.Join(root, "other", "x.go")
	write(filepath.Join(mod, "go.mod"), "module example.com/m\n\ngo 1.24\n")
	write(a, "package a\n\nfunc A() int { return 1 }\n\nfunc B() int { return 3 }\n")
	write(outside, "package other\n\nfunc X() int { return 1 }\n")
	git("init", "-q")
	git("add", ".")
	git("commit", "-q", "-m", "base")
	write(a, "package a\n\nfunc A() int { return 2 }\n\nfunc B() int { return 3 }\n")
	write(outside, "package other\n\nfunc X() int { return 2 }\n")
	git("commit", "-q", "-a", "-m", "change")
	write(a, "package a\n\nfunc A() int { return 2 }\n\nfunc B() int { return 4 }\n")
	write(filepath.Join(mod, "pkg", "b", "b.go"), "package b\n\nfunc C() int { return 5 }\n")
	return mod
}

// changedProfile covers A and C but not B.
const changedProfile = `mode: set
example.com/m/pkg/a/a.go:3.14,3.26 1 1
example.com/m/pkg/a/a.go:5.14,5.26 1 0
example.com/m/pkg/b/b.go:3.14,3.26 1 1
`

func TestRun_ModuleRelativePaths(t *testing.T) {
	// At the root other/x.go is the module's own; below it, it is outside.
	for moduleDir, wantOther := range map[string]bool{".": true, "engine": false} {
		t.Run(moduleDir, func(t *testing.T) {
			t.Chdir(changedRepo(t, moduleDir))
			changed, err := changedLines("HEAD~1")
			if err != nil {
				t.Fatal(err)
			}
			if got := changed["pkg/a/a.go"]; len(got) != 2 || !got[3] || !got[5] {
				t.Errorf("pkg/a/a.go lines = %v, want 3 (committed) and 5 (uncommitted)", got)
			}
			if got := changed["pkg/b/b.go"]; !got[3] {
				t.Errorf("untracked pkg/b/b.go lines = %v", got)
			}
			if _, got := changed["other/x.go"]; got != wantOther {
				t.Errorf("other/x.go listed = %v, want %v", got, wantOther)
			}
			for f := range changed {
				if f != "pkg/a/a.go" && f != "pkg/b/b.go" && f != "other/x.go" {
					t.Errorf("changed file %q is not module-relative", f)
				}
			}

			profile := filepath.Join(t.TempDir(), "coverage.out")
			if err := os.WriteFile(profile, []byte(changedProfile), 0o644); err != nil {
				t.Fatal(err)
			}
			var out bytes.Buffer
			code, err := run("HEAD~1", 60, []string{profile}, &out)
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range []string{"pkg/a/a.go", "1/2", "pkg/b/b.go", "1/1", "2/3", "66.7%"} {
				if !strings.Contains(out.String(), want) {
					t.Errorf("report lacks %q:\n%s", want, out.String())
				}
			}
			if code != 0 {
				t.Errorf("code %d:\n%s", code, out.String())
			}
		})
	}
}
