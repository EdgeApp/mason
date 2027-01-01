package cli

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"

	"github.com/devicelab-dev/maestro-runner/pkg/device"
	wdadriver "github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/execbound"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
)

func (m *discoveryMemo[T]) reset() {
	m.mu.Lock()
	defer m.mu.Unlock()
	var none T
	m.at, m.answer, m.failing, m.from, m.forgets = time.Time{}, none, false, 0, nil
}

func resetDiscoveryMemo() {
	adbMemo.reset()
	simctlMemo.reset()
	usbmuxdMemo.reset()
	avdNames.mu.Lock()
	defer avdNames.mu.Unlock()
	avdNames.bySerial = nil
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

	good["simctl"][1].State = "Unknown" // TestDiscoveryMemo_ShutDownSimulatorsAreUnknown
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

// simctl's remembered answer does not tell that a simulator is shut down
// either, and a running one stays as it was.
func TestDiscoveryMemo_ShutDownSimulatorsAreUnknown(t *testing.T) {
	f := withFakeTools(t)
	states := func() string {
		m := entriesByID(simulatorEntries(true))
		return m["SIM-1"].State + "," + m["SIM-2"].State
	}
	if got := states(); got != "Booted,Shutdown" {
		t.Errorf("simctl answers: %s", got)
	}
	f.err = errors.New("signal: killed")
	if got := states(); got != "Booted,Unknown" {
		t.Errorf("simctl fails: %s", got)
	}
	if got := simulatorEntries(false); len(got) != 1 || !got[0].Ready {
		t.Errorf("the running ones: %+v", got)
	}
}

// A running emulator keeps its AVD's name while adb fails, is listed once,
// and costs no second question to adb.
func TestDiscoveryMemo_EmulatorKeepsItsName(t *testing.T) {
	f := withFakeTools(t)
	f.android = []device.DeviceWithProps{{ConnectedDevice: device.ConnectedDevice{Serial: "emulator-5554", State: "device", Type: "emulator"}}}
	asked := 0
	silent := false
	runningAVDsBySerial = func() (map[string]string, bool) {
		asked++
		if silent {
			return map[string]string{}, false
		}
		return map[string]string{"emulator-5554": "bench"}, true
	}
	good := collectDevices("android", true)
	if len(good) != 1 || good[0].Name != "bench" {
		t.Fatalf("adb answers: %+v", good)
	}
	f.err = errors.New("signal: killed")
	if got := collectDevices("android", true); !reflect.DeepEqual(got, good) || asked != 1 {
		t.Errorf("adb fails: %+v after %d questions, want %+v after 1", got, asked, good)
	}
	// adb lists it, then does not say its name.
	f.err, silent = nil, true
	if got := collectDevices("android", true); !reflect.DeepEqual(got, good) {
		t.Errorf("adb names nothing: %+v, want %+v", got, good)
	}
	// Restarted, here or by someone else, it may run another AVD.
	running := f.android
	for how, restart := range map[string]func(){
		"here":      func() { forgetDiscovered("emulator-5554") },
		"elsewhere": func() { f.android = nil; collectDevices("android", false); f.android = running },
	} {
		silent = false
		collectDevices("android", false)
		silent = true
		restart()
		if got := collectDevices("android", false); len(got) != 1 || got[0].Name == "bench" {
			t.Errorf("after a restart %s: %+v", how, got)
		}
	}
}

// A listing under way as a simulator is stopped began before: what it says
// of that one is not remembered.
func TestDiscoveryMemo_ForgetsDuringAListing(t *testing.T) {
	f := withFakeTools(t)
	list := listIOSSimulators
	listIOSSimulators = func() ([]simulator.SimulatorDevice, error) {
		sims, err := list()
		if err == nil {
			forgetDiscovered("SIM-1")
		}
		return sims, err
	}
	if got := simulatorEntries(true); len(got) != 2 {
		t.Errorf("the listing itself: %+v", got)
	}
	f.err = errors.New("signal: killed")
	if m := entriesByID(simulatorEntries(true)); len(m) != 1 || m["SIM-2"].ID == "" {
		t.Errorf("once simctl fails: %+v", m)
	}
}

// Reads of usbmuxd that never end, however many began at once, hide the
// iPhones for a while and not for good; and the more of them in a row, the
// longer until another is left behind.
func TestDiscoveryMemo_ReadsThatNeverEnd(t *testing.T) {
	f := withFakeTools(t)
	good := physicalIOSEntries()
	prev := execbound.ListingTimeout
	t.Cleanup(func() { execbound.ListingTimeout = prev })
	answers := goiosListDevices
	release := make(chan struct{})
	var hangs atomic.Bool
	var reads atomic.Int32
	goiosListDevices = func() (goios.DeviceList, error) {
		if !hangs.Load() {
			return answers()
		}
		reads.Add(1)
		<-release
		return goios.DeviceList{}, errors.New("closed")
	}
	atOnce := func(n int) {
		execbound.ListingTimeout = 100 * time.Millisecond
		hangs.Store(true)
		var wg sync.WaitGroup
		for range n {
			wg.Add(1)
			go func() { defer wg.Done(); physicalIOSEntries() }()
		}
		wg.Wait()
		hangs.Store(false)
		execbound.ListingTimeout = prev
	}
	atOnce(4)
	f.clock = f.clock.Add(discoveryKeepFor + time.Second)
	for range 2 {
		if got := physicalIOSEntries(); !reflect.DeepEqual(got, good) {
			t.Errorf("beside the reads that hang: %+v", got)
		}
	}
	reads.Store(0)
	for _, wait := range []time.Duration{iosReadRetry, 2 * iosReadRetry, 4 * iosReadRetry} {
		before := reads.Load()
		atOnce(1)
		f.clock = f.clock.Add(wait - time.Second)
		atOnce(1)
		f.clock = f.clock.Add(time.Second)
		if n := reads.Load() - before; n != 1 {
			t.Errorf("%d reads within %v, want 1", n, wait)
		}
	}
	close(release)
	noLateIOSReads(t)
}

// A simulator or emulator booted or stopped here is not listed as it was
// before, by a tool that fails since.
func TestDiscoveryMemo_ForgetsAChangedDevice(t *testing.T) {
	f := withFakeTools(t)
	f.lists()
	f.err = errors.New("signal: killed")
	serial := f.android[0].Serial
	for _, id := range []string{"SIM-1", serial} {
		forgetDiscovered(id)
	}
	if m := entriesByID(simulatorEntries(true)); len(m) != 1 || m["SIM-2"].ID == "" {
		t.Errorf("simulators: %+v", m)
	}
	if got, _ := androidEntries(); len(got) != 0 {
		t.Errorf("android: %+v", got)
	}
	f.err = nil
	if got := f.lists(); len(got["simctl"]) != 2 || len(got["adb"]) != 1 {
		t.Errorf("once they answer: %+v", got)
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

// A usbmuxd that hangs is a failing one: its last listing stands in, and no
// second read starts beside the one that hangs.
func TestDiscoveryMemo_HungUsbmuxd(t *testing.T) {
	f := withFakeTools(t)
	good := physicalIOSEntries()
	prev := execbound.ListingTimeout
	execbound.ListingTimeout = 50 * time.Millisecond
	t.Cleanup(func() { execbound.ListingTimeout = prev })
	answers := goiosListDevices
	release := make(chan struct{})
	reads := 0
	goiosListDevices = func() (goios.DeviceList, error) {
		reads++
		<-release
		return goios.DeviceList{}, errors.New("closed")
	}
	for range 3 {
		if got := physicalIOSEntries(); !reflect.DeepEqual(got, good) {
			t.Errorf("while usbmuxd hangs: %+v", got)
		}
	}
	if n := f.logged(t, "discovery: usbmuxd failed (timed out)"); n != 1 {
		t.Errorf("%d failure lines, want 1", n)
	}
	close(release)
	noLateIOSReads(t)
	if reads != 1 {
		t.Errorf("%d reads of a hung usbmuxd, want 1", reads)
	}
	execbound.ListingTimeout = prev
	goiosListDevices, f.phones = answers, f.phones[:1]
	if got := physicalIOSEntries(); len(got) != 1 {
		t.Errorf("once it answers again: %+v", got)
	}
}

// noLateIOSReads waits until every read that outlived its bound has ended.
func noLateIOSReads(t *testing.T) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		lateIOSReads.mu.Lock()
		n := lateIOSReads.n
		lateIOSReads.mu.Unlock()
		if n == 0 {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("%d late reads still run", n)
		}
	}
}

// Many iPhones on a loaded host take longer than the bound to read, every
// time. What such a read found is listed once it ends, and while the next
// one runs as long.
func TestDiscoveryMemo_SlowIOSReadIsRemembered(t *testing.T) {
	f := withFakeTools(t)
	want := physicalIOSEntries()
	resetDiscoveryMemo()
	prev := execbound.ListingTimeout
	execbound.ListingTimeout = 20 * time.Millisecond
	t.Cleanup(func() { execbound.ListingTimeout = prev })
	answers := goiosListDevices
	release := make(chan struct{})
	goiosListDevices = func() (goios.DeviceList, error) {
		<-release
		return answers()
	}
	if got := physicalIOSEntries(); len(got) != 0 {
		t.Errorf("before the first read ends: %+v", got)
	}
	release <- struct{}{}
	noLateIOSReads(t)
	for range 2 {
		if got := physicalIOSEntries(); !reflect.DeepEqual(got, want) {
			t.Errorf("while the next read runs: %+v", got)
		}
	}
	// A late read that failed is no answer.
	f.err = errors.New("closed")
	release <- struct{}{}
	noLateIOSReads(t)
	f.err = nil
	if got := physicalIOSEntries(); !reflect.DeepEqual(got, want) {
		t.Errorf("after a late failure: %+v", got)
	}
	close(release)
	noLateIOSReads(t)
}

// A panic while the iPhones are read is that listing's failure, not the
// daemon's end.
func TestDiscoveryMemo_IOSReadPanics(t *testing.T) {
	withFakeTools(t)
	good := physicalIOSEntries()
	goiosListDevices = func() (goios.DeviceList, error) { panic("bad answer") }
	if got := physicalIOSEntries(); !reflect.DeepEqual(got, good) {
		t.Errorf("got %+v", got)
	}
}
