package main

import (
	"bytes"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestCacheDir(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	home := func() (string, error) { return "/u", nil }
	noHome := func() (string, error) { return "", errors.New("no home") }
	if got := cacheDir(env(nil), home); got != filepath.Join("/u", ".mason", "daemon", "cache") {
		t.Errorf("default: %q", got)
	}
	if got := cacheDir(env(map[string]string{"MASON_DAEMON_HOME": "/d"}), noHome); got != filepath.Join("/d", "cache") {
		t.Errorf("MASON_DAEMON_HOME: %q", got)
	}
	if got := cacheDir(env(nil), noHome); got != "" {
		t.Errorf("no home: %q", got)
	}
}

func TestRunSetsTheCacheAndRunsTheHubApp(t *testing.T) {
	t.Cleanup(func() { config.SetCacheDir(""); daemon.SetBrand(daemon.DefaultBrand) })
	env := func(k string) string {
		if k == "MASON_DAEMON_HOME" {
			return "/d"
		}
		return ""
	}
	home := func() (string, error) { return "/u", nil }
	var stderr bytes.Buffer
	if code := run([]string{"mason-engine", "version"}, env, home, &stderr); code != 0 {
		t.Fatalf("version: exit %d, %s", code, stderr.String())
	}
	if got := config.GetCacheDir(); got != filepath.Join("/d", "cache") {
		t.Errorf("GetCacheDir() = %q", got)
	}
	// The hub's home is mason's daemon home, and its names stay maestro-d's.
	t.Setenv("MASON_DAEMON_HOME", "/d")
	if got := daemon.HubRunDir(); got != filepath.Join("/d", "hub", "run") {
		t.Errorf("HubRunDir() = %q", got)
	}
	t.Setenv("MASON_DAEMON_HOME", "")
	t.Setenv("HOME", "/u")
	if got := daemon.HubRunDir(); got != filepath.Join("/u", ".mason", "daemon", "hub", "run") {
		t.Errorf("default HubRunDir() = %q", got)
	}
	if daemon.Name() != "maestro-d" || daemon.Env(daemon.EnvName) != daemon.EnvName {
		t.Errorf("names: %s, %s", daemon.Name(), daemon.Env(daemon.EnvName))
	}
	if code := run([]string{"mason-engine", "--no-such-flag"}, env, home, &stderr); code != 2 {
		t.Errorf("bad usage: exit %d", code)
	}
	// serve replaces the hub commands; without its flags it is a usage
	// error, and a key it cannot read fails with 1.
	if code := run([]string{"mason-engine", "serve", "--help"}, env, home, &stderr); code != 0 {
		t.Errorf("serve --help: exit %d", code)
	}
	if code := run([]string{"mason-engine", "start", "--foreground"}, env, home, &stderr); code != 2 {
		t.Errorf("start: exit %d", code)
	}
	stderr.Reset()
	if code := run([]string{"mason-engine", "serve", "--name", "n"}, env, home, &stderr); code != 2 || !strings.Contains(stderr.String(), "admin-socket") {
		t.Errorf("serve without its sockets: exit %d, %s", code, stderr.String())
	}
	dir := t.TempDir()
	t.Setenv("MASON_DAEMON_HOME", dir)
	stderr.Reset()
	code := run([]string{"mason-engine", "serve", "--home", dir, "--admin-socket", filepath.Join(dir, "a.sock"), "--front-socket", filepath.Join(dir, "f.sock"),
		"--principal-key-file", filepath.Join(dir, "missing"), "--name", "n"}, env, home, &stderr)
	if code != 1 || !strings.Contains(stderr.String(), "--principal-key-file") {
		t.Errorf("serve with no key: exit %d, %s", code, stderr.String())
	}
}
