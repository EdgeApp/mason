package mason

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/urfave/cli/v2"
)

var errExeced = errors.New("exec recorded")

// recordExec swaps execve for a recorder, and executable for exe.
func recordExec(t *testing.T, exe string) *[][]string {
	t.Helper()
	var calls [][]string
	oldExec, oldExe := execve, executable
	t.Cleanup(func() { execve, executable = oldExec, oldExe })
	execve = func(bin string, argv, _ []string) error {
		calls = append(calls, append([]string{bin}, argv...))
		return errExeced
	}
	executable = func() (string, error) { return exe, nil }
	return &calls
}

func writeExec(t *testing.T, p string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestLifecycleCommandsExecMasond(t *testing.T) {
	cleanEnv(t)
	dir := t.TempDir()
	masond := writeExec(t, filepath.Join(dir, "masond"))
	calls := recordExec(t, filepath.Join(dir, "none", "mason"))
	env := []string{"MASOND_BIN=" + masond}
	for _, line := range []string{
		"master", "worker --install", "host import f", "host --data d", "host --install", "host", "helper",
		"update", "setup --restore b --date 2026-11-01", "import x", "status --data d", "migrate --config x",
		"prune --config x", "accounts --config x", "admin-grant --config x", "admin-revoke --config x --account 3",
		"rewrite-teamstation-subjects --config x", "devices-inspect --config x", "builder", "keys import x", "keys --config x",
		"serve --config x", "", "--port 1", "--data d", "--data=d", "--worker",
	} {
		*calls = nil
		argv := append([]string{"mason"}, strings.Fields(line)...)
		var stderr bytes.Buffer
		if code := run(argv, env, &stderr, newApp); code != 1 || !strings.Contains(stderr.String(), errExeced.Error()) {
			t.Errorf("%q: exit %d %s", line, code, stderr.String())
		}
		if want := append([]string{masond, masond}, argv[1:]...); len(*calls) != 1 || !slices.Equal((*calls)[0], want) {
			t.Errorf("%q: exec %v, want %v", line, *calls, want)
		}
	}
}

func TestMasonCommandsStayWithMason(t *testing.T) {
	cleanEnv(t)
	calls := recordExec(t, filepath.Join(t.TempDir(), "mason"))
	var tests []call
	mk := recordingApp(t, &tests, []string{"test"}, []string{"daemon", "start"})
	env := []string{"MASOND_BIN=/bin/false"}
	for _, line := range []string{"--device X test f", "test --config c.yaml f.yaml", "daemon start --config c.json",
		"keys list", "--help", "-h", "--version", "-v", "-p ios test f", "help"} {
		var stderr bytes.Buffer
		captureStdout(t, func() { run(append([]string{"mason"}, strings.Fields(line)...), env, &stderr, mk) })
		if len(*calls) != 0 {
			t.Fatalf("%q execed masond: %v", line, *calls)
		}
	}
	if len(tests) != 4 || tests[1].config != "c.yaml" || tests[2].command != "daemon start" {
		t.Errorf("calls = %+v", tests)
	}
}

// realTemp is a temporary directory by its resolved path ($TMPDIR is a
// symlink on macOS), as findMasond reports a masond beside the binary.
func realTemp(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestFindMasond(t *testing.T) {
	cleanEnv(t)
	root := realTemp(t)
	release := filepath.Join(root, "release", "bin")
	mason := writeExec(t, filepath.Join(release, "mason"))
	links := filepath.Join(root, "links")
	if err := os.MkdirAll(links, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(links, "mason")
	if err := os.Symlink(mason, link); err != nil {
		t.Fatal(err)
	}
	onPath := writeExec(t, filepath.Join(root, "path", "masond"))
	pathEnv := "PATH=" + filepath.Join(root, "empty") + string(os.PathListSeparator) + filepath.Dir(onPath)
	recordExec(t, link)

	// PATH, when there is nothing beside the binary and no MASOND_BIN.
	if got := findMasond([]string{pathEnv}, true); got != onPath {
		t.Errorf("PATH: %q", got)
	}
	if got := findMasond([]string{pathEnv}, false); got != "" {
		t.Errorf("PATH for update: %q", got)
	}
	// Beside the resolved binary, through the symlink, before PATH.
	beside := writeExec(t, filepath.Join(release, "masond"))
	if got := findMasond([]string{pathEnv}, true); got != beside {
		t.Errorf("beside: %q", got)
	}
	if got := findMasond([]string{pathEnv}, false); got != beside {
		t.Errorf("beside for update: %q", got)
	}
	// MASOND_BIN first.
	if got := findMasond([]string{pathEnv, "MASOND_BIN=/x/masond"}, true); got != "/x/masond" {
		t.Errorf("MASOND_BIN: %q", got)
	}
	// Not executable, or a directory: not masond.
	if err := os.Chmod(beside, 0o644); err != nil {
		t.Fatal(err)
	}
	if got := findMasond(nil, true); got != "" {
		t.Errorf("non-executable: %q", got)
	}
	if err := os.Mkdir(filepath.Join(links, "masond"), 0o755); err != nil {
		t.Fatal(err)
	}
	executable = func() (string, error) { return "", errors.New("no executable") }
	if got := findMasond([]string{"PATH=" + links + string(os.PathListSeparator)}, true); got != "" {
		t.Errorf("directory or empty PATH entry: %q", got)
	}
}

func TestUpdateNeedsItsOwnMasond(t *testing.T) {
	cleanEnv(t)
	root := realTemp(t)
	mason := writeExec(t, filepath.Join(root, "cli", "bin", "mason"))
	onPath := writeExec(t, filepath.Join(root, "path", "masond"))
	calls := recordExec(t, mason)
	env := []string{"PATH=" + filepath.Dir(onPath)}
	noApp := func() (*cli.App, []cli.Flag) { t.Fatal("mason ran its own app"); return nil, nil }

	// With masond only on PATH, update is the binary's own: this one is in
	// no install, so it says so and never runs PATH's masond.
	var stderr bytes.Buffer
	if code := run([]string{"mason", "update"}, env, &stderr, noApp); code != 1 || len(*calls) != 0 ||
		!strings.Contains(stderr.String(), "mason update updates an install made by install.sh") {
		t.Errorf("update with masond on PATH only: exit %d, %v, %q", code, *calls, stderr.String())
	}
	// Any other lifecycle command takes PATH's.
	run([]string{"mason", "master"}, env, &stderr, noApp)
	if len(*calls) != 1 || (*calls)[0][0] != onPath {
		t.Errorf("master: %v", *calls)
	}
	// MASOND_BIN, or a masond beside, serves update.
	*calls = nil
	run([]string{"mason", "update"}, append(env, "MASOND_BIN=/x/masond"), &stderr, noApp)
	beside := writeExec(t, filepath.Join(root, "cli", "bin", "masond"))
	run([]string{"mason", "update", "--check"}, env, &stderr, noApp)
	if len(*calls) != 2 || (*calls)[0][0] != "/x/masond" || !slices.Equal((*calls)[1], []string{beside, beside, "update", "--check"}) {
		t.Errorf("update: %v", *calls)
	}
}

func TestNoMasond(t *testing.T) {
	cleanEnv(t)
	calls := recordExec(t, filepath.Join(t.TempDir(), "mason"))
	for argv, name := range map[string]string{"mason master": "mason master", "mason --data d": "mason",
		"mason keys import f": "mason keys import", "mason host import f": "mason host"} {
		var stderr bytes.Buffer
		code := run(strings.Fields(argv), []string{"PATH=/nonexistent"}, &stderr, newApp)
		if code != 1 || len(*calls) != 0 || stderr.String() != name+" needs the Mason service (masond). Install it with install.sh, or run it where Mason is installed.\n" {
			t.Errorf("%s: exit %d, %q", argv, code, stderr.String())
		}
	}
	// A bare mason with no masond, as on a CLI-only install: the help.
	var stderr bytes.Buffer
	if code := run([]string{"mason"}, []string{"PATH=/nonexistent"}, &stderr, newApp); code != 0 || len(*calls) != 0 || stderr.String() != "" {
		t.Errorf("bare mason: exit %d, %q", code, stderr.String())
	}
}

func TestGetenv(t *testing.T) {
	if got := getenv([]string{"A=1", "B", "A=2", "C=x=y"}, "A"); got != "2" {
		t.Errorf("last wins: %q", got)
	}
	if got := getenv([]string{"C=x=y"}, "C"); got != "x=y" {
		t.Errorf("value with =: %q", got)
	}
}

// TestHostTrustRootStaysWithMason: host is matched by its first two words.
// host trust-root is the Go command, over the host's control socket, and
// execs nothing; every other host command line is masond's.
func TestHostTrustRootStaysWithMason(t *testing.T) {
	cleanEnv(t)
	calls := recordExec(t, filepath.Join(t.TempDir(), "none", "mason"))
	dir, err := os.MkdirTemp("/tmp", "mht")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	dir, _ = filepath.EvalSymlinks(dir)
	l, err := net.Listen("unix", filepath.Join(dir, "control.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	got := make(chan string, 1)
	go func() {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		line, _ := bufio.NewReader(conn).ReadString('\n')
		got <- line
		fmt.Fprint(conn, `{"ok":true,"result":null}`)
		conn.Close()
	}()
	pem := filepath.Join(t.TempDir(), "root.pem")
	if err := os.WriteFile(pem, []byte("PEM"), 0o600); err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	var code int
	out := captureStdout(t, func() {
		code = run([]string{"mason", "host", "trust-root", "--file", pem, "--data", dir}, []string{"MASOND_BIN=/bin/false", "HOME=" + t.TempDir()}, &stderr, newApp)
	})
	if code != 0 || out != "The host now also trusts that Profile Service root\n" || len(*calls) != 0 {
		t.Fatalf("exit %d, %q, %s, exec %v", code, out, stderr.String(), *calls)
	}
	if line := <-got; line != `{"command":"devices.trustRoot","args":{"pem":"PEM"},"version":"`+masonVersion()+`"}`+"\n" {
		t.Errorf("request %q", line)
	}
}
