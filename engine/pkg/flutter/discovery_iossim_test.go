package flutter

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// fakeXcrun puts a script named xcrun first in the PATH.
func fakeXcrun(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "xcrun"), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func TestDiscoverVMServiceIOS(t *testing.T) {
	ctx := context.Background()
	fakeXcrun(t, `echo "Runner[1] The Dart VM service is listening on http://127.0.0.1:54321/tok=/"`)
	if url, err := DiscoverVMServiceIOS(ctx, "SIM"); err != nil || url != "ws://127.0.0.1:54321/tok=/ws" {
		t.Errorf("got %q, %v", url, err)
	}
	fakeXcrun(t, "echo nothing")
	if url, err := DiscoverVMServiceIOS(ctx, "SIM"); err != nil || url != "" {
		t.Errorf("got %q, %v for an app without Flutter", url, err)
	}
	fakeXcrun(t, "exit 1")
	if _, err := DiscoverVMServiceIOS(ctx, "SIM"); err == nil {
		t.Error("a failed command should be an error")
	}
}

func TestDiscoverVMServiceIOS_EndsWithItsContext(t *testing.T) {
	fakeXcrun(t, "exec sleep 30")
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := DiscoverVMServiceIOS(ctx, "SIM"); err == nil {
		t.Error("a killed command should be an error")
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("the command outlived its context: %v", took)
	}
}

func TestParseIOSVMServiceLog(t *testing.T) {
	output := `2026-03-02 10:00:00.000 Df Runner[1234] The Dart VM service is listening on http://127.0.0.1:54321/xYz789Token/
`
	port, token := lastVMService(output)
	if port != 54321 {
		t.Errorf("port = %d, want 54321", port)
	}
	if token != "xYz789Token" {
		t.Errorf("token = %q, want %q", token, "xYz789Token")
	}
}

func TestParseIOSVMServiceLog_MultipleRestarts(t *testing.T) {
	output := `2026-03-02 10:00:00.000 Df Runner[1000] The Dart VM service is listening on http://127.0.0.1:11111/oldToken/
2026-03-02 10:00:05.000 Df Runner[2000] The Dart VM service is listening on http://127.0.0.1:22222/newToken/
`
	port, token := lastVMService(output)
	if port != 22222 {
		t.Errorf("port = %d, want 22222 (most recent)", port)
	}
	if token != "newToken" {
		t.Errorf("token = %q, want %q (most recent)", token, "newToken")
	}
}

func TestParseIOSVMServiceLog_NotFlutterApp(t *testing.T) {
	output := `2026-03-02 10:00:00.000 Df SpringBoard[123] some other log message
2026-03-02 10:00:01.000 Df UIKitApp[456] no flutter here
`
	port, token := lastVMService(output)
	if port != 0 {
		t.Errorf("port = %d, want 0 for non-Flutter app", port)
	}
	if token != "" {
		t.Errorf("token = %q, want empty for non-Flutter app", token)
	}
}

func TestParseIOSVMServiceLog_Empty(t *testing.T) {
	port, token := lastVMService("")
	if port != 0 {
		t.Errorf("port = %d, want 0 for empty output", port)
	}
	if token != "" {
		t.Errorf("token = %q, want empty for empty output", token)
	}
}
