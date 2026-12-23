package cli

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"

	"github.com/devicelab-dev/maestro-runner/pkg/device"
	wdadriver "github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
)

func (m *discoveryMemo[T]) reset() {
	m.mu.Lock()
	defer m.mu.Unlock()
	var none T
	m.at, m.answer, m.failing = time.Time{}, none, false
}

func resetDiscoveryMemo() {
	adbMemo.reset()
	simctlMemo.reset()
	usbmuxdMemo.reset()
}

// forgetDiscovery starts and ends a test with no remembered discovery.
func forgetDiscovery(t *testing.T) {
	t.Helper()
	resetDiscoveryMemo()
	t.Cleanup(resetDiscoveryMemo)
}

// fakeTools answers for adb, simctl and usbmuxd, on a clock of its own.
type fakeTools struct {
	err     error
	android []device.DeviceWithProps
	sims    []simulator.SimulatorDevice
	phones  []string
	clock   time.Time
	// asked counts the questions about single phones.
	asked int
	log   string
}

func withFakeTools(t *testing.T) *fakeTools {
	t.Helper()
	f := &fakeTools{
		clock:   time.Date(2026, 12, 23, 9, 0, 0, 0, time.UTC),
		android: androidFixture()[:1],
		sims: []simulator.SimulatorDevice{
			{UDID: "SIM-1", Name: "iPhone 17", State: "Booted", OSVersion: "26.5"},
			{UDID: "SIM-2", Name: "iPhone 16", State: "Shutdown", OSVersion: "26.5"},
		},
		phones: []string{"PHONE-1", "PHONE-2", "LOCKED"},
		log:    filepath.Join(t.TempDir(), "daemon.log"),
	}
	withAndroidDevices(t, nil, nil) // restores listAndroidDevices, resets the memo
	withAVDs(t, nil, []string{"bench"})
	withLockdown(t, nil, nil, nil)
	withDevicectlInfo(t, func(string) (wdadriver.DevicectlDevice, error) {
		f.asked++
		return wdadriver.DevicectlDevice{}, errors.New("timed out")
	})
	prevNow, prevSims := discoveryNow, listIOSSimulators
	t.Cleanup(func() { discoveryNow, listIOSSimulators = prevNow, prevSims })
	discoveryNow = func() time.Time { return f.clock }
	listAndroidDevices = func() ([]device.DeviceWithProps, error) {
		if f.err != nil {
			return nil, f.err
		}
		return f.android, nil
	}
	listIOSSimulators = func() ([]simulator.SimulatorDevice, error) {
		if f.err != nil {
			return nil, f.err
		}
		return f.sims, nil
	}
	goiosListDevices = func() (goios.DeviceList, error) {
		var dl goios.DeviceList
		for _, udid := range f.phones {
			dl.DeviceList = append(dl.DeviceList, goios.DeviceEntry{Properties: goios.DeviceProperties{SerialNumber: udid}})
		}
		return dl, f.err
	}
	goiosGetDevice = func(udid string) (goios.DeviceEntry, error) {
		f.asked++
		if udid == "LOCKED" {
			return goios.DeviceEntry{}, errors.New("not listed")
		}
		return goios.DeviceEntry{Properties: goios.DeviceProperties{SerialNumber: udid}}, nil
	}
	goiosGetValues = func(goios.DeviceEntry) (goios.GetAllValuesResponse, error) {
		return goios.GetAllValuesResponse{Value: goios.AllValuesType{DeviceName: "Lab iPhone", ProductType: "iPhone17,3", ProductVersion: "26.5"}}, nil
	}
	if err := logger.Init(f.log); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	return f
}

// lists is what each tool's entries are now.
func (f *fakeTools) lists() map[string][]DeviceEntry {
	android, _ := androidEntries()
	return map[string][]DeviceEntry{"adb": android, "simctl": simulatorEntries(true), "usbmuxd": physicalIOSEntries()}
}

func (f *fakeTools) logged(t *testing.T, part string) int {
	t.Helper()
	b, err := os.ReadFile(f.log)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(b), part)
}

func TestDiscoveryMemo_KeepsLastGood(t *testing.T) {
	f := withFakeTools(t)
	good := f.lists()
	if len(good["adb"]) != 1 || len(good["simctl"]) != 2 || len(good["usbmuxd"]) != 3 {
		t.Fatalf("listed %+v", good)
	}
	if p := good["usbmuxd"][0]; p.Name != "Lab iPhone" || p.Model != "iPhone17,3" || p.OSVersion != "26.5" || !p.Ready || good["usbmuxd"][2].Ready {
		t.Fatalf("phones %+v", good["usbmuxd"])
	}

	f.err, f.asked = errors.New("signal: killed"), 0
	for _, after := range []time.Duration{time.Second, discoveryKeepFor - time.Second} {
		f.clock = f.clock.Add(after)
		if got := f.lists(); !reflect.DeepEqual(got, good) {
			t.Errorf("while the tools fail:\n%+v\nwant\n%+v", got, good)
		}
	}
	if f.asked != 0 {
		t.Errorf("%d questions about single phones while usbmuxd fails, want none", f.asked)
	}
	for _, tool := range []string{"adb", "simctl", "usbmuxd"} {
		if n := f.logged(t, "discovery: "+tool+" failed ("); n != 1 {
			t.Errorf("%s: %d failure lines, want 1", tool, n)
		}
	}
	if f.logged(t, "listing its result from 2026-12-23T09:00:00Z") != 3 {
		t.Error("the failure lines do not say when the result was read")
	}

	f.err = nil
	f.lists()
	f.lists()
	for _, tool := range []string{"adb", "simctl", "usbmuxd"} {
		if n := f.logged(t, "discovery: "+tool+" answers again"); n != 1 {
			t.Errorf("%s: %d recovery lines, want 1", tool, n)
		}
	}
	if b, err := os.ReadFile(f.log); err == nil {
		t.Logf("the log:\n%s", b)
	}
}

func TestDiscoveryMemo_Expires(t *testing.T) {
	f := withFakeTools(t)
	nothing := func(when string) {
		t.Helper()
		for tool, entries := range f.lists() {
			if len(entries) != 0 {
				t.Errorf("%s, %s: %+v", when, tool, entries)
			}
		}
	}
	f.err = errors.New("no such tool")
	nothing("with no memory")
	if n := f.logged(t, "discovery:"); n != 0 {
		t.Errorf("%d lines about tools that never answered", n)
	}
	f.err = nil
	f.lists()
	f.err = errors.New("signal: killed")
	f.clock = f.clock.Add(discoveryKeepFor + time.Second)
	nothing("after 10 minutes")
}

func TestDiscoveryMemo_EmptyIsTruth(t *testing.T) {
	f := withFakeTools(t)
	f.lists()
	f.android, f.sims, f.phones = nil, nil, nil
	for _, err := range []error{nil, errors.New("signal: killed")} {
		f.err = err
		for tool, entries := range f.lists() {
			if len(entries) != 0 {
				t.Errorf("tool error %v, %s: %+v", err, tool, entries)
			}
		}
	}
}

// adb's remembered answer lists its devices, and does not tell that an AVD
// is shut down: a boot duty ends on that state.
func TestDiscoveryMemo_AVDsAreUnknown(t *testing.T) {
	f := withFakeTools(t)
	avd := func() string {
		m := entriesByID(collectDevices("android", true))
		if m["FAKEPIXEL0001"].ID == "" {
			t.Errorf("the phone is not listed: %+v", m)
		}
		return m["avd:bench"].State
	}
	if got := avd(); got != "Shutdown" {
		t.Errorf("adb answers: %q", got)
	}
	f.err = errors.New("signal: killed")
	if got := avd(); got != "Unknown" {
		t.Errorf("adb fails: %q", got)
	}
}

// A listing goes on through failing tools, one platform beside the other.
func TestDiscoveryMemo_CollectDevices(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("iOS is listed on macOS only")
	}
	stubTVs(t, nil, nil)
	f := withFakeTools(t)
	good := collectDevices("", false)
	f.err = errors.New("signal: killed")
	if got := collectDevices("", false); len(got) != 5 || !reflect.DeepEqual(got, good) {
		t.Errorf("got %+v, want %+v", got, good)
	}
}
