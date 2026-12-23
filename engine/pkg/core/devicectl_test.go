package core

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// xcrunScript puts an xcrun on PATH that runs body.
func xcrunScript(t *testing.T, body string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "xcrun"), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func TestRunDevicectlJSON(t *testing.T) {
	xcrunScript(t, `[ "$1 $2 $3 $4 $6" = "devicectl list devices --json-output -q" ] || exit 9
while [ $# -gt 0 ]; do [ "$1" = "--json-output" ] && echo '{"ok":1}' > "$2"; shift; done`)
	got, err := RunDevicectlJSON(context.Background(), 10*time.Second, "list", "devices")
	if err != nil || strings.TrimSpace(string(got)) != `{"ok":1}` {
		t.Errorf("%q, %v", got, err)
	}
	xcrunScript(t, "echo boom >&2; exit 1")
	if _, err := RunDevicectlJSON(context.Background(), 10*time.Second, "list"); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Errorf("a failure: %v", err)
	}
	t.Setenv("TMPDIR", filepath.Join(t.TempDir(), "missing"))
	if _, err := RunDevicectlJSON(context.Background(), time.Second, "list"); err == nil {
		t.Error("passed without a temporary file")
	}
}

func TestXcrunEndsWithItsContext(t *testing.T) {
	xcrunScript(t, "exec sleep 30")
	begun := time.Now()
	if _, err := RunDevicectlJSON(context.Background(), 200*time.Millisecond, "list"); err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Errorf("the timeout: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := RunDevicectlJSON(ctx, 30*time.Second, "list"); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("the caller's context: %v", err)
	}
	if _, err := RunXcrunContext(ctx, "simctl"); err == nil {
		t.Error("xcrun passed on an ended context")
	}
	if took := time.Since(begun); took > 10*time.Second {
		t.Errorf("took %s", took)
	}
	xcrunScript(t, `echo "$@"`)
	if out, err := RunXcrun("simctl", "list"); err != nil || string(out) != "simctl list\n" {
		t.Errorf("%q, %v", out, err)
	}
}
