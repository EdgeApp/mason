package device

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

// recordADB records each adb call's arguments and fails those that contain
// fail, when it is set.
func recordADB(t *testing.T, fail *string) *[]string {
	t.Helper()
	calls := &[]string{}
	prev := execCommandContext
	t.Cleanup(func() { execCommandContext = prev })
	execCommandContext = func(ctx context.Context, _ string, args ...string) *exec.Cmd {
		call := strings.Join(args, " ")
		*calls = append(*calls, call)
		if *fail == "hang" {
			return exec.CommandContext(ctx, "sleep", "30")
		}
		if *fail != "" && strings.Contains(call, *fail) {
			return exec.CommandContext(ctx, "sh", "-c", "echo refused >&2; exit 1")
		}
		return exec.CommandContext(ctx, "true")
	}
	return calls
}

func forwardDevice(t *testing.T) (*AndroidDevice, string) {
	t.Helper()
	d := &AndroidDevice{serial: fmt.Sprintf("FWD-%d-%s", os.Getpid(), t.Name()), adbPath: "adb"}
	path := d.CDPSocketPath()
	t.Cleanup(func() { _ = os.Remove(path) })
	return d, path
}

func TestOpenSocketForward_Unix(t *testing.T) {
	fail := ""
	calls := recordADB(t, &fail)
	d, path := forwardDevice(t)
	forward := "-s " + d.serial + " forward localfilesystem:" + path + " localabstract:chrome_devtools_remote"
	remove := "-s " + d.serial + " forward --remove localfilesystem:" + path

	f, err := d.OpenSocketForward(context.Background(), "chrome_devtools_remote", false)
	if err != nil {
		t.Fatal(err)
	}
	if f.Network != "unix" || f.Address != path {
		t.Errorf("forward at %s %s", f.Network, f.Address)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil { // adb makes the socket
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Errorf("Close: %v", err)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Errorf("Close left the socket file: %v", err)
	}
	if want := []string{forward, remove}; !slices.Equal(*calls, want) {
		t.Errorf("adb ran %q, want %q", *calls, want)
	}

	// A file left behind goes first, also when adb knows no forward to it.
	*calls = nil
	fail = "--remove"
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	f, err = d.OpenSocketForward(context.Background(), "chrome_devtools_remote", false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Errorf("the stale file is still there: %v", err)
	}
	if want := []string{remove, forward}; !slices.Equal(*calls, want) {
		t.Errorf("adb ran %q, want %q", *calls, want)
	}
	if err := f.Close(); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Errorf("Close hid adb's error: %v", err)
	}

	// adb's refusal is the caller's error.
	fail = "localabstract"
	if _, err := d.OpenSocketForward(context.Background(), "chrome_devtools_remote", false); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Errorf("got %v", err)
	}

	// Something at the path that cannot be removed.
	fail = ""
	if err := os.MkdirAll(path+"/child", 0o700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(path + "/child"); _ = os.Remove(path) })
	if _, err := d.OpenSocketForward(context.Background(), "chrome_devtools_remote", false); err == nil || !strings.Contains(err.Error(), "remove socket file") {
		t.Errorf("got %v", err)
	}
}

func TestOpenSocketForward_TCP(t *testing.T) {
	fail := ""
	calls := recordADB(t, &fail)
	d, _ := forwardDevice(t)
	f, err := d.OpenSocketForward(context.Background(), "webview_devtools_remote_41", true)
	if err != nil {
		t.Fatal(err)
	}
	port, found := strings.CutPrefix(f.Address, "127.0.0.1:")
	if f.Network != "tcp" || !found {
		t.Errorf("forward at %s %s", f.Network, f.Address)
	}
	if err := f.Close(); err != nil {
		t.Errorf("Close: %v", err)
	}
	want := []string{
		"-s " + d.serial + " forward tcp:" + port + " localabstract:webview_devtools_remote_41",
		"-s " + d.serial + " forward --remove tcp:" + port,
	}
	if !slices.Equal(*calls, want) {
		t.Errorf("adb ran %q, want %q", *calls, want)
	}
	fail = "forward"
	if _, err := d.OpenSocketForward(context.Background(), "webview_devtools_remote_41", true); err == nil {
		t.Error("adb's error is lost")
	}
}

// An adb that hangs holds neither the opening nor the removal, and a forward
// it may still have goes with the next opening.
func TestOpenSocketForward_HungADB(t *testing.T) {
	limit := forwardRemoveLimit
	forwardRemoveLimit = 100 * time.Millisecond
	t.Cleanup(func() { forwardRemoveLimit = limit })
	fail := ""
	calls := recordADB(t, &fail)
	d, path := forwardDevice(t)
	for _, tcp := range []bool{false, true} {
		fail = ""
		f, err := d.OpenSocketForward(context.Background(), "chrome_devtools_remote", tcp)
		if err != nil {
			t.Fatal(err)
		}
		if !tcp {
			if err := os.WriteFile(path, nil, 0o600); err != nil { // adb makes the socket
				t.Fatal(err)
			}
		}
		fail = "hang"
		started := time.Now()
		if err := f.Close(); !errors.Is(err, errForwardKept) {
			t.Errorf("Close: %v", err)
		}
		for range 2 {
			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
			if _, err := d.OpenSocketForward(ctx, "chrome_devtools_remote", tcp); err == nil {
				t.Error("opened with an adb that hangs")
			}
			cancel()
		}
		if took := time.Since(started); took > 10*time.Second {
			t.Errorf("a hung adb held it for %v", took)
		}
	}
	if _, err := os.Lstat(path); err != nil {
		t.Errorf("the file of a forward adb may have is gone: %v", err)
	}
	fail, *calls = "", nil
	if _, err := d.OpenSocketForward(context.Background(), "chrome_devtools_remote", false); err != nil {
		t.Error(err)
	}
	if len(*calls) != 2 || !strings.Contains((*calls)[0], "--remove") {
		t.Errorf("adb ran %q", *calls)
	}
}

func TestSocketForward_Close(t *testing.T) {
	if err := NewSocketForward("tcp", "127.0.0.1:1", nil).Close(); err != nil {
		t.Error(err)
	}
	failed := errors.New("failed")
	if err := NewSocketForward("tcp", "127.0.0.1:1", func() error { return failed }).Close(); !errors.Is(err, failed) {
		t.Error(err)
	}
}

// OpenPortForward is the same forward, of a path of the caller's to a port of
// the device.
func TestOpenPortForward(t *testing.T) {
	fail := ""
	calls := recordADB(t, &fail)
	d, path := forwardDevice(t)
	forward := "-s " + d.serial + " forward localfilesystem:" + path + " tcp:54321"
	remove := "-s " + d.serial + " forward --remove localfilesystem:" + path
	if err := os.WriteFile(path, nil, 0o600); err != nil { // left by a killed process
		t.Fatal(err)
	}
	end, err := d.OpenPortForward(context.Background(), path, 54321)
	if err != nil {
		t.Fatal(err)
	}
	if err := end(); err != nil {
		t.Error(err)
	}
	if want := []string{remove, forward, remove}; !slices.Equal(*calls, want) {
		t.Errorf("adb ran %q, want %q", *calls, want)
	}
	fail = "tcp:54321"
	if _, err := d.OpenPortForward(context.Background(), path, 54321); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Errorf("got %v", err)
	}
}

// An adb killed while it opens a forward may have made it: both it and the
// file go at once.
func TestOpenPortForward_CutOff(t *testing.T) {
	prev := execCommandContext
	t.Cleanup(func() { execCommandContext = prev })
	d, path := forwardDevice(t)
	removed := 0
	execCommandContext = func(ctx context.Context, _ string, args ...string) *exec.Cmd {
		if slices.Contains(args, "--remove") {
			removed++
			return exec.CommandContext(ctx, "true")
		}
		return exec.CommandContext(ctx, "sh", "-c", `: >"$0"; exec sleep 30`, path)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, err := d.OpenPortForward(ctx, path, 54321); err == nil {
		t.Error("opened with a killed adb")
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) || removed != 1 {
		t.Errorf("the socket's file: %v; %d removals", err, removed)
	}
}
