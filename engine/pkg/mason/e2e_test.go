package mason

// End to end: the built mason binary against the mock driver. It spawns
// and stops its own daemon under MASON_DAEMON_HOME, runs a one-shot as
// `device <id> <command>`, serves the JavaScript client's two execs, and
// hands a lifecycle command to masond through a real exec.

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type binE2E struct {
	t        *testing.T
	bin      string
	dir      string
	coverDir string
	env      []string
}

// newBinE2E builds cmd/mason, stamped, with -cover when `make
// cover-changed` sets MAESTRO_D_E2E_COVERDIR.
func newBinE2E(t *testing.T) *binE2E {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("unix sockets only")
	}
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	dir := realTemp(t)
	bin := filepath.Join(dir, "bin", "mason")
	ldflags := "-X github.com/devicelab-dev/maestro-runner/pkg/mason.Version=2.0.0-e2e -X github.com/devicelab-dev/maestro-runner/pkg/version.Version=4.0.0-e2e"
	args := []string{"build", "-ldflags", ldflags, "-o", bin, "./cmd/mason"}
	coverDir := os.Getenv("MAESTRO_D_E2E_COVERDIR")
	if coverDir != "" {
		if err := os.MkdirAll(coverDir, 0o755); err != nil {
			t.Fatal(err)
		}
		args = append([]string{"build", "-cover"}, args[1:]...)
	}
	build := exec.Command("go", args...)
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	e := &binE2E{t: t, bin: bin, dir: dir, coverDir: coverDir}
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(k, "MASON_") || strings.HasPrefix(k, "MAESTRO_D") || k == "MASOND_BIN" || k == "MAESTRO_DEVICE" || k == "HOME" {
			continue
		}
		e.env = append(e.env, kv)
	}
	e.env = append(e.env, "HOME="+filepath.Join(dir, "home"), "MASON_DAEMON_HOME="+filepath.Join(dir, "daemon"),
		"MASON_DAEMON=e2e", "MAESTRO_D_MOCK_DEVICES=mock-1", "NO_COLOR=1")
	if coverDir != "" {
		e.env = append(e.env, "GOCOVERDIR="+coverDir)
	}
	t.Cleanup(func() { e.run(nil, "", "daemon", "stop", "--all") })
	return e
}

type binResult struct {
	stdout, stderr string
	code           int
}

func (e *binE2E) run(extra []string, stdin string, args ...string) binResult {
	e.t.Helper()
	return e.runBin(e.bin, extra, stdin, args...)
}

func (e *binE2E) runBin(bin string, extra []string, stdin string, args ...string) binResult {
	e.t.Helper()
	cmd := exec.Command(bin, args...)
	cmd.Dir = e.dir
	cmd.Env = append(append([]string{}, e.env...), extra...)
	cmd.Stdin = strings.NewReader(stdin)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	code := 0
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code = ee.ExitCode()
	} else if err != nil {
		e.t.Fatalf("run %v: %v", args, err)
	}
	e.t.Logf("$ mason %s\n%s%s(exit %d)", strings.Join(args, " "), out.String(), errb.String(), code)
	return binResult{out.String(), errb.String(), code}
}

func (e *binE2E) ok(args ...string) binResult {
	e.t.Helper()
	r := e.run(nil, "", args...)
	if r.code != 0 {
		e.t.Fatalf("%v: exit %d\n%s%s", args, r.code, r.stdout, r.stderr)
	}
	return r
}

func TestE2E_MasonBinary(t *testing.T) {
	e := newBinE2E(t)

	r := e.ok("--version")
	if first, _, _ := strings.Cut(r.stdout, "\n"); !strings.HasPrefix(first, "mason 2.0.0-e2e (engine 4.0.0-e2e, maestro-runner ") {
		t.Errorf("--version: %s", r.stdout)
	}
	if r = e.ok("version"); r.stdout != "2.0.0-e2e\n" {
		t.Errorf("version: %q", r.stdout)
	}

	// The daemon: started, running, stopped, all under MASON_DAEMON_HOME.
	if r = e.run(nil, "", "daemon", "status"); r.code != 3 {
		t.Fatalf("status before start: exit %d", r.code)
	}
	e.ok("daemon", "start")
	if r = e.ok("daemon", "status"); !strings.Contains(r.stdout+r.stderr, "e2e") {
		t.Errorf("status: %s%s", r.stdout, r.stderr)
	}
	if _, err := os.Stat(filepath.Join(e.dir, "daemon", "run", "e2e")); err != nil {
		t.Errorf("run dir: %v", err)
	}
	var listed []map[string]any
	if r = e.ok("devices", "--json"); json.Unmarshal([]byte(r.stdout), &listed) != nil {
		t.Errorf("devices --json: %s", r.stdout)
	}
	if r = e.ok("device", "mock-1", "tapOn", "Login", "--platform", "mock"); !strings.Contains(r.stdout, "✓ tapOn") || !strings.Contains(r.stderr, "Attached mock-1") {
		t.Errorf("one-shot: %s%s", r.stdout, r.stderr)
	}
	if r = e.ok("device", "mock-1", "commands"); !strings.Contains(r.stdout, "tapOn") || !strings.Contains(r.stdout, "launchApp") {
		t.Errorf("commands: %s", r.stdout)
	}
	// Every device command's help shows the form a user types, with the id.
	for _, w := range deviceWords {
		if r = e.ok("device", "mock-1", w, "--help"); !strings.Contains(r.stdout, "mason device <id> "+w) || strings.Contains(r.stdout, "mason device "+w) {
			t.Errorf("%s --help:\n%s", w, r.stdout)
		}
	}
	if r = e.run(nil, "", "device", "mock-1", "tapOn", "--bogus", "x"); r.code != 2 || !strings.Contains(r.stderr, "see `mason device <id> tapOn --help`") {
		t.Errorf("unknown flag: exit %d %s", r.code, r.stderr)
	}
	if r = e.run(nil, "", "devices", "create", "junk"); r.code != 2 || !strings.Contains(r.stderr, "usage: mason devices create --platform ios|android --name NAME") {
		t.Errorf("devices create junk: exit %d %s", r.code, r.stderr)
	}
	e.ok("daemon", "stop")
	if r = e.run(nil, "", "daemon", "status"); r.code != 3 {
		t.Errorf("status after stop: exit %d", r.code)
	}

	// The JavaScript client's execs.
	file := filepath.Join(e.dir, "unit.txt")
	if err := os.WriteFile(file, []byte("unit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r = e.ok("pack", "--json", file)
	var packed struct {
		Units []struct {
			Sha256 string `json:"sha256"`
		} `json:"units"`
	}
	if err := json.Unmarshal([]byte(r.stdout), &packed); err != nil || len(packed.Units) != 1 || len(packed.Units[0].Sha256) != 64 {
		t.Errorf("pack --json: %v %s", err, r.stdout)
	}
	soon := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	r = e.run(nil, `{"hub":"unix:e2e","lease":{"id":"l-1","device":"mock-1","ttlSec":3600,"expiresAt":"`+soon+`"},"replaceStarted":true}`, "lease-file-update")
	if r.code != 0 {
		t.Fatalf("lease-file-update: exit %d %s", r.code, r.stderr)
	}
	if data, err := os.ReadFile(filepath.Join(e.dir, "daemon", "leases.json")); err != nil || !strings.Contains(string(data), "l-1") {
		t.Errorf("leases.json: %v %s", err, data)
	}
}

func TestE2E_LifecycleHandoff(t *testing.T) {
	e := newBinE2E(t)
	// A release: bin/mason and bin/masond, reached through a symlink.
	masond := filepath.Join(e.dir, "bin", "masond")
	if err := os.WriteFile(masond, []byte("#!/bin/sh\necho \"masond $*\"\necho \"pid $$\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	links := filepath.Join(e.dir, "links")
	if err := os.MkdirAll(links, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(links, "mason")
	if err := os.Symlink(e.bin, link); err != nil {
		t.Fatal(err)
	}
	r := e.runBin(link, []string{"PATH=/usr/bin:/bin"}, "", "status", "--data", "d")
	if r.code != 0 || !strings.HasPrefix(r.stdout, "masond status --data d\n") {
		t.Errorf("status: exit %d %s%s", r.code, r.stdout, r.stderr)
	}
	// No masond anywhere: the documented error, and nothing runs.
	solo := filepath.Join(e.dir, "solo", "bin")
	if err := os.MkdirAll(solo, 0o755); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(e.bin)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(solo, "mason"), data, 0o755); err != nil {
		t.Fatal(err)
	}
	r = e.runBin(filepath.Join(solo, "mason"), []string{"PATH=/usr/bin:/bin"}, "", "master")
	if r.code != 1 || r.stdout != "" || r.stderr != "mason master needs the Mason service (masond). Install it with install.sh, or run it where Mason is installed.\n" {
		t.Errorf("no masond: exit %d %q %q", r.code, r.stdout, r.stderr)
	}
	// A bare mason there prints its commands, not the needs-the-service error.
	r = e.runBin(filepath.Join(solo, "mason"), []string{"PATH=/usr/bin:/bin"}, "")
	if r.code != 0 || !strings.Contains(r.stdout, "USAGE:") || r.stderr != "" {
		t.Errorf("bare mason, no masond: exit %d %q %q", r.code, r.stdout, r.stderr)
	}
}
