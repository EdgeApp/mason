package mason

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/urfave/cli/v2"
)

// fakeRelease makes <prefix>/<version> as install.sh --cli leaves it:
// bin/mason, .sha256 and release/install.sh.
func fakeRelease(t *testing.T, prefix, version, script string) {
	t.Helper()
	dir := filepath.Join(prefix, version)
	writeExec(t, filepath.Join(dir, "bin", "mason"))
	if err := os.WriteFile(filepath.Join(dir, ".sha256"), []byte("digest\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "release"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "release", "install.sh"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
}

// recordingInstall is an install.sh that appends its arguments and
// MASON_PREFIX to record, then prints <installs> for --print-version, or
// installs it and points current at it.
func recordingInstall(record, installs string) string {
	return `#!/bin/bash
set -e
echo "$0 $*" >> '` + record + `'
echo "MASON_PREFIX=$MASON_PREFIX" >> '` + record + `'
if [[ " $* " == *" --print-version "* ]]; then
  echo ` + installs + `
  exit 0
fi
mkdir -p "$MASON_PREFIX/` + installs + `/bin"
printf '#!/bin/sh\n' > "$MASON_PREFIX/` + installs + `/bin/mason"
chmod 755 "$MASON_PREFIX/` + installs + `/bin/mason"
echo digest > "$MASON_PREFIX/` + installs + `/.sha256"
ln -sfn ` + installs + ` "$MASON_PREFIX/current"
echo "Installed the Mason CLI ` + installs + `"
`
}

// cliInstallAt makes a CLI install of 1.0.0 at prefix, with an older 0.9.0
// and 0.8.0 beside it, and a link to its mason in links/. It returns the
// link, which the running binary is.
func cliInstallAt(t *testing.T, prefix, links, script string) string {
	t.Helper()
	fakeRelease(t, prefix, "1.0.0", script)
	fakeRelease(t, prefix, "0.9.0", "")
	fakeRelease(t, prefix, "0.8.0", "")
	if err := os.MkdirAll(filepath.Join(prefix, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("1.0.0", filepath.Join(prefix, "current")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(links, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(links, "mason")
	if err := os.Symlink(filepath.Join(prefix, "current", "bin", "mason"), link); err != nil {
		t.Fatal(err)
	}
	return link
}

func listDir(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestUpdateCLIInstallUnderHome(t *testing.T) {
	cleanEnv(t)
	root := realTemp(t)
	home := filepath.Join(root, "home")
	prefix := filepath.Join(home, ".mason", "cli")
	record := filepath.Join(root, "record")
	link := cliInstallAt(t, prefix, filepath.Join(home, ".local", "bin"), recordingInstall(record, "1.1.0"))
	recordExec(t, link)
	env := []string{"HOME=" + home, "PATH=/usr/bin:/bin"}

	var stdout, stderr bytes.Buffer
	if code := runUpdate([]string{"mason", "update"}, env, &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	script := filepath.Join(prefix, "current", "release", "install.sh")
	want := script + " --cli --user --print-version\nMASON_PREFIX=" + prefix + "\n" +
		script + " --cli --user --version 1.1.0\nMASON_PREFIX=" + prefix + "\n"
	if got := readFile(t, record); got != want {
		t.Errorf("install.sh ran with %q, want %q", got, want)
	}
	if out := stdout.String(); !strings.Contains(out, "Installed the Mason CLI 1.1.0\n") ||
		!strings.Contains(out, "Updated mason from 1.0.0 to 1.1.0.\n") ||
		!strings.Contains(out, "Removed older releases: 0.8.0, 0.9.0.\n") {
		t.Errorf("stdout %q", out)
	}
	// The new release and the one that ran before it stay.
	if got := listDir(t, prefix); !slices.Equal(got, []string{"1.0.0", "1.1.0", "current", "notes"}) {
		t.Errorf("prefix holds %v", got)
	}
}

func TestUpdateCLIInstallOutsideHome(t *testing.T) {
	cleanEnv(t)
	root := realTemp(t)
	home := filepath.Join(root, "home")
	// A sibling of the home whose name starts with the home's: not under it.
	prefix := filepath.Join(root, "homex", "cli")
	record := filepath.Join(root, "record")
	link := cliInstallAt(t, prefix, filepath.Join(root, "usr", "bin"), recordingInstall(record, "1.2.0-rc.1"))
	recordExec(t, link)
	env := []string{"HOME=" + home}

	var stdout, stderr bytes.Buffer
	if code := runUpdate([]string{"mason", "update", "--version", "1.2.0-rc.1"}, env, &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	want := filepath.Join(prefix, "current", "release", "install.sh") + " --cli --version 1.2.0-rc.1\nMASON_PREFIX=" + prefix + "\n"
	if got := readFile(t, record); got != want {
		t.Errorf("install.sh ran with %q, want %q", got, want)
	}
	if !strings.Contains(stdout.String(), "Updated mason from 1.0.0 to 1.2.0-rc.1.\n") {
		t.Errorf("stdout %q", stdout.String())
	}
	// /opt/mason-cli is a system install, and so is any prefix without a HOME.
	for _, c := range []struct {
		prefix string
		env    []string
		user   bool
	}{
		{"/opt/mason-cli", []string{"HOME=" + home}, false},
		{filepath.Join(home, ".mason", "cli"), []string{"HOME=" + home}, true},
		{filepath.Join(home, ".mason", "cli"), nil, false},
		{home + "x/cli", []string{"HOME=" + home}, false},
	} {
		if got := underHome(c.prefix, c.env); got != c.user {
			t.Errorf("underHome(%s, %v) = %v", c.prefix, c.env, got)
		}
	}
}

func TestUpdateRefusals(t *testing.T) {
	cleanEnv(t)
	root := realTemp(t)
	home := filepath.Join(root, "home")
	prefix := filepath.Join(home, ".mason", "cli")
	record := filepath.Join(root, "record")
	// The latest release install.sh finds is older than the running one.
	link := cliInstallAt(t, prefix, filepath.Join(root, "bin"), recordingInstall(record, "0.5.0"))
	recordExec(t, link)
	env := []string{"HOME=" + home}
	update := func(args ...string) (int, string, string) {
		var stdout, stderr bytes.Buffer
		code := runUpdate(append([]string{"mason", "update"}, args...), env, &stdout, &stderr)
		return code, stdout.String(), stderr.String()
	}

	for _, c := range []struct {
		args []string
		code int
		err  string
	}{
		{[]string{"--version", "0.9.0"}, 1, "Error: 0.9.0 is older than the running 1.0.0; mason update does not go back\n"},
		{[]string{"--version=1.0.0-rc.1"}, 1, "Error: 1.0.0-rc.1 is older than the running 1.0.0; mason update does not go back\n"},
		{[]string{"--version", "one"}, 2, "Error: one is not a release version\n"},
		{[]string{"--request", "f"}, 2, "Error: mason update of a CLI install takes only --version <x.y.z>, not --request\n"},
		{[]string{"--version"}, 2, "Error: mason update of a CLI install takes only --version <x.y.z>, not --version\n"},
	} {
		if code, _, stderr := update(c.args...); code != c.code || stderr != c.err {
			t.Errorf("%v: exit %d, %q", c.args, code, stderr)
		}
	}
	for _, help := range []string{"--help", "-h"} {
		if code, stdout, stderr := update(help); code != 0 || stdout != updateUsage || stderr != "" {
			t.Errorf("%s: exit %d, %q, %q", help, code, stdout, stderr)
		}
	}
	if _, err := os.Stat(record); err == nil {
		t.Error("install.sh ran for a refused update")
	}
	if code, stdout, _ := update("--version", "1.0.0"); code != 0 || stdout != "Already on 1.0.0.\n" {
		t.Errorf("same version: exit %d, %q", code, stdout)
	}
	// The latest is older: refused once install.sh names it, before it
	// installs anything.
	code, _, stderr := update()
	if code != 1 || stderr != "Error: the latest release, 0.5.0, is older than the running 1.0.0; mason update does not go back\n" {
		t.Errorf("older latest: exit %d, %q", code, stderr)
	}
	if got := readFile(t, record); strings.Count(got, "--print-version") != 1 || strings.Contains(got, "--version 0.5.0") {
		t.Errorf("install.sh ran with %q", got)
	}
	if got, _ := os.Readlink(filepath.Join(prefix, "current")); got != "1.0.0" {
		t.Errorf("current is %q", got)
	}
	if got := listDir(t, prefix); !slices.Equal(got, []string{"0.8.0", "0.9.0", "1.0.0", "current", "notes"}) {
		t.Errorf("prefix holds %v", got)
	}
}

func TestUpdateInstallScriptOutcomes(t *testing.T) {
	cleanEnv(t)
	root := realTemp(t)
	prefix := filepath.Join(root, "opt")
	link := cliInstallAt(t, prefix, filepath.Join(root, "bin"), "#!/bin/bash\necho no release >&2\nexit 3\n")
	recordExec(t, link)
	var stdout, stderr bytes.Buffer
	// install.sh's own failure and exit code pass through.
	if code := runUpdate([]string{"mason", "update"}, nil, &stdout, &stderr); code != 3 || stderr.String() != "no release\n" {
		t.Errorf("failing install.sh: exit %d, %q", code, stderr.String())
	}
	// An install.sh that installs what is already current changes nothing.
	same := "#!/bin/bash\nif [[ $* == *--print-version* ]]; then echo 1.0.0; exit; fi\necho Mason 1.0.0 is already installed\n"
	if err := os.WriteFile(filepath.Join(prefix, "1.0.0", "release", "install.sh"), []byte(same), 0o755); err != nil {
		t.Fatal(err)
	}
	stdout.Reset()
	if code := runUpdate([]string{"mason", "update"}, nil, &stdout, &stderr); code != 0 ||
		!strings.Contains(stdout.String(), "Already on 1.0.0.\n") ||
		!strings.Contains(stdout.String(), "Removed older releases: 0.8.0.\n") {
		t.Errorf("same release: exit %d, %q", code, stdout.String())
	}
	// Nothing was updated, so the newest older release stays to go back to.
	if got := listDir(t, prefix); !slices.Equal(got, []string{"0.9.0", "1.0.0", "current", "notes"}) {
		t.Errorf("prefix holds %v", got)
	}
	// No copy of install.sh: said, and nothing runs.
	if err := os.Remove(filepath.Join(prefix, "1.0.0", "release", "install.sh")); err != nil {
		t.Fatal(err)
	}
	stderr.Reset()
	if code := runUpdate([]string{"mason", "update"}, nil, &stdout, &stderr); code != 1 ||
		!strings.Contains(stderr.String(), "this install has no copy of install.sh") {
		t.Errorf("no install.sh: exit %d, %q", code, stderr.String())
	}
	// --print-version that prints no version: said, and nothing installs.
	if err := os.WriteFile(filepath.Join(prefix, "1.0.0", "release", "install.sh"),
		[]byte("#!/bin/bash\nif [[ $* == *--print-version* ]]; then echo Mason; exit; fi\nexit 9\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	stderr.Reset()
	if code := runUpdate([]string{"mason", "update"}, nil, &stdout, &stderr); code != 1 ||
		stderr.String() != "Error: install.sh --print-version printed \"Mason\", not a release version\n" {
		t.Errorf("no version: exit %d, %q", code, stderr.String())
	}
	// No current link left behind by install.sh.
	if err := os.WriteFile(filepath.Join(prefix, "1.0.0", "release", "install.sh"),
		[]byte("#!/bin/bash\nif [[ $* == *--print-version* ]]; then echo 1.1.0; exit; fi\nrm \"$MASON_PREFIX/current\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	stderr.Reset()
	if code := runUpdate([]string{"mason", "update"}, nil, &stdout, &stderr); code != 1 ||
		!strings.Contains(stderr.String(), "install.sh left no current release") {
		t.Errorf("no current: exit %d, %q", code, stderr.String())
	}
}

func TestUpdateOutsideAnInstall(t *testing.T) {
	cleanEnv(t)
	root := realTemp(t)
	// A bin/mason in a directory not named like a release, then one named
	// like a release without the digest install.sh writes.
	for _, exe := range []string{filepath.Join(root, "build", "bin", "mason"), filepath.Join(root, "p", "1.0.0", "bin", "mason")} {
		recordExec(t, writeExec(t, exe))
		var stdout, stderr bytes.Buffer
		if code := runUpdate([]string{"mason", "update"}, nil, &stdout, &stderr); code != 1 ||
			stderr.String() != "Error: mason update updates an install made by install.sh, and "+exe+" is not in one; update it the way it was installed\n" {
			t.Errorf("%s: exit %d, %q", exe, code, stderr.String())
		}
	}
	executable = func() (string, error) { return "", os.ErrNotExist }
	var stdout, stderr bytes.Buffer
	if code := runUpdate([]string{"mason", "update"}, nil, &stdout, &stderr); code != 1 ||
		!strings.Contains(stderr.String(), "mason update cannot find its own binary") {
		t.Errorf("no executable: exit %d, %q", code, stderr.String())
	}
}

// With a masond only on PATH (another install's), mason update runs its own
// install's install.sh --cli and never that masond.
func TestUpdateIgnoresMasondOnPath(t *testing.T) {
	cleanEnv(t)
	root := realTemp(t)
	home := filepath.Join(root, "home")
	prefix := filepath.Join(home, ".mason", "cli")
	record := filepath.Join(root, "record")
	links := filepath.Join(home, ".local", "bin")
	link := cliInstallAt(t, prefix, links, recordingInstall(record, "1.1.0"))
	writeExec(t, filepath.Join(links, "masond"))
	calls := recordExec(t, link)
	env := []string{"HOME=" + home, "PATH=" + links + ":/usr/bin:/bin"}
	noApp := func() (*cli.App, []cli.Flag) { t.Fatal("mason ran its own app"); return nil, nil }
	var stderr bytes.Buffer
	var code int
	stdout := captureStdout(t, func() { code = run([]string{"mason", "update"}, env, &stderr, noApp) })
	if code != 0 || len(*calls) != 0 {
		t.Fatalf("exit %d, exec %v: %s", code, *calls, stderr.String())
	}
	if !strings.HasPrefix(readFile(t, record), filepath.Join(prefix, "current", "release", "install.sh")+" --cli --user --print-version\n") ||
		!strings.Contains(stdout, "Updated mason from 1.0.0 to 1.1.0.") {
		t.Errorf("record %q, stdout %q", readFile(t, record), stdout)
	}
}

func TestCompareRelease(t *testing.T) {
	for _, c := range []struct {
		a, b string
		sign int
	}{
		{"1.0.0", "1.0.0", 0},
		{"1.0.1", "1.0.0", 1},
		{"1.10.0", "1.9.9", 1},
		{"2.0.0", "10.0.0", -1},
		{"1.0.0-rc.1", "1.0.0", -1},
		{"1.0.0", "1.0.0-rc.1", 1},
		{"1.0.0-rc.2", "1.0.0-rc.1", 1},
		{"1.0.0-dev.10", "1.0.0-dev.9", 1},
		{"1.0.0-dev.9", "1.0.0-dev.10", -1},
		{"1.0.0-dev.9", "1.0.0-dev.9.1", -1},
		{"1.0.0-dev.1", "1.0.0-dev.a", -1},
		{"1.0.0-beta", "1.0.0-alpha", 1},
	} {
		got := compareRelease(c.a, c.b)
		if (got > 0) != (c.sign > 0) || (got < 0) != (c.sign < 0) {
			t.Errorf("compareRelease(%s, %s) = %d", c.a, c.b, got)
		}
	}
}
