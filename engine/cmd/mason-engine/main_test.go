package main

import (
	"bytes"
	"errors"
	"path/filepath"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/config"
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
	t.Cleanup(func() { config.SetCacheDir("") })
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
	if code := run([]string{"mason-engine", "--no-such-flag"}, env, home, &stderr); code != 2 {
		t.Errorf("bad usage: exit %d", code)
	}
}
