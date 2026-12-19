package hubd

import (
	"context"
	"errors"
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
	helper := filepath.Join(dir, usbHelperName)
	if err := os.WriteFile(helper, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	engine := filepath.Join(dir, "mason-engine")
	if err := os.WriteFile(engine, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	prevGOOS, prevExe, prevRun, prevTimeout := usbGOOS, usbExecutable, runHelper, usbHelperTimeout
	t.Cleanup(func() { usbGOOS, usbExecutable, runHelper, usbHelperTimeout = prevGOOS, prevExe, prevRun, prevTimeout })
	usbGOOS = "darwin"
	usbExecutable = func() (string, error) { return engine, nil }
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

func TestReenumerateUSBRunsTheHelperWithTheSerial(t *testing.T) {
	args := stubUSBHelper(t, 0, "")
	res, err := reenumerateUSB(context.Background(), "00008110-001A2B3C4D5E801E")
	if err != nil || res.seized {
		t.Fatalf("reenumerateUSB = %+v, %v; want a plain open", res, err)
	}
	want := filepath.Join(filepath.Dir((*args)[0]), usbHelperName)
	if len(*args) != 2 || (*args)[0] != want || (*args)[1] != "00008110001A2B3C4D5E801E" {
		t.Fatalf("helper ran with %q, want [%s 00008110001A2B3C4D5E801E]", *args, want)
	}
}

func TestReenumerateUSBSeize(t *testing.T) {
	stubUSBHelper(t, 3, "")
	res, err := reenumerateUSB(context.Background(), "00008110-001A2B3C4D5E801E")
	if err != nil || !res.seized {
		t.Fatalf("reenumerateUSB = %+v, %v; want a seize", res, err)
	}
}

func TestReenumerateUSBFailingExits(t *testing.T) {
	for code, meaning := range map[int]string{
		2:  "usage: not exactly one argument",
		4:  "no USB device with that serial",
		5:  "the plugin or the device interface could not be created",
		6:  "both the plain open and the seize failed",
		7:  "USBDeviceReEnumerate failed",
		99: "unknown exit",
	} {
		stubUSBHelper(t, code, "IOKit said 0xe00002c5\n")
		_, err := reenumerateUSB(context.Background(), "00008110-001A2B3C4D5E801E")
		if err == nil {
			t.Fatalf("exit %d: no error", code)
		}
		if errors.Is(err, errUSBUnsupported) {
			t.Fatalf("exit %d: %v is errUSBUnsupported", code, err)
		}
		for _, part := range []string{meaning, "00008110001A2B3C4D5E801E", "IOKit said 0xe00002c5"} {
			if !strings.Contains(err.Error(), part) {
				t.Errorf("exit %d: %q does not name %q", code, err, part)
			}
		}
	}
}

func TestReenumerateUSBTimeout(t *testing.T) {
	fakeUSBHelper(t, "#!/bin/sh\n")
	usbHelperTimeout = 20 * time.Millisecond
	runHelper = func(ctx context.Context, _, _ string) (int, string, error) {
		<-ctx.Done()
		return -1, "", ctx.Err()
	}
	_, err := reenumerateUSB(context.Background(), "00008110-001A2B3C4D5E801E")
	if err == nil || !strings.Contains(err.Error(), "no answer within 20ms") {
		t.Fatalf("reenumerateUSB = %v, want a timeout", err)
	}
}

// A run the hub's stop cuts short says so, not that the helper did not
// answer.
func TestReenumerateUSBHubStops(t *testing.T) {
	fakeUSBHelper(t, "#!/bin/sh\n")
	runHelper = func(ctx context.Context, _, _ string) (int, string, error) {
		<-ctx.Done()
		return -1, "", ctx.Err()
	}
	hub, stop := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, stop)
	_, err := reenumerateUSB(hub, "00008110-001A2B3C4D5E801E")
	if err == nil || !strings.Contains(err.Error(), "the hub stopped before it answered") || strings.Contains(err.Error(), "no answer") {
		t.Fatalf("reenumerateUSB = %v, want the hub's stop", err)
	}
}

func TestReenumerateUSBRunFailure(t *testing.T) {
	fakeUSBHelper(t, "#!/bin/sh\n")
	runHelper = func(context.Context, string, string) (int, string, error) {
		return -1, "", errors.New("exec format error")
	}
	_, err := reenumerateUSB(context.Background(), "00008110-001A2B3C4D5E801E")
	if err == nil || !strings.Contains(err.Error(), "exec format error") || errors.Is(err, errUSBUnsupported) {
		t.Fatalf("reenumerateUSB = %v, want the run's error", err)
	}
}

func TestReenumerateUSBUnsupported(t *testing.T) {
	helper := fakeUSBHelper(t, "#!/bin/sh\n")
	ran := false
	runHelper = func(context.Context, string, string) (int, string, error) {
		ran = true
		return 0, "", nil
	}

	usbGOOS = "linux"
	if _, err := reenumerateUSB(context.Background(), "u"); !errors.Is(err, errUSBUnsupported) {
		t.Fatalf("linux: %v, want errUSBUnsupported", err)
	}

	usbGOOS = "darwin"
	if err := os.Remove(helper); err != nil {
		t.Fatal(err)
	}
	if _, err := reenumerateUSB(context.Background(), "u"); !errors.Is(err, errUSBUnsupported) {
		t.Fatalf("no helper: %v, want errUSBUnsupported", err)
	}

	usbExecutable = func() (string, error) { return "", errors.New("no executable") }
	if _, err := reenumerateUSB(context.Background(), "u"); !errors.Is(err, errUSBUnsupported) {
		t.Fatalf("no executable: %v, want errUSBUnsupported", err)
	}
	if ran {
		t.Fatal("the helper ran on a host that cannot re-enumerate")
	}
}

// The preparer asks usbSupported before it counts an attempt.
func TestPreparerUSBSupport(t *testing.T) {
	helper := fakeUSBHelper(t, "#!/bin/sh\n")
	p := newPreparer(&Server{})
	usbGOOS = "darwin"
	if err := p.usbSupport(); err != nil {
		t.Fatalf("darwin with the helper: %v", err)
	}
	want, _ := filepath.EvalSymlinks(helper)
	if got, err := usbSupported(); err != nil || got != want {
		t.Fatalf("usbSupported = %q, %v; want %q", got, err, want)
	}
	usbGOOS = "linux"
	if err := p.usbSupport(); !errors.Is(err, errUSBUnsupported) {
		t.Fatalf("linux: %v, want errUSBUnsupported", err)
	}
}

func TestUSBHelperPathFollowsTheEngineSymlink(t *testing.T) {
	helper := fakeUSBHelper(t, "#!/bin/sh\n")
	link := filepath.Join(t.TempDir(), "mason-engine")
	if err := os.Symlink(filepath.Join(filepath.Dir(helper), "mason-engine"), link); err != nil {
		t.Fatal(err)
	}
	usbExecutable = func() (string, error) { return link, nil }
	got, err := usbHelperPath()
	if err != nil {
		t.Fatal(err)
	}
	want, _ := filepath.EvalSymlinks(helper)
	if got != want {
		t.Fatalf("usbHelperPath = %s, want %s", got, want)
	}
}

// runUSBHelper runs a real program: a script standing in for the helper.
func TestRunUSBHelper(t *testing.T) {
	dir := t.TempDir()
	script := func(name, body string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
			t.Fatal(err)
		}
		return path
	}

	code, stderr, err := runUSBHelper(context.Background(), script("ok", `[ "$#" -eq 1 ] && [ "$1" = SERIAL ] || exit 9`+"\necho opened\n"), "SERIAL")
	if code != 0 || stderr != "" || err != nil {
		t.Fatalf("ok: %d %q %v", code, stderr, err)
	}

	code, stderr, err = runUSBHelper(context.Background(), script("seize", "echo seized >&2\nexit 3\n"), "SERIAL")
	if code != 3 || stderr != "seized\n" || err != nil {
		t.Fatalf("seize: %d %q %v", code, stderr, err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, _, err = runUSBHelper(ctx, script("hang", "exec sleep 10\n"), "SERIAL")
	if err == nil {
		t.Fatal("hang: no error once the context ended")
	}

	if _, _, err = runUSBHelper(context.Background(), filepath.Join(dir, "missing"), "SERIAL"); err == nil {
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
	prevList, prevTimeout := listUSB, usbListTimeout
	t.Cleanup(func() { listUSB, usbListTimeout = prevList, prevTimeout })
	listUSB = list
}

func TestUSBDeviceID(t *testing.T) {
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
		id, ok, err := usbDeviceID(udid)
		if id != tc.wantID || ok != tc.wantOK || (err != nil) != tc.wantErr {
			t.Errorf("%s: usbDeviceID = %d, %v, %v; want %d, %v, error %v", tc.name, id, ok, err, tc.wantID, tc.wantOK, tc.wantErr)
		}
	}
}

func TestUSBDeviceIDGivesUpOnAListingThatNeverAnswers(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	stubListUSB(t, func() (goios.DeviceList, error) {
		<-release
		return usbListing(usbEntry(12, "u", "USB")), nil
	})
	usbListTimeout = 30 * time.Millisecond
	start := time.Now()
	id, ok, err := usbDeviceID("u")
	if id != 0 || ok || err == nil || !strings.Contains(err.Error(), "did not answer within 30ms") {
		t.Fatalf("usbDeviceID = %d, %v, %v; want no answer", id, ok, err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("usbDeviceID took %v past its %v bound", took, usbListTimeout)
	}
}
