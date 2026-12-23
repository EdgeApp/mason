package usbreenum

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
)

// fakeUSBHelper puts an executable mason-usb-reenumerate beside a fake
// engine in a fresh directory, makes the host darwin and the engine that
// fake, and returns the helper's path. runHelper is left as it is.
func fakeUSBHelper(t *testing.T, script string) string {
	t.Helper()
	dir := t.TempDir()
	helper := filepath.Join(dir, helperName)
	if err := os.WriteFile(helper, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	engine := filepath.Join(dir, "mason-engine")
	if err := os.WriteFile(engine, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	prevGOOS, prevExe, prevRun, prevTimeout := GOOS, Executable, runHelper, helperTimeout
	t.Cleanup(func() { GOOS, Executable, runHelper, helperTimeout = prevGOOS, prevExe, prevRun, prevTimeout })
	GOOS = "darwin"
	Executable = func() (string, error) { return engine, nil }
	return helper
}

// stubUSBHelper replaces runHelper with one that records its arguments and
// answers code and stderr.
func stubUSBHelper(t *testing.T, code int, stderr string) *[]string {
	t.Helper()
	fakeUSBHelper(t, "#!/bin/sh\n")
	var args []string
	runHelper = func(_ context.Context, helper, serial string) (int, string, error) {
		args = append(args, helper, serial)
		return code, stderr, nil
	}
	return &args
}

func TestReenumerateRunsTheHelperWithTheSerial(t *testing.T) {
	args := stubUSBHelper(t, 0, "")
	res, err := Reenumerate(context.Background(), "00008110-001A2B3C4D5E801E")
	if err != nil || res.Seized {
		t.Fatalf("Reenumerate = %+v, %v; want a plain open", res, err)
	}
	want := filepath.Join(filepath.Dir((*args)[0]), helperName)
	if len(*args) != 2 || (*args)[0] != want || (*args)[1] != "00008110001A2B3C4D5E801E" {
		t.Fatalf("helper ran with %q, want [%s 00008110001A2B3C4D5E801E]", *args, want)
	}
}

func TestReenumerateSeize(t *testing.T) {
	stubUSBHelper(t, 3, "")
	res, err := Reenumerate(context.Background(), "00008110-001A2B3C4D5E801E")
	if err != nil || !res.Seized {
		t.Fatalf("Reenumerate = %+v, %v; want a seize", res, err)
	}
}

func TestReenumerateFailingExits(t *testing.T) {
	for code, meaning := range map[int]string{
		2:  "usage: not exactly one argument",
		4:  "no USB device with that serial",
		5:  "the plugin or the device interface could not be created",
		6:  "both the plain open and the seize failed",
		7:  "USBDeviceReEnumerate failed",
		99: "unknown exit",
	} {
		stubUSBHelper(t, code, "IOKit said 0xe00002c5\n")
		_, err := Reenumerate(context.Background(), "00008110-001A2B3C4D5E801E")
		if err == nil {
			t.Fatalf("exit %d: no error", code)
		}
		if errors.Is(err, ErrUnsupported) {
			t.Fatalf("exit %d: %v is ErrUnsupported", code, err)
		}
		// Exit 7 and an unknown one may have re-enumerated the phone.
		if got, want := errors.Is(err, ErrNotStarted), code < 7; got != want {
			t.Errorf("exit %d: matches ErrNotStarted %v, want %v", code, got, want)
		}
		for _, part := range []string{meaning, "00008110001A2B3C4D5E801E", "IOKit said 0xe00002c5"} {
			if !strings.Contains(err.Error(), part) {
				t.Errorf("exit %d: %q does not name %q", code, err, part)
			}
		}
	}
}

func TestReenumerateTimeout(t *testing.T) {
	fakeUSBHelper(t, "#!/bin/sh\n")
	helperTimeout = 20 * time.Millisecond
	runHelper = func(ctx context.Context, _, _ string) (int, string, error) {
		<-ctx.Done()
		return -1, "", ctx.Err()
	}
	_, err := Reenumerate(context.Background(), "00008110-001A2B3C4D5E801E")
	if err == nil || !strings.Contains(err.Error(), "no answer within 20ms") || errors.Is(err, ErrNotStarted) {
		t.Fatalf("Reenumerate = %v, want a timeout", err)
	}
}

// A run the hub's stop cuts short says so, not that the helper did not
// answer.
func TestReenumerateHubStops(t *testing.T) {
	fakeUSBHelper(t, "#!/bin/sh\n")
	runHelper = func(ctx context.Context, _, _ string) (int, string, error) {
		<-ctx.Done()
		return -1, "", ctx.Err()
	}
	hub, stop := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, stop)
	_, err := Reenumerate(hub, "00008110-001A2B3C4D5E801E")
	if err == nil || !strings.Contains(err.Error(), "the hub stopped before it answered") || strings.Contains(err.Error(), "no answer") || errors.Is(err, ErrNotStarted) {
		t.Fatalf("Reenumerate = %v, want the hub's stop", err)
	}
}

func TestReenumerateRunFailure(t *testing.T) {
	fakeUSBHelper(t, "#!/bin/sh\n")
	runHelper = func(context.Context, string, string) (int, string, error) {
		return -1, "", errors.New("exec format error")
	}
	_, err := Reenumerate(context.Background(), "00008110-001A2B3C4D5E801E")
	if err == nil || !strings.Contains(err.Error(), "exec format error") || errors.Is(err, ErrUnsupported) || errors.Is(err, ErrNotStarted) {
		t.Fatalf("Reenumerate = %v, want the run's error", err)
	}
}

// A program the system cannot run never reached the phone.
func TestReenumerateProgramCannotStart(t *testing.T) {
	helper := fakeUSBHelper(t, "#!/bin/sh\n")
	if err := os.Chmod(helper, 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := Reenumerate(context.Background(), "00008110-001A2B3C4D5E801E")
	if !errors.Is(err, ErrNotStarted) || !errors.Is(err, os.ErrPermission) || errors.Is(err, ErrUnsupported) {
		t.Fatalf("Reenumerate = %v, want permission denied and ErrNotStarted", err)
	}
}

// A program killed while it ran may have re-enumerated the phone.
func TestReenumerateProgramKilled(t *testing.T) {
	fakeUSBHelper(t, "#!/bin/sh\nkill -9 $$\n")
	_, err := Reenumerate(context.Background(), "00008110-001A2B3C4D5E801E")
	if err == nil || errors.Is(err, ErrNotStarted) {
		t.Fatalf("Reenumerate = %v, want an error that is not ErrNotStarted", err)
	}
}

func TestReenumerateUnsupported(t *testing.T) {
	helper := fakeUSBHelper(t, "#!/bin/sh\n")
	ran := false
	runHelper = func(context.Context, string, string) (int, string, error) {
		ran = true
		return 0, "", nil
	}

	GOOS = "linux"
	if _, err := Reenumerate(context.Background(), "u"); !errors.Is(err, ErrUnsupported) || !errors.Is(err, ErrNotStarted) {
		t.Fatalf("linux: %v, want ErrUnsupported and ErrNotStarted", err)
	}

	GOOS = "darwin"
	if err := os.Remove(helper); err != nil {
		t.Fatal(err)
	}
	if _, err := Reenumerate(context.Background(), "u"); !errors.Is(err, ErrUnsupported) || !errors.Is(err, ErrNotStarted) {
		t.Fatalf("no helper: %v, want ErrUnsupported and ErrNotStarted", err)
	}

	Executable = func() (string, error) { return "", errors.New("no executable") }
	if _, err := Reenumerate(context.Background(), "u"); !errors.Is(err, ErrUnsupported) || !errors.Is(err, ErrNotStarted) {
		t.Fatalf("no executable: %v, want ErrUnsupported and ErrNotStarted", err)
	}
	if ran {
		t.Fatal("the helper ran on a host that cannot re-enumerate")
	}
}

func TestSupported(t *testing.T) {
	helper := fakeUSBHelper(t, "#!/bin/sh\n")
	want, _ := filepath.EvalSymlinks(helper)
	if got, err := Supported(); err != nil || got != want {
		t.Fatalf("Supported = %q, %v; want %q", got, err, want)
	}
}

func TestHelperPathFollowsTheEngineSymlink(t *testing.T) {
	helper := fakeUSBHelper(t, "#!/bin/sh\n")
	link := filepath.Join(t.TempDir(), "mason-engine")
	if err := os.Symlink(filepath.Join(filepath.Dir(helper), "mason-engine"), link); err != nil {
		t.Fatal(err)
	}
	Executable = func() (string, error) { return link, nil }
	got, err := helperPath()
	if err != nil {
		t.Fatal(err)
	}
	want, _ := filepath.EvalSymlinks(helper)
	if got != want {
		t.Fatalf("helperPath = %s, want %s", got, want)
	}
}

// runProgram runs a real program: a script standing in for the helper.
func TestRunProgram(t *testing.T) {
	dir := t.TempDir()
	script := func(name, body string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
			t.Fatal(err)
		}
		return path
	}

	code, stderr, err := runProgram(context.Background(), script("ok", `[ "$#" -eq 1 ] && [ "$1" = SERIAL ] || exit 9`+"\necho opened\n"), "SERIAL")
	if code != 0 || stderr != "" || err != nil {
		t.Fatalf("ok: %d %q %v", code, stderr, err)
	}

	code, stderr, err = runProgram(context.Background(), script("seize", "echo seized >&2\nexit 3\n"), "SERIAL")
	if code != 3 || stderr != "seized\n" || err != nil {
		t.Fatalf("seize: %d %q %v", code, stderr, err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, _, err = runProgram(ctx, script("hang", "exec sleep 10\n"), "SERIAL")
	if err == nil {
		t.Fatal("hang: no error once the context ended")
	}

	if _, _, err = runProgram(context.Background(), filepath.Join(dir, "missing"), "SERIAL"); err == nil {
		t.Fatal("missing: no error")
	}
}

// usbListing is a usbmux answer with these entries.
func usbListing(entries ...goios.DeviceEntry) goios.DeviceList {
	return goios.DeviceList{DeviceList: entries}
}

func usbEntry(id int, udid, connection string) goios.DeviceEntry {
	return goios.DeviceEntry{DeviceID: id, Properties: goios.DeviceProperties{SerialNumber: udid, ConnectionType: connection}}
}

func stubListUSB(t *testing.T, list func() (goios.DeviceList, error)) {
	t.Helper()
	prevList, prevTimeout := ListUSB, listTimeout
	t.Cleanup(func() { ListUSB, listTimeout = prevList, prevTimeout })
	ListUSB = list
}

func TestDeviceID(t *testing.T) {
	const udid = "00008110-001A2B3C4D5E801E"
	for _, tc := range []struct {
		name   string
		list   goios.DeviceList
		err    error
		wantID int
		wantOK bool
		// wantErr says the listing shows nothing of where the phone is.
		wantErr bool
	}{
		{"usb", usbListing(usbEntry(4, "other", "USB"), usbEntry(7, udid, "Network"), usbEntry(12, udid, "USB")), nil, 12, true, false},
		{"network only", usbListing(usbEntry(7, udid, "Network")), nil, 0, false, false},
		{"absent", usbListing(usbEntry(4, "other", "USB")), nil, 0, false, false},
		{"listing failed", goios.DeviceList{}, errors.New("no usbmuxd"), 0, false, true},
	} {
		stubListUSB(t, func() (goios.DeviceList, error) { return tc.list, tc.err })
		id, ok, err := DeviceID(udid)
		if id != tc.wantID || ok != tc.wantOK || (err != nil) != tc.wantErr {
			t.Errorf("%s: DeviceID = %d, %v, %v; want %d, %v, error %v", tc.name, id, ok, err, tc.wantID, tc.wantOK, tc.wantErr)
		}
	}
}

func TestDeviceIDGivesUpOnAListingThatNeverAnswers(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	stubListUSB(t, func() (goios.DeviceList, error) {
		<-release
		return usbListing(usbEntry(12, "u", "USB")), nil
	})
	listTimeout = 30 * time.Millisecond
	start := time.Now()
	id, ok, err := DeviceID("u")
	if id != 0 || ok || err == nil || !strings.Contains(err.Error(), "did not answer within 30ms") {
		t.Fatalf("DeviceID = %d, %v, %v; want no answer", id, ok, err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("DeviceID took %v past its %v bound", took, listTimeout)
	}
}

func TestDevices(t *testing.T) {
	stubListUSB(t, func() (goios.DeviceList, error) {
		return usbListing(usbEntry(4, "a", "USB"), usbEntry(7, "b", "Network"), usbEntry(12, "b", "USB"), usbEntry(9, "c", "Network")), nil
	})
	got, err := Devices()
	if want := map[string]int{"a": 4, "b": 12}; err != nil || !maps.Equal(got, want) {
		t.Fatalf("Devices = %v, %v; want %v", got, err, want)
	}

	down := errors.New("no usbmuxd")
	stubListUSB(t, func() (goios.DeviceList, error) { return goios.DeviceList{}, down })
	if got, err := Devices(); got != nil || !errors.Is(err, down) {
		t.Fatalf("Devices = %v, %v; want the listing's error", got, err)
	}

	release := make(chan struct{})
	defer close(release)
	stubListUSB(t, func() (goios.DeviceList, error) {
		<-release
		return goios.DeviceList{}, nil
	})
	listTimeout = 30 * time.Millisecond
	if got, err := Devices(); got != nil || err == nil || !strings.Contains(err.Error(), "did not answer within 30ms") {
		t.Fatalf("Devices = %v, %v; want no answer", got, err)
	}
}
