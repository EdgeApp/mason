package hubd

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

// usbFake is usbmux and mason-usb-reenumerate as a recovery sees them.
type usbFake struct {
	s      *Server
	mu     sync.Mutex
	phones map[string]*usbPhone
	// lists counts usbreenum.ListUSB calls; lockFree is, for each, whether
	// s.leaseMu came free inside it; polls are each listing's view
	// of each phone after a re-enumeration.
	lists    int
	lockFree []bool
	polls    []usbPoll
	// helps lists the re-enumerated UDIDs; err and seized are the answer.
	helps  []string
	err    error
	seized bool
	// unsupported is the host's answer to whether it can re-enumerate.
	unsupported error
	// onHelp runs inside the re-enumeration, onList at the start of each
	// listing.
	onHelp func(udid string)
	onList func()
	// locks counts the due checks that took s.leaseMu.
	locks atomic.Int32
}

// usbPhone is one iPhone as usbmux lists it.
type usbPhone struct {
	id   int    // its DeviceID
	conn string // "USB", "Network" (network only) or "" (not listed)
	// script is what the listings after a re-enumeration show, one value
	// per listing (0: not listed, -1: the listing fails), the last
	// staying; nil is the usual
	// re-enumeration: the old entry once, none, then a new DeviceID.
	script []int
	after  []int
}

type usbPoll struct {
	udid string
	at   time.Time
	id   int // 0: not listed
}

func (f *usbFake) list() (goios.DeviceList, error) {
	f.mu.Lock()
	hook := f.onList
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	// Another goroutine may hold the lock for a moment. Once it is free
	// while the recovery waits in here, the recovery does not hold it.
	free := f.s.leaseMu.TryLock()
	for end := time.Now().Add(2 * time.Second); !free && time.Now().Before(end); free = f.s.leaseMu.TryLock() {
		time.Sleep(time.Millisecond)
	}
	if free {
		f.s.leaseMu.Unlock()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lists++
	f.lockFree = append(f.lockFree, free)
	var out goios.DeviceList
	failed := false
	for udid, ph := range f.phones {
		id, conn := ph.id, ph.conn
		if len(ph.after) > 0 {
			id = ph.after[0]
			if len(ph.after) > 1 {
				ph.after = ph.after[1:]
			} else if id != 0 {
				ph.id, ph.after = id, nil
			}
			f.polls = append(f.polls, usbPoll{udid, time.Now(), id})
			if id < 0 {
				failed = true
			}
			if id <= 0 {
				conn = ""
			}
		}
		if conn == "" {
			continue
		}
		// usbmux lists a Wi-Fi-paired iPhone on the network too.
		out.DeviceList = append(out.DeviceList, goios.DeviceEntry{DeviceID: 900 + id, Properties: goios.DeviceProperties{SerialNumber: udid, ConnectionType: "Network"}})
		if conn == "USB" {
			out.DeviceList = append(out.DeviceList, goios.DeviceEntry{DeviceID: id, Properties: goios.DeviceProperties{SerialNumber: udid, ConnectionType: "USB"}})
		}
	}
	if failed {
		return goios.DeviceList{}, errors.New("usbmuxd: connection reset")
	}
	return out, nil
}

func (f *usbFake) reenumerate(_ context.Context, udid string) (usbreenum.Result, error) {
	f.mu.Lock()
	f.helps = append(f.helps, udid)
	hook, err, seized := f.onHelp, f.err, f.seized
	if ph := f.phones[udid]; ph != nil && err == nil && ph.conn == "USB" {
		ph.after = append([]int(nil), ph.script...)
		if ph.script == nil {
			ph.after = []int{ph.id, 0, ph.id + 100}
		}
	}
	f.mu.Unlock()
	if hook != nil {
		hook(udid)
	}
	return usbreenum.Result{Seized: seized}, err
}

func (f *usbFake) helped() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.helps)
}

func (f *usbFake) listed() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lists
}

func (f *usbFake) set(udid string, mutate func(*usbPhone)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ph := f.phones[udid]
	if ph == nil {
		ph = &usbPhone{}
		f.phones[udid] = ph
	}
	mutate(ph)
}

// newUSBEnv is a prepEnv with a prepared IPHONE-1 that usbmux lists over
// USB (DeviceID 7), a fake re-enumeration, and the relisting wait's bounds
// shortened.
func newUSBEnv(t *testing.T, mutate ...func(*daemon.Config)) (*prepEnv, *usbFake) {
	t.Helper()
	env := readyIPhone(t, mutate...)
	f := &usbFake{s: env.s.Server, phones: map[string]*usbPhone{"IPHONE-1": {id: 7, conn: "USB"}}}
	prevList, prevPoll, prevMax, prevSettle := usbreenum.ListUSB, usbPollEvery, usbRelistMax, usbSettle
	usbreenum.ListUSB, usbPollEvery, usbRelistMax, usbSettle = f.list, time.Millisecond, 300*time.Millisecond, 40*time.Millisecond
	t.Cleanup(func() {
		env.s.prep.runs.wait(20 * time.Second)
		usbreenum.ListUSB, usbPollEvery, usbRelistMax, usbSettle = prevList, prevPoll, prevMax, prevSettle
	})
	env.s.prep.usbSupport = func() error {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.unsupported
	}
	env.s.prep.reenumerate = f.reenumerate
	env.s.prep.recoveryLock = func() { f.locks.Add(1) }
	return env, f
}

// addIPhone shares and lists another iPhone, on USB with DeviceID usbID,
// and waits for it to be prepared.
func addIPhone(env *prepEnv, f *usbFake, id string, usbID int) {
	env.t.Helper()
	env.rewrite(strings.Replace(prepShared, `{"id": "IPHONE-1"}`, `{"id": "IPHONE-1"}, {"id": "IPHONE-2"}, {"id": "IPHONE-3"}`, 1))
	f.set(id, func(p *usbPhone) { p.id, p.conn = usbID, "USB" })
	env.mu.Lock()
	env.phones = append(env.phones, daemon.DeviceInfo{ID: id, Platform: "ios", Kind: "device", Name: "Lab " + id, State: "connected", Ready: true})
	env.mu.Unlock()
	env.waitPrep(id, isState(daemon.PrepReady))
	env.settled()
}

// failOn arms n injected faults on id and prepares it once: it fails on its
// destination now.
func (e *prepEnv) failOn(id string, n int) {
	e.t.Helper()
	e.arm(id, n)
	if code, de, _ := postPrepare(e.t, e.local, id); code != http.StatusOK {
		e.t.Fatalf("prepare %s: %d %v", id, code, de)
	}
	e.settled()
	if r, _ := e.recOf(id); r.state != daemon.PrepFailed || !r.destination || !r.failedAt.Equal(e.clock.now()) {
		e.t.Fatalf("%s did not fail on its destination: %+v", id, r)
	}
}

// listAll lists the devices (a complete listing) and waits for what it
// started.
func (e *prepEnv) listAll() {
	e.t.Helper()
	if _, err := e.local.Devices(context.Background(), ""); err != nil {
		e.t.Fatal(err)
	}
	e.settled()
}

// recOf is a copy of id's record.
func (e *prepEnv) recOf(id string) (prepState, bool) {
	e.s.prep.mu.Lock()
	defer e.s.prep.mu.Unlock()
	if r := e.s.prep.recs[id]; r != nil {
		return *r, true
	}
	return prepState{}, false
}

// episodeOf is a copy of id's episode.
func (e *prepEnv) episodeOf(id string) (usbEpisode, bool) {
	e.s.prep.mu.Lock()
	defer e.s.prep.mu.Unlock()
	if ep := e.s.prep.episodes[id]; ep != nil {
		return *ep, true
	}
	return usbEpisode{}, false
}

// setPhones replaces what the registry lists beside the fixed devices.
func (e *prepEnv) setPhones(phones ...daemon.DeviceInfo) {
	e.mu.Lock()
	e.phones = phones
	e.mu.Unlock()
}

// ownedByOther has a live daemon "other" list id as attached, or, with
// attached false, list nothing.
func ownedByOther(t *testing.T, id string, attached bool) {
	t.Helper()
	other := &daemon.Info{Name: "other", PID: os.Getpid(), APIVersion: daemon.APIVersion}
	if err := daemon.WriteInfo(other); err != nil {
		t.Fatal(err)
	}
	devs := []daemon.DeviceInfo{}
	if attached {
		devs = append(devs, daemon.DeviceInfo{ID: id, Platform: "ios", Attached: true})
	}
	if err := atomicWriteJSON(daemon.DevicesPath("other"), devs); err != nil {
		t.Fatal(err)
	}
}

func countIn(log, s string) int { return strings.Count(log, s) }

// A destination failure is recovered once it is 10 seconds old, on a
// complete listing, and the phone is prepared again at once.
func TestUSBRecovery_TenSecondsThenReenumerateAndPrepare(t *testing.T) {
	env, f := newUSBEnv(t)
	logged := captureLog(t)
	env.failOn("IPHONE-1", 1)
	if r, _ := env.recOf("IPHONE-1"); !r.retryAt.Equal(env.clock.now().Add(5 * time.Minute)) {
		t.Fatalf("retryAt %v before attempt 1, want the failure plus 5 minutes", r.retryAt)
	}
	sessions := env.sessions.Load()
	env.clock.advance(5 * time.Second)
	env.listAll()
	if f.helped() != 0 || f.listed() != 0 {
		t.Fatalf("a 5-second-old failure was recovered: %d helps, %d usbmux listings", f.helped(), f.listed())
	}
	env.clock.advance(5 * time.Second)
	env.listAll()
	if f.helped() != 1 || f.helps[0] != "IPHONE-1" {
		t.Fatalf("not recovered at 10 seconds: %v", f.helps)
	}
	d := env.device("IPHONE-1")
	if d.Prep.State != daemon.PrepReady || d.Address == nil || !d.Available || env.sessions.Load() != sessions+1 {
		t.Fatalf("after the recovery %+v %+v, %d sessions", d.Prep, d.Address, env.sessions.Load()-sessions)
	}
	if _, ok := env.episodeOf("IPHONE-1"); ok {
		t.Fatal("ready kept the episode")
	}
	log := logged()
	want := []string{
		"prepare IPHONE-1: re-enumerating USB after " + injectedReason + " (attempt 1)",
		"prepare IPHONE-1: USB re-enumerated (plain open)",
		"prepare IPHONE-1: preparing again after USB re-enumeration",
		"prepare IPHONE-1: ready, address " + iphoneIP,
	}
	at := 0
	for _, w := range want {
		i := strings.Index(log[at:], w)
		if i < 0 {
			t.Fatalf("log lacks %q after offset %d:\n%s", w, at, log)
		}
		at += i + len(w)
	}
	env.logPrep("recovered", "IPHONE-1")
}

func TestUSBRecovery_SeizedIsLogged(t *testing.T) {
	env, f := newUSBEnv(t)
	logged := captureLog(t)
	f.seized = true
	env.failOn("IPHONE-1", 1)
	env.clock.advance(10 * time.Second)
	env.listAll()
	if !strings.Contains(logged(), "prepare IPHONE-1: USB re-enumerated (seized)") {
		t.Fatalf("log:\n%s", logged())
	}
}

// ineligible is the error the WebDriverAgent runner gives for xcodebuild's
// "Unable to find a destination matching" with one ineligible destination
// whose reason is reason.
func ineligible(reason string) string {
	return "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\nIneligible destination: " + reason + "\n\nFull log: /tmp/runner.log"
}

// The failure is classified from its whole text: a destination failure
// whose ineligible destination's reason is a state re-enumerating cannot
// fix keeps the 5-minute retry.
func TestUSBRecovery_WhichFailuresQualify(t *testing.T) {
	cases := []struct {
		name, err string
		dest      bool
	}{
		{"destination", "xcodebuild: error: Failed to build workspace WebDriverAgent\nxcodebuild: error: Unable to find a destination matching the provided destination specifier:\n\t{ id:IPHONE-1 }", true},
		{"device", "xcodebuild: error: Something else first\nUnable to find a device matching the provided destination specifier", true},
		{"timed out", "xcodebuild: error: Timed out waiting for all destinations matching the provided destination specifier to become available", true},
		{"signing", "xcodebuild: error: No signing certificate \"iOS Development\" found", false},
		{"trust", "developer profile not trusted", false},
		{"no answer", "WebDriverAgent did not answer in time", false},
		{"team", "error: Signing for \"WebDriverAgentRunner\" requires a development team", false},
		{"ineligible, fixable", ineligible("Lab iPhone is not connected"), true},
		// A phone CoreDevice has lost while usbmux lists it: its hints name
		// unlocking and Developer Mode, and it is busy connecting.
		{"lost, browsing", ineligible("Browsing on the local area network for Lab iPhone. Ensure the device is unlocked and attached with a cable or associated with the same local area network as this Mac. The device must be opted into Developer Mode to connect wirelessly."), true},
		{"lost, connecting", ineligible("Lab iPhone is busy: Connecting to Lab iPhone"), true},
		{"lost, waiting to reconnect", ineligible("Lab iPhone is busy: Waiting to reconnect to Lab iPhone"), true},
		{"lost, waiting to reconnect alone", ineligible("Waiting to reconnect to Lab iPhone"), true},
		{"device busy connecting", ineligible("Device is busy (Connecting to Lab iPhone)"), true},
		{"needs to connect", ineligible("Lab iPhone needs to connect to determine its availability. Try connecting a cable to the device or waking it."), true},
		{"developer disk image", ineligible("Lab iPhone is not available because the Developer Disk Image is not mounted. Development services need to be enabled. Ensure that the device is unlocked."), true},
		{"preparation error", ineligible("There was an error preparing Lab iPhone for development. Try reattaching the device"), true},
		{"lost and locked", ineligible("Browsing on the local area network for Lab iPhone. Ensure the device is unlocked and attached with a cable or associated with the same local area network as this Mac.") + "\nIneligible destination: Lab iPhone is locked.", false},
		{"unpaired", ineligible("Lab iPhone is not available because it is unpaired. Pair with the device in the Xcode Devices Window, and respond to any pairing prompts on the device."), false},
		{"not trusted", ineligible("Lab iPhone is not available because the host is not trusted. Trust this computer on the device."), false},
		{"developer mode", ineligible("To use Lab iPhone for development, enable Developer Mode in Settings → Privacy & Security."), false},
		{"developer mode disabled", ineligible("Developer Mode disabled. To use Lab iPhone for development, enable Developer Mode in Settings → Privacy & Security."), false},
		{"declined to trust", ineligible("The device has declined to trust this Mac"), false},
		{"does not trust", ineligible("Lab iPhone does not trust this Mac. To use Lab iPhone with Xcode, unlock it and choose to trust this Mac when prompted."), false},
		{"pairing in progress", ineligible("Lab iPhone is not available because pairing is in progress. Respond to the trust dialog on the device if present, and wait until pairing has completed."), false},
		{"not yet paired", ineligible("Lab iPhone has not yet been paired with this device."), false},
		{"device busy preparing", ineligible("Device is busy (Preparing Lab iPhone for development)"), false},
		{"must be unlocked", ineligible("Lab iPhone must be unlocked to prepare it for development. Try unlocking and then reattaching the device."), false},
		{"too new", ineligible("Lab iPhone is not available because pairing is not supported on this device. The device might be too new for this Xcode, or it is an unsupported platform."), false},
		{"busy preparing", ineligible("Lab iPhone is busy: Preparing iPhone for development. Xcode will continue when Lab iPhone is finished."), false},
		{"copying the shared cache", ineligible("Lab iPhone is busy: Copying shared cache symbols from Lab iPhone"), false},
		{"locked", ineligible("Lab iPhone is locked. Unlock it to continue."), false},
		{"passcode", ineligible("The device is passcode protected."), false},
		{"unsupported OS", ineligible("Lab iPhone is running iOS 27.0, which is not supported by this version of Xcode."), false},
		{"deployment target", ineligible("Lab iPhone's iOS 15.0 is lower than WebDriverAgentRunner's minimum deployment target."), false},
		// The runner passes on only the phone's own ineligible entries
		// (xcodebuild can list one phone twice, on two architectures or
		// connections): another phone's state never reaches this text.
		{"one unfixable of the phone's two", ineligible("Lab iPhone is not connected") + "\nIneligible destination: Lab iPhone is locked.", false},
		// The error for a lost phone with no entry of its own, beside a
		// locked phone and one on an iOS this Xcode does not support.
		{"another phone's unfixable state", "xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n\nFull log: /tmp/runner.log", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := destinationFailure(c.err); got != c.dest {
				t.Fatalf("destinationFailure = %t", got)
			}
			env, f := newUSBEnv(t)
			env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
				return nil, errors.New(c.err)
			})
			env.prepareOnce()
			r, _ := env.recOf("IPHONE-1")
			if r.state != daemon.PrepFailed || r.destination != c.dest || r.reason != oneLineReason(c.err) {
				t.Fatalf("record %+v", r)
			}
			env.clock.advance(10 * time.Second)
			env.listAll()
			if want := map[bool]int{true: 1, false: 0}[c.dest]; f.helped() != want {
				t.Fatalf("%d re-enumerations, want %d", f.helped(), want)
			}
		})
	}
}

// Only a complete listing of a listed phone recovers it.
func TestUSBRecovery_FilteredListingOrUnlistedPhone(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 1)
	env.clock.advance(10 * time.Second)
	for _, platform := range []string{"ios", "android"} {
		if _, err := env.local.Devices(context.Background(), platform); err != nil {
			t.Fatal(err)
		}
	}
	env.settled()
	if f.helped() != 0 || f.listed() != 0 || f.locks.Load() != 0 {
		t.Fatal("a filtered listing recovered the phone")
	}
	env.setPhones(prepPixel)
	env.listAll()
	if f.helped() != 0 || f.listed() != 0 {
		t.Fatal("an unlisted phone was recovered")
	}
}

// A phone in use, or with a preparation or read running, is not recovered;
// a phone in use is passed over for 30 seconds with no attempt counted.
func TestUSBRecovery_LeftAloneWhileInUse(t *testing.T) {
	setFailed := func(env *prepEnv) {
		env.s.prep.mu.Lock()
		r := env.s.prep.recs["IPHONE-1"]
		r.state, r.step, r.reason, r.destination, r.failedAt = daemon.PrepFailed, daemon.PrepStepWDA, injectedReason, true, env.clock.now()
		env.s.prep.mu.Unlock()
	}
	cases := map[string]func(env *prepEnv) (busy bool){
		"leased": func(env *prepEnv) bool {
			env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
			setFailed(env)
			return true
		},
		"attached": func(env *prepEnv) bool {
			env.failOn("IPHONE-1", 1)
			env.s.Registry().MarkAttached(daemon.DeviceInfo{ID: "IPHONE-1", Platform: "ios", Attached: true})
			return true
		},
		"busy": func(env *prepEnv) bool {
			env.failOn("IPHONE-1", 1)
			env.s.Registry().PutRecord(daemon.DeviceInfo{ID: "IPHONE-1", Platform: "ios", Busy: true})
			return true
		},
		"owned": func(env *prepEnv) bool {
			env.failOn("IPHONE-1", 1)
			ownedByOther(env.t, "IPHONE-1", true)
			return true
		},
		"running": func(env *prepEnv) bool {
			env.failOn("IPHONE-1", 1)
			env.s.prep.mu.Lock()
			env.s.prep.recs["IPHONE-1"].running = true
			env.s.prep.mu.Unlock()
			return false
		},
		"probing": func(env *prepEnv) bool {
			env.failOn("IPHONE-1", 1)
			env.s.prep.mu.Lock()
			env.s.prep.takeHoldLocked(env.s.prep.recs["IPHONE-1"])
			env.s.prep.mu.Unlock()
			return false
		},
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			env, f := newUSBEnv(t)
			logged := captureLog(t)
			busy := setup(env)
			env.clock.advance(10 * time.Second)
			env.listAll()
			if f.helped() != 0 || f.listed() != 0 {
				t.Fatalf("recovered: %d helps, %d usbmux listings", f.helped(), f.listed())
			}
			ep, ok := env.episodeOf("IPHONE-1")
			if busy {
				if !ok || ep.attempts != 0 || !ep.skipUntil.Equal(env.clock.now().Add(30*time.Second)) || f.locks.Load() != 1 {
					t.Fatalf("episode %+v %t, %d locks", ep, ok, f.locks.Load())
				}
				// Looked at again after each 30 seconds, and the wait is
				// logged once per episode.
				for range 3 {
					env.clock.advance(30 * time.Second)
					env.listAll()
				}
				if n := countIn(logged(), "prepare IPHONE-1: USB recovery waits: the phone is in use"); n != 1 || f.locks.Load() != 4 || f.helped() != 0 {
					t.Fatalf("logged %d times, %d locks, %d helps:\n%s", n, f.locks.Load(), f.helped(), logged())
				}
			} else if ok || f.locks.Load() != 0 {
				t.Fatalf("a running or probing phone took the lock: %+v, %d locks", ep, f.locks.Load())
			}
			env.s.prep.mu.Lock()
			r := env.s.prep.recs["IPHONE-1"]
			r.running = false
			env.s.prep.endHoldLocked(r)
			env.s.prep.mu.Unlock()
		})
	}
}

// A kept screen capture keeps a phone from recovery, logged once per
// episode; the next due phone is recovered on the same listing.
func TestUSBRecovery_KeptCaptureSkipped(t *testing.T) {
	env, f := newUSBEnv(t)
	logged := captureLog(t)
	addIPhone(env, f, "IPHONE-2", 8)
	// Two failing phones of five Apple devices do not wedge the machine
	// (prepare_wedge.go): this is the per-phone USB path.
	spareAppleTVs(env, 3)
	var asked atomic.Int32
	env.s.deps.KeptCapture = func(udid string) bool {
		asked.Add(1)
		return udid == "IPHONE-1"
	}
	env.failOn("IPHONE-1", 1)
	env.clock.advance(time.Second)
	env.failOn("IPHONE-2", 1)
	env.clock.advance(10 * time.Second)
	env.listAll()
	if f.helped() != 1 || f.helps[0] != "IPHONE-2" || asked.Load() != 2 {
		t.Fatalf("helps %v, %d asks", f.helps, asked.Load())
	}
	env.clock.advance(time.Minute)
	env.listAll()
	env.listAll()
	if f.helped() != 1 {
		t.Fatalf("a kept capture was re-enumerated: %v", f.helps)
	}
	if n := countIn(logged(), "prepare IPHONE-1: USB recovery skipped: a screen capture is kept running for it"); n != 1 {
		t.Fatalf("the skip was logged %d times", n)
	}
	if ep, _ := env.episodeOf("IPHONE-1"); ep.attempts != 0 {
		t.Fatalf("a skipped phone counted an attempt: %+v", ep)
	}
	if r, _ := env.recOf("IPHONE-1"); !r.retryAt.Equal(r.failedAt.Add(5 * time.Minute)) {
		t.Fatalf("a skipped phone's retry moved: %+v", r)
	}
}

// A nil KeptCapture hook reads as no kept capture.
func TestUSBRecovery_NilKeptCaptureHook(t *testing.T) {
	env, _ := newUSBEnv(t)
	if env.s.deps.KeptCapture != nil || env.s.prep.keptCapture("IPHONE-1") {
		t.Fatal("a nil hook read as a kept capture")
	}
}

// A phone usbmux does not list over USB is not re-enumerated: no attempt,
// logged once, and passed over for 5 minutes while another due phone is
// recovered after the worker's 30-second gap.
func TestUSBRecovery_NotOnUSB(t *testing.T) {
	for _, conn := range []string{"", "Network"} {
		t.Run("conn="+conn, func(t *testing.T) {
			env, f := newUSBEnv(t)
			logged := captureLog(t)
			addIPhone(env, f, "IPHONE-2", 8)
			// Two failing phones of five Apple devices do not wedge the machine
			// (prepare_wedge.go): this is the per-phone USB path.
			spareAppleTVs(env, 3)
			f.set("IPHONE-1", func(p *usbPhone) { p.conn = conn })
			env.failOn("IPHONE-1", 2)
			env.clock.advance(time.Second)
			env.failOn("IPHONE-2", 1)
			env.clock.advance(10 * time.Second)
			env.listAll()
			ep, _ := env.episodeOf("IPHONE-1")
			if f.helped() != 0 || f.listed() != 1 || ep.attempts != 0 || !ep.skipUntil.Equal(env.clock.now().Add(5*time.Minute)) {
				t.Fatalf("helps %v, %d listings, episode %+v", f.helps, f.listed(), ep)
			}
			if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepFailed || r.running {
				t.Fatalf("record %+v", r)
			}
			env.clock.advance(29 * time.Second)
			env.listAll()
			if f.helped() != 0 || f.listed() != 1 {
				t.Fatal("inside the worker's gap")
			}
			env.clock.advance(time.Second)
			env.listAll()
			if f.helped() != 1 || f.helps[0] != "IPHONE-2" {
				t.Fatalf("the second phone was not recovered after the gap: %v", f.helps)
			}
			// Past its 5 minutes it is looked at again, and the skip is not
			// logged again.
			env.clock.advance(5 * time.Minute)
			env.listAll()
			if f.helped() != 1 {
				t.Fatalf("re-enumerated off USB: %v", f.helps)
			}
			if n := countIn(logged(), "prepare IPHONE-1: USB recovery skipped: usbmux does not list it over USB"); n != 1 {
				t.Fatalf("logged %d times:\n%s", n, logged())
			}
		})
	}
}

// failStopped fails IPHONE-1 on its destination and stops its episode
// (no helper on this host): no attempt is counted, nothing is
// re-enumerated or prepared, and the failed record keeps its retry.
func failStopped(t *testing.T, env *prepEnv, f *usbFake) {
	t.Helper()
	f.mu.Lock()
	f.unsupported = fmt.Errorf("%w: no helper", usbreenum.ErrUnsupported)
	f.mu.Unlock()
	env.failOn("IPHONE-1", 1)
	failed, _ := env.recOf("IPHONE-1")
	sessions := env.sessions.Load()
	env.clock.advance(10 * time.Second)
	env.listAll()
	waitFor(t, func() bool { return !env.s.prep.usbHeld("IPHONE-1") })
	ep, ok := env.episodeOf("IPHONE-1")
	r, _ := env.recOf("IPHONE-1")
	if !ok || !ep.stopped || ep.attempts != 0 || r.state != daemon.PrepFailed || !r.retryAt.Equal(failed.retryAt) {
		t.Fatalf("episode %+v %t, record %+v", ep, ok, r)
	}
	if f.helped() != 0 || f.listed() != 0 || env.sessions.Load() != sessions {
		t.Fatalf("on a host that cannot: %d helps, %d usbmux listings, %d preparations", f.helped(), f.listed(), env.sessions.Load()-sessions)
	}
}

// A phone the listings keep listing (on the network only, say) keeps its
// stopped episode until a tick's retry makes it ready, or until it has
// been gone from the listings for more than 30 seconds.
func TestUSBRecovery_EpisodeEnds(t *testing.T) {
	t.Run("ready", func(t *testing.T) {
		env, f := newUSBEnv(t)
		failStopped(t, env, f)
		f.set("IPHONE-1", func(p *usbPhone) { p.conn = "Network" })
		for range 6 {
			env.clock.advance(10 * time.Second)
			env.listAll()
		}
		if _, ok := env.episodeOf("IPHONE-1"); !ok {
			t.Fatal("a listed phone lost its episode")
		}
		r, _ := env.recOf("IPHONE-1")
		env.clock.advance(r.retryAt.Sub(env.clock.now()))
		env.s.prep.tick()
		env.settled()
		if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepReady {
			t.Fatalf("the tick's retry: %+v", r)
		}
		if _, ok := env.episodeOf("IPHONE-1"); ok {
			t.Fatal("ready kept the episode")
		}
	})
	t.Run("gone", func(t *testing.T) {
		env, f := newUSBEnv(t)
		failStopped(t, env, f)
		env.setPhones(prepPixel)
		env.listAll()
		env.clock.advance(30 * time.Second)
		env.listAll()
		if _, ok := env.episodeOf("IPHONE-1"); !ok {
			t.Fatal("ended at 30 seconds")
		}
		env.clock.advance(time.Second)
		env.listAll()
		if _, ok := env.episodeOf("IPHONE-1"); ok {
			t.Fatal("kept after 31 seconds gone")
		}
		// Back, it starts fresh.
		env.s.prep.setFaults("IPHONE-1", 2)
		env.setPhones(prepIPhone, prepPixel)
		f.mu.Lock()
		f.unsupported = nil
		f.mu.Unlock()
		env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
		env.settled()
		env.clock.advance(10 * time.Second)
		env.listAll()
		if f.helped() != 1 {
			t.Fatalf("a fresh episode did not recover: %v", f.helps)
		}
	})
}

// A complete listing that finds no phone due calls no usbmux and takes no
// lease lock: the only failing phone waiting out its backoff (30 minutes
// from the third attempt on) or inside the worker's gap.
func TestUSBRecovery_DueCheckIsBounded(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 4)
	env.clock.advance(10 * time.Second)
	env.listAll()
	if f.helped() != 1 {
		t.Fatal("attempt 1 did not run")
	}
	for i, free := range f.lockFree {
		if !free {
			t.Fatalf("usbmux listing %d ran with s.leaseMu held", i)
		}
	}
	quiet := func(what string, steps int, step time.Duration) {
		t.Helper()
		lists, locks := f.listed(), f.locks.Load()
		for range steps {
			env.clock.advance(step)
			env.listAll()
		}
		if f.listed() != lists || f.locks.Load() != locks {
			t.Fatalf("%s: %d usbmux listings, %d lock takes", what, f.listed()-lists, f.locks.Load()-locks)
		}
		t.Logf("%s: %d complete listings, no usbmux listing, no lease lock", what, steps)
	}
	quiet("inside the worker's gap", 5, 5*time.Second)
	quiet("waiting out attempt 2's backoff", 8, 30*time.Second)
	env.clock.advance(35 * time.Second)
	env.listAll()
	env.clock.advance(15 * time.Minute)
	env.listAll()
	if f.helped() != 3 {
		t.Fatalf("%d attempts", f.helped())
	}
	quiet("waiting out attempt 3's 30 minutes", 5, 5*time.Minute)
	env.clock.advance(5 * time.Minute)
	env.listAll()
	if f.helped() != 4 {
		t.Fatalf("attempt 4 at 30 minutes: %d attempts", f.helped())
	}
}

// A due phone another daemon has attached costs at most one lease-lock
// take per 30 seconds, and is recovered once it is let go.
func TestUSBRecovery_DueButNotIdleIsBounded(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 2)
	ownedByOther(t, "IPHONE-1", true)
	for range 12 {
		env.clock.advance(5 * time.Second)
		env.listAll()
	}
	if f.locks.Load() > 2 || f.locks.Load() == 0 || f.listed() != 0 || f.helped() != 0 {
		t.Fatalf("over 60 seconds: %d lock takes, %d usbmux listings, %d helps", f.locks.Load(), f.listed(), f.helped())
	}
	if ep, _ := env.episodeOf("IPHONE-1"); ep.attempts != 0 {
		t.Fatalf("attempt counted: %+v", ep)
	}
	t.Logf("60 seconds attached by another daemon: %d lease-lock takes", f.locks.Load())
	ownedByOther(t, "IPHONE-1", false)
	ep, _ := env.episodeOf("IPHONE-1")
	env.clock.advance(ep.skipUntil.Sub(env.clock.now()))
	env.listAll()
	if f.helped() != 1 {
		t.Fatal("not recovered once let go")
	}
}

// Android phones, simulators, TVs and ready iPhones are never recovered.
func TestUSBRecovery_OnlyFailedIPhones(t *testing.T) {
	env, f := newUSBEnv(t)
	env.mu.Lock()
	env.tv, env.tvKnown = true, true
	env.mu.Unlock()
	env.s.prep.mu.Lock()
	r := env.s.prep.recs["PIXEL-1"]
	r.state, r.destination, r.failedAt = daemon.PrepFailed, true, env.clock.now()
	env.s.prep.mu.Unlock()
	env.clock.advance(time.Hour)
	env.listAll()
	if f.helped() != 0 || f.locks.Load() != 0 || f.listed() != 0 {
		t.Fatalf("recovered: %v", f.helps)
	}
}

// blockHelp makes the re-enumeration wait for release; entered closes once
// it is in it.
func blockHelp(f *usbFake) (entered <-chan struct{}, release func()) {
	in, gate := make(chan struct{}), make(chan struct{})
	var once sync.Once
	f.mu.Lock()
	f.onHelp = func(string) {
		once.Do(func() { close(in) })
		<-gate
	}
	f.mu.Unlock()
	var rel sync.Once
	return in, func() { rel.Do(func() { close(gate) }) }
}

// While a recovery holds the phone, nothing else prepares it, and it cannot
// be leased; a reappearance during the hold is recorded and prepared once
// the hold ends.
func TestUSBRecovery_HoldKeepsEverythingElseOff(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 1)
	entered, release := blockHelp(f)
	defer release()
	env.clock.advance(10 * time.Second)
	if _, err := env.local.Devices(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	<-entered
	sessions := env.sessions.Load()
	de := env.wantRefused("IPHONE-1", "device IPHONE-1 is re-enumerating on USB (no lease holds it)")
	wantHeld(t, de, daemon.HeldByUSBRecovery, env.at(0))
	if code, de, _ := postPrepare(t, env.local, "IPHONE-1"); code != http.StatusConflict || de.Message != "device IPHONE-1 is re-enumerating on USB (no lease holds it)" {
		t.Fatalf("Retry during the hold: %d %v", code, de)
	}
	if ok, _ := env.s.prep.prepareAgain(prepIPhone); ok {
		t.Fatal("prepareAgain during the hold")
	}
	env.clock.advance(6 * time.Minute)
	env.s.prep.tick()
	// It leaves the listings and comes back: recorded, not prepared.
	env.setPhones(prepPixel)
	env.device("PIXEL-1")
	if _, ok := env.recOf("IPHONE-1"); ok {
		t.Fatal("the gone phone kept its record")
	}
	// Off usbmux during the hold, it is in use, not gone: a lease by id
	// and a Retry still get the hold's 409, not DEVICE_NOT_FOUND.
	env.wantRefused("IPHONE-1", "device IPHONE-1 is re-enumerating on USB (no lease holds it)")
	if code, de, _ := postPrepare(t, env.local, "IPHONE-1"); code != http.StatusConflict || de.Message != "device IPHONE-1 is re-enumerating on USB (no lease holds it)" {
		t.Fatalf("Retry while off the listing during the hold: %d %v", code, de)
	}
	// A reservation by id is taken as while the phone is listed, and one
	// that starts now gets the hold's 409.
	later := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-1", StartAt: env.at(time.Hour), TTLSec: 600})
	if later.State != daemon.LeaseScheduled {
		t.Fatalf("reservation while off the listing during the hold: %+v", later)
	}
	_, err := env.reserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-1", StartAt: env.at(0), TTLSec: 60})
	if de := wantErrCode(t, err, daemon.CodeDeviceInUse); de.Message != "device IPHONE-1 is re-enumerating on USB (no lease holds it)" {
		t.Fatalf("reservation starting now while off the listing during the hold: %v", de)
	}
	env.setPhones(prepIPhone, prepPixel)
	env.device("IPHONE-1")
	if r, ok := env.recOf("IPHONE-1"); !ok || r.state != "" || r.running {
		t.Fatalf("the reappearance during the hold: %+v %t", r, ok)
	}
	if env.sessions.Load() != sessions {
		t.Fatal("prepared during the hold")
	}
	env.wantRefused("IPHONE-1", "device IPHONE-1 is re-enumerating on USB (no lease holds it)")
	release()
	env.settled()
	if env.sessions.Load() != sessions+1 {
		t.Fatalf("%d preparations after the hold, want 1", env.sessions.Load()-sessions)
	}
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
		t.Fatalf("after the hold %+v", d.Prep)
	}
}

// A listing that drops the record during the hold does not stop the
// restart: the phone is prepared at once when the registry lists it.
func TestUSBRecovery_RestartAfterTheRecordWasDropped(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 1)
	entered, release := blockHelp(f)
	defer release()
	env.clock.advance(10 * time.Second)
	go func() { _, _ = env.local.Devices(context.Background(), "") }()
	<-entered
	env.setPhones(prepPixel)
	env.device("PIXEL-1")
	if _, ok := env.recOf("IPHONE-1"); ok {
		t.Fatal("kept its record")
	}
	env.setPhones(prepIPhone, prepPixel)
	release()
	env.settled()
	if r, ok := env.recOf("IPHONE-1"); !ok || r.state != daemon.PrepReady {
		t.Fatalf("not prepared at once: %+v %t", r, ok)
	}
}

// The relisting wait waits for the drop: the old entry does not end it; a
// new DeviceID, or the phone listed after a listing that answered without
// it, does, and preparation starts usbSettle later. A listing that fails
// is no drop: the old entry after it does not end the wait.
func TestUSBRecovery_RelistingWaitsForTheDrop(t *testing.T) {
	cases := map[string][]int{
		"new DeviceID":              {7, 7, 7, 0, 0, 107},
		"same DeviceID again":       {7, 7, 0, 7},
		"new DeviceID at once":      {7, 7, 107},
		"listing error, old again":  {7, -1, 7, 0, 7},
		"listing error, then a new": {7, -1, 7, 107},
	}
	for name, script := range cases {
		t.Run(name, func(t *testing.T) {
			env, f := newUSBEnv(t)
			f.set("IPHONE-1", func(p *usbPhone) { p.script = script })
			env.failOn("IPHONE-1", 1)
			var started atomic.Value
			env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
				started.Store(time.Now())
				attached()
				return statusWithIP(iphoneIP), nil
			})
			env.clock.advance(10 * time.Second)
			env.listAll()
			f.mu.Lock()
			polls := append([]usbPoll(nil), f.polls...)
			f.mu.Unlock()
			// The first poll that ends the wait is the script's first value
			// that is new, or that follows a 0.
			end := -1
			for i, v := range script {
				if v > 0 && (v != 7 || (i > 0 && script[i-1] == 0)) {
					end = i
					break
				}
			}
			if len(polls) < end+1 {
				t.Fatalf("%d polls, want at least %d", len(polls), end+1)
			}
			at, _ := started.Load().(time.Time)
			if at.IsZero() || at.Sub(polls[end].at) < usbSettle {
				t.Fatalf("preparation started %v after the relisting, want at least %v", at.Sub(polls[end].at), usbSettle)
			}
			if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepReady {
				t.Fatalf("record %+v", r)
			}
			t.Logf("%s: %d polls; preparation %v after the relisting", name, len(polls), at.Sub(polls[end].at).Round(time.Millisecond))
		})
	}
}

// A relisting that does not come within the bound: a phone the registry
// still lists is prepared again; for one it does not, a record a
// reappearance made during the hold is dropped, and the next listing that
// lists the phone prepares it.
func TestUSBRecovery_RelistingTimesOut(t *testing.T) {
	t.Run("still listed", func(t *testing.T) {
		env, f := newUSBEnv(t)
		logged := captureLog(t)
		f.set("IPHONE-1", func(p *usbPhone) { p.script = []int{7} })
		env.failOn("IPHONE-1", 1)
		env.clock.advance(10 * time.Second)
		env.listAll()
		if !strings.Contains(logged(), "prepare IPHONE-1: usbmux did not list it again within "+usbRelistMax.String()) ||
			!strings.Contains(logged(), "prepare IPHONE-1: preparing again after USB re-enumeration") {
			t.Fatalf("log:\n%s", logged())
		}
		if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepReady {
			t.Fatalf("record %+v", r)
		}
	})
	t.Run("not listed", func(t *testing.T) {
		env, f := newUSBEnv(t)
		f.set("IPHONE-1", func(p *usbPhone) { p.script = []int{0} })
		env.failOn("IPHONE-1", 1)
		entered, release := blockHelp(f)
		defer release()
		env.clock.advance(10 * time.Second)
		go func() { _, _ = env.local.Devices(context.Background(), "") }()
		<-entered
		env.setPhones(prepPixel)
		env.device("PIXEL-1")
		env.setPhones(prepIPhone, prepPixel)
		env.device("IPHONE-1")
		if r, ok := env.recOf("IPHONE-1"); !ok || r.state != "" {
			t.Fatalf("reappearance %+v %t", r, ok)
		}
		env.setPhones(prepPixel)
		sessions := env.sessions.Load()
		release()
		env.settled()
		if _, ok := env.recOf("IPHONE-1"); ok || env.sessions.Load() != sessions {
			t.Fatal("the record a reappearance made was kept, or prepared")
		}
		env.setPhones(prepIPhone, prepPixel)
		if d := env.waitPrep("IPHONE-1", isState(daemon.PrepReady)); !d.Available {
			t.Fatalf("listed again %+v", d.Prep)
		}
	})
}

// The restart's registry lookup can miss a phone that is there (usbmuxd
// fails or answers slowly right after a re-enumeration): its failed record
// is dropped, so the next listing that lists the phone prepares it at
// once, not at the failed record's retry. A reservation whose start came
// during the hold does not start as the hold ends: it waits for that
// listing and the preparation it starts, or, with the phone still gone,
// for usbRelistWait.
func TestUSBRecovery_RestartLookupMissesThePhone(t *testing.T) {
	for _, tc := range []struct {
		name              string
		reserve, relisted bool
	}{
		{"listed again", false, true},
		{"reservation/listed again", true, true},
		{"reservation/still gone", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, f := newUSBEnv(t)
			ctx := context.Background()
			logged := captureLog(t)
			var r daemon.Lease
			if tc.reserve {
				r = env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-1", StartAt: env.at(time.Minute), TTLSec: 600})
			}
			leaseState := func() string {
				t.Helper()
				l, err := env.remote.Lease(ctx, r.ID)
				if err != nil {
					t.Fatal(err)
				}
				return l.Lease.State
			}
			env.failOn("IPHONE-1", 1)
			failed, _ := env.recOf("IPHONE-1")
			entered, release := blockRestartLookup(env, f)
			defer release()
			env.clock.advance(10 * time.Second)
			go func() { _, _ = env.local.Devices(ctx, "") }()
			<-entered
			env.setPhones(prepPixel)
			if tc.reserve {
				env.clock.advance(time.Minute)
				env.sweep()
				if s := leaseState(); s != daemon.LeaseScheduled {
					t.Fatalf("the reservation during the hold: %s", s)
				}
			}
			sessions := env.sessions.Load()
			release()
			env.settled()
			waitFor(t, func() bool { return !env.s.prep.usbHeld("IPHONE-1") })
			if r, ok := env.recOf("IPHONE-1"); ok || env.sessions.Load() != sessions {
				t.Fatalf("the failed record was kept, or prepared: %+v", r)
			}
			if !strings.Contains(logged(), "prepare IPHONE-1: not listed after USB re-enumeration; it is prepared when it is listed again") {
				t.Fatalf("log:\n%s", logged())
			}
			if tc.reserve {
				env.sweep()
				if s := leaseState(); s != daemon.LeaseScheduled {
					t.Fatalf("the reservation as the hold ended, the phone unlisted and unprepared: %s", s)
				}
			}
			if !tc.relisted {
				env.clock.advance(usbRelistWait - time.Second)
				env.listAll()
				env.sweep()
				if s := leaseState(); s != daemon.LeaseScheduled {
					t.Fatalf("the reservation %v after the hold, the phone still gone: %s", usbRelistWait-time.Second, s)
				}
				env.clock.advance(time.Second)
				env.sweep()
				if s := leaseState(); s != daemon.LeaseActive {
					t.Fatalf("the reservation %v after the hold, the phone still gone: %s", usbRelistWait, s)
				}
				return
			}
			env.setPhones(prepIPhone, prepPixel)
			env.listAll()
			if !env.clock.now().Before(failed.retryAt) {
				t.Fatalf("the clock reached the retry: %v, retry %v", env.clock.now(), failed.retryAt)
			}
			if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepReady || env.sessions.Load() != sessions+1 {
				t.Fatalf("not prepared at the listing: %+v, %d preparations", r, env.sessions.Load()-sessions)
			}
			if tc.reserve {
				env.sweep()
				if s := leaseState(); s != daemon.LeaseActive {
					t.Fatalf("the reservation once the relisted phone was prepared: %s", s)
				}
			}
		})
	}
}

// blockRestartLookup makes the restart's registry lookup (the first
// discovery once the re-enumeration ran) wait for release.
func blockRestartLookup(env *prepEnv, f *usbFake) (entered <-chan struct{}, release func()) {
	in, gate := make(chan struct{}), make(chan struct{})
	var armed atomic.Bool
	f.mu.Lock()
	f.onHelp = func(string) { armed.Store(true) }
	f.mu.Unlock()
	env.mu.Lock()
	env.onList = func() {
		if inRestart() && armed.CompareAndSwap(true, false) {
			close(in)
			<-gate
		}
	}
	env.mu.Unlock()
	var rel sync.Once
	return in, func() { rel.Do(func() { close(gate) }) }
}

// inRestart reports whether the recovery's restart is its caller: a listing a
// client asked for may run at the same time.
func inRestart() bool {
	pcs := make([]uintptr, 64)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(2, pcs)])
	for {
		f, more := frames.Next()
		if strings.HasSuffix(f.Function, "(*preparer).restart") {
			return true
		}
		if !more {
			return false
		}
	}
}

// blockRelisting makes the relisting wait's first usbmux poll wait for
// release.
func blockRelisting(_ *prepEnv, f *usbFake) (entered <-chan struct{}, release func()) {
	in, gate := make(chan struct{}), make(chan struct{})
	var armed atomic.Bool
	f.mu.Lock()
	f.onHelp = func(string) { armed.Store(true) }
	f.onList = func() {
		if armed.CompareAndSwap(true, false) {
			close(in)
			<-gate
		}
	}
	f.mu.Unlock()
	var rel sync.Once
	return in, func() { rel.Do(func() { close(gate) }) }
}

// While a USB recovery holds the phone, the listing shows it preparing
// (webdriveragent) with no Retry to offer, whatever its record holds, and a
// reservation whose start comes waits: during the helper call, the
// relisting wait and the restart's lookup, with its record failed and
// still listed, dropped, or made again in state "" by a reappearance. The
// reservation starts once the restart's preparation made the phone ready.
func TestUSBRecovery_ReservationWaitsForTheHold(t *testing.T) {
	phases := []struct {
		name  string
		block func(*prepEnv, *usbFake) (<-chan struct{}, func())
	}{
		{"helper call", func(_ *prepEnv, f *usbFake) (<-chan struct{}, func()) { return blockHelp(f) }},
		{"relisting wait", blockRelisting},
		{"restart lookup", blockRestartLookup},
	}
	for _, phase := range phases {
		for _, record := range []string{"failed", "dropped", "listed again"} {
			t.Run(phase.name+"/"+record, func(t *testing.T) {
				env, f := newUSBEnv(t)
				ctx := context.Background()
				r := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-1", StartAt: env.at(time.Minute), TTLSec: 600})
				env.failOn("IPHONE-1", 1)
				entered, release := phase.block(env, f)
				defer release()
				env.clock.advance(10 * time.Second)
				go func() { _, _ = env.local.Devices(ctx, "") }()
				<-entered
				if record != "failed" {
					env.setPhones(prepPixel)
					env.device("PIXEL-1")
				}
				if record == "listed again" {
					env.setPhones(prepIPhone, prepPixel)
					env.device("IPHONE-1")
				}
				rec, ok := env.recOf("IPHONE-1")
				switch {
				case record == "failed" && (!ok || rec.state != daemon.PrepFailed),
					record == "dropped" && ok,
					record == "listed again" && (!ok || rec.state != ""):
					t.Fatalf("record during the hold %+v %t", rec, ok)
				}
				if record != "dropped" {
					d := env.device("IPHONE-1")
					if d.Prep == nil || d.Prep.State != daemon.PrepPreparing || d.Prep.Step != daemon.PrepStepWDA || d.Prep.RetryAt != "" || d.Address != nil || d.Available {
						t.Fatalf("listed during the hold as %+v %+v available %t", d.Prep, d.Address, d.Available)
					}
				}
				env.clock.advance(time.Minute)
				env.sweep()
				if l, err := env.remote.Lease(ctx, r.ID); err != nil || l.Lease.State != daemon.LeaseScheduled {
					t.Fatalf("the reservation during the hold: %+v %v", l, err)
				}
				env.setPhones(prepIPhone, prepPixel)
				sessions := env.sessions.Load()
				release()
				waitFor(t, func() bool { return !env.s.prep.usbHeld("IPHONE-1") })
				env.settled()
				if rec, _ := env.recOf("IPHONE-1"); env.sessions.Load() != sessions+1 || rec.state != daemon.PrepReady {
					t.Fatalf("after the hold %+v, %d preparations", rec, env.sessions.Load()-sessions)
				}
				env.sweep()
				if l, err := env.remote.Lease(ctx, r.ID); err != nil || l.Lease.State != daemon.LeaseActive {
					t.Fatalf("the reservation after the restart's preparation: %+v %v", l, err)
				}
			})
		}
	}
}

// The restart reads the registry with no lock held: another device is
// leased meanwhile, a Retry and a lease by id get the hold's 409, and the
// restart then starts one preparation.
func TestUSBRecovery_RestartLooksUpWithNoLock(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 1)
	entered, release := blockRestartLookup(env, f)
	defer release()
	env.clock.advance(10 * time.Second)
	go func() { _, _ = env.local.Devices(context.Background(), "") }()
	<-entered
	res, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 60})
	if err != nil {
		t.Fatalf("another device's lease during the restart's lookup: %v", err)
	}
	t.Logf("PIXEL-1 leased (%s) while the restart's lookup is blocked", res.Lease.ID)
	env.wantRefused("IPHONE-1", "device IPHONE-1 is re-enumerating on USB (no lease holds it)")
	if code, de, _ := postPrepare(t, env.local, "IPHONE-1"); code != http.StatusConflict || de.Message != "device IPHONE-1 is re-enumerating on USB (no lease holds it)" {
		t.Fatalf("Retry: %d %v", code, de)
	}
	sessions := env.sessions.Load()
	release()
	env.settled()
	if env.sessions.Load() != sessions+1 {
		t.Fatalf("%d preparations, want 1", env.sessions.Load()-sessions)
	}
}

// A record already running when the restart takes the locks is left as
// it is.
func TestUSBRecovery_RestartLeavesARunningRecord(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 1)
	entered, release := blockRestartLookup(env, f)
	defer release()
	env.clock.advance(10 * time.Second)
	go func() { _, _ = env.local.Devices(context.Background(), "") }()
	<-entered
	env.s.prep.mu.Lock()
	env.s.prep.recs["IPHONE-1"].running = true
	env.s.prep.mu.Unlock()
	sessions := env.sessions.Load()
	release()
	env.settled()
	waitFor(t, func() bool { return !env.s.prep.usbHeld("IPHONE-1") })
	if r, _ := env.recOf("IPHONE-1"); env.sessions.Load() != sessions || !r.running || r.state != daemon.PrepFailed {
		t.Fatalf("the restart touched a running record: %+v, %d sessions", r, env.sessions.Load()-sessions)
	}
	env.s.prep.mu.Lock()
	env.s.prep.recs["IPHONE-1"].running = false
	env.s.prep.mu.Unlock()
}

// A reappearance during the hold on a phone that is not idle when the hold
// ends takes the form appear gives a phone in use: failed, as its last
// answer was. The phone is prepared once it is idle and leasable from the
// pool then.
func TestUSBRecovery_InUseWhenTheHoldEnds(t *testing.T) {
	t.Run("attached by another daemon during the restart", func(t *testing.T) {
		env, f := newUSBEnv(t)
		ctx := context.Background()
		env.failOn("IPHONE-1", 1)
		entered, release := blockRestartLookup(env, f)
		defer release()
		env.clock.advance(10 * time.Second)
		go func() { _, _ = env.local.Devices(ctx, "") }()
		<-entered
		// It left the listings and came back during the hold.
		env.setPhones(prepPixel)
		env.device("PIXEL-1")
		env.setPhones(prepIPhone, prepPixel)
		env.device("IPHONE-1")
		ownedByOther(t, "IPHONE-1", true)
		release()
		env.settled()
		waitFor(t, func() bool { return !env.s.prep.usbHeld("IPHONE-1") })
		rec, _ := env.recOf("IPHONE-1")
		if rec.state != daemon.PrepFailed || !rec.retryAt.Equal(env.clock.now()) || rec.address != nil || rec.running {
			t.Fatalf("after the hold %+v", rec)
		}
		ownedByOther(t, "IPHONE-1", false)
		env.s.prep.tick()
		env.settled()
		sel, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios", Kind: "device"}, TTLSec: 60})
		if err != nil || sel.Lease.Device != "IPHONE-1" {
			t.Fatalf("pool lease: %+v %v", sel, err)
		}
		if d := env.device("IPHONE-1"); d.Address == nil || d.Address.IPv4 != iphoneIP {
			t.Fatalf("not read once idle: %+v %+v", d.Prep, d.Address)
		}
	})
	t.Run("not on USB, attached by another daemon", func(t *testing.T) {
		env, f := newUSBEnv(t)
		f.set("IPHONE-1", func(p *usbPhone) { p.conn = "" })
		env.failOn("IPHONE-1", 1)
		in, gate := make(chan struct{}), make(chan struct{})
		var once sync.Once
		f.mu.Lock()
		f.onList = func() { once.Do(func() { close(in); <-gate }) }
		f.mu.Unlock()
		env.clock.advance(10 * time.Second)
		go func() { _, _ = env.local.Devices(context.Background(), "") }()
		<-in
		env.setPhones(prepPixel)
		env.device("PIXEL-1")
		env.setPhones(prepIPhone, prepPixel)
		env.device("IPHONE-1")
		ownedByOther(t, "IPHONE-1", true)
		close(gate)
		env.settled()
		waitFor(t, func() bool { return !env.s.prep.usbHeld("IPHONE-1") })
		rec, _ := env.recOf("IPHONE-1")
		if rec.state != daemon.PrepFailed || !rec.retryAt.Equal(env.clock.now()) || rec.address != nil || rec.running {
			t.Fatalf("after the hold %+v", rec)
		}
		ownedByOther(t, "IPHONE-1", false)
		env.s.prep.tick()
		env.settled()
		if d := env.device("IPHONE-1"); d.Address == nil || !d.Available {
			t.Fatalf("not read once idle: %+v %+v", d.Prep, d.Address)
		}
	})
	t.Run("not on USB, idle", func(t *testing.T) {
		env, f := newUSBEnv(t)
		f.set("IPHONE-1", func(p *usbPhone) { p.conn = "" })
		env.failOn("IPHONE-1", 1)
		in, gate := make(chan struct{}), make(chan struct{})
		var once sync.Once
		f.mu.Lock()
		f.onList = func() { once.Do(func() { close(in); <-gate }) }
		f.mu.Unlock()
		env.clock.advance(10 * time.Second)
		go func() { _, _ = env.local.Devices(context.Background(), "") }()
		<-in
		env.setPhones(prepPixel)
		env.device("PIXEL-1")
		env.setPhones(prepIPhone, prepPixel)
		env.device("IPHONE-1")
		close(gate)
		env.settled()
		if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
			t.Fatalf("not prepared as it appeared: %+v", d.Prep)
		}
	})
}

// The restart's log for a phone in use names what comes next: a record a
// reappearance made is prepared once the phone is idle, and the failed
// record is retried at its retry time, not once it is idle.
func TestUSBRecovery_InUseRestartSaysWhatComesNext(t *testing.T) {
	for _, record := range []string{"failed", "listed again"} {
		t.Run(record, func(t *testing.T) {
			env, f := newUSBEnv(t)
			logged := captureLog(t)
			env.failOn("IPHONE-1", 1)
			entered, release := blockRestartLookup(env, f)
			defer release()
			env.clock.advance(10 * time.Second)
			go func() { _, _ = env.local.Devices(context.Background(), "") }()
			<-entered
			if record == "listed again" {
				env.setPhones(prepPixel)
				env.device("PIXEL-1")
				env.setPhones(prepIPhone, prepPixel)
				env.device("IPHONE-1")
			}
			ownedByOther(t, "IPHONE-1", true)
			release()
			waitFor(t, func() bool { return !env.s.prep.usbHeld("IPHONE-1") })
			env.settled()
			rec, _ := env.recOf("IPHONE-1")
			idle := "prepare IPHONE-1: in use after USB re-enumeration; it is prepared again once it is idle"
			retried := "prepare IPHONE-1: in use after USB re-enumeration; its failed preparation is retried at "
			log := logged()
			switch record {
			case "failed":
				at := rec.retryAt.UTC().Format(time.RFC3339)
				if rec.state != daemon.PrepFailed || !rec.retryAt.Equal(rec.failedAt.Add(5*time.Minute)) ||
					!strings.Contains(log, retried+at) || strings.Contains(log, idle) {
					t.Fatalf("record %+v, log:\n%s", rec, log)
				}
			default:
				if rec.state != daemon.PrepFailed || !strings.Contains(log, idle) || strings.Contains(log, retried) {
					t.Fatalf("record %+v, log:\n%s", rec, log)
				}
			}
		})
	}
}

// Attempt 2 waits 5 minutes after attempt 1, attempt 3 15 minutes after
// attempt 2; the tick does not retry between attempts; no fourth attempt
// runs, the stop is logged once, and after it the tick's 5-minute retry
// starts no attempt.
func TestUSBRecovery_Backoff(t *testing.T) {
	env, f := newUSBEnv(t)
	logged := captureLog(t)
	env.failOn("IPHONE-1", 5)
	sessionsFaulted := func() int { return 5 - env.faultsLeft("IPHONE-1") }
	env.clock.advance(10 * time.Second)
	env.listAll()
	ep, _ := env.episodeOf("IPHONE-1")
	a1 := ep.lastAttempt
	r, _ := env.recOf("IPHONE-1")
	if f.helped() != 1 || ep.attempts != 1 || r.state != daemon.PrepFailed || !r.retryAt.Equal(a1.Add(10*time.Minute)) {
		t.Fatalf("attempt 1: helps %d, episode %+v, record %+v", f.helped(), ep, r)
	}
	// The tick at the failure plus 5 minutes does not retry it.
	env.clock.advance(4*time.Minute + 50*time.Second)
	env.s.prep.tick()
	env.listAll()
	if f.helped() != 1 || sessionsFaulted() != 2 {
		t.Fatalf("before 5 minutes: %d helps, %d faults spent", f.helped(), sessionsFaulted())
	}
	env.clock.advance(a1.Add(5 * time.Minute).Sub(env.clock.now()))
	env.listAll()
	ep, _ = env.episodeOf("IPHONE-1")
	a2 := ep.lastAttempt
	r, _ = env.recOf("IPHONE-1")
	if f.helped() != 2 || !a2.Equal(a1.Add(5*time.Minute)) || !r.retryAt.Equal(a2.Add(20*time.Minute)) {
		t.Fatalf("attempt 2: helps %d, episode %+v, record %+v", f.helped(), ep, r)
	}
	env.clock.advance(14*time.Minute + 59*time.Second)
	env.s.prep.tick()
	env.listAll()
	if f.helped() != 2 || sessionsFaulted() != 3 {
		t.Fatalf("before 15 minutes: %d helps, %d faults spent", f.helped(), sessionsFaulted())
	}
	env.clock.advance(time.Second)
	env.listAll()
	ep, _ = env.episodeOf("IPHONE-1")
	r, _ = env.recOf("IPHONE-1")
	// From the third attempt on the 5-minute retry is not deferred (the
	// tick's, which now also starts the CoreDevice reset, is in
	// prepare_coredevice_test.go), and attempts go on 30 minutes apart.
	a3 := ep.lastAttempt
	if f.helped() != 3 || !a3.Equal(a2.Add(15*time.Minute)) || ep.stopped || ep.attempts != 3 ||
		!r.retryAt.Equal(r.failedAt.Add(5*time.Minute)) || r.state != daemon.PrepFailed {
		t.Fatalf("attempt 3: helps %d, episode %+v, record %+v", f.helped(), ep, r)
	}
	env.clock.advance(a3.Add(30*time.Minute).Sub(env.clock.now()) - time.Second)
	env.listAll()
	if f.helped() != 3 {
		t.Fatalf("attempt 4 before 30 minutes: %d helps", f.helped())
	}
	env.clock.advance(time.Second)
	env.listAll()
	ep, _ = env.episodeOf("IPHONE-1")
	r, _ = env.recOf("IPHONE-1")
	if f.helped() != 4 || ep.attempts != 4 || !ep.lastAttempt.Equal(a3.Add(30*time.Minute)) || sessionsFaulted() != 5 ||
		!r.retryAt.Equal(r.failedAt.Add(5*time.Minute)) {
		t.Fatalf("attempt 4: helps %d, episode %+v, record %+v", f.helped(), ep, r)
	}
	log := logged()
	for i := 1; i <= 4; i++ {
		if !strings.Contains(log, fmt.Sprintf("(attempt %d)", i)) {
			t.Fatalf("no attempt %d in the log", i)
		}
	}
	if strings.Contains(log, "USB recovery stopped") || strings.Contains(log, "trying WebDriverAgent again") {
		t.Fatalf("log:\n%s", log)
	}
	// Attempt 5 comes 30 minutes later, and makes it ready.
	env.clock.advance(30 * time.Minute)
	env.listAll()
	if r, _ := env.recOf("IPHONE-1"); f.helped() != 5 || r.state != daemon.PrepReady {
		t.Fatalf("attempt 5: helps %d, record %+v", f.helped(), r)
	}
	if _, ok := env.episodeOf("IPHONE-1"); ok {
		t.Fatal("ready kept the episode")
	}
}

// A Retry's destination failure after a counted attempt defers the tick's
// retry past the next attempt's earliest time; when that time has passed,
// it is the failure plus 5 minutes.
func TestUSBRecovery_RetryAtAfterAnAttempt(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 4)
	env.clock.advance(10 * time.Second)
	env.listAll()
	ep, _ := env.episodeOf("IPHONE-1")
	env.clock.advance(time.Minute)
	env.prepareOnce()
	if r, _ := env.recOf("IPHONE-1"); !r.retryAt.Equal(ep.lastAttempt.Add(10 * time.Minute)) {
		t.Fatalf("retryAt %v, want attempt 1 plus 10 minutes", r.retryAt)
	}
	env.clock.advance(20 * time.Minute)
	f.mu.Lock()
	f.onHelp = func(string) { t.Error("re-enumerated during a Retry") }
	f.mu.Unlock()
	env.prepareOnce()
	if r, _ := env.recOf("IPHONE-1"); !r.retryAt.Equal(env.clock.now().Add(5 * time.Minute)) {
		t.Fatalf("retryAt %v, want the failure plus 5 minutes", r.retryAt)
	}
}

// A recovery has USB to itself from before its first listing until the phone is
// back, and gives it up before the phone is prepared, also when it makes no
// attempt.
func TestUSBRecovery_AloneOnUSB(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(f *usbFake)
		helps int
	}{
		{"recovered", func(*usbFake) {}, 1},
		{"the program fails", func(f *usbFake) { f.err = errors.New("exit 6") }, 1},
		{"not on USB", func(f *usbFake) { f.set("IPHONE-1", func(ph *usbPhone) { ph.conn = "Network" }) }, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, f := newUSBEnv(t)
			var held, turns atomic.Int32
			env.s.deps.AloneOnUSB = func(_ context.Context, udid string) func() {
				if udid != "IPHONE-1" {
					t.Errorf("for %s", udid)
				}
				turns.Add(1)
				held.Add(1)
				return func() { held.Add(-1) }
			}
			env.failOn("IPHONE-1", 2)
			env.clock.advance(10 * time.Second)
			tc.setup(f)
			lists := f.listed()
			f.mu.Lock()
			f.onHelp = func(string) {
				if held.Load() != 1 {
					t.Error("re-enumerated without USB to itself")
				}
			}
			f.onList = func() {
				if turns.Load() == 1 && f.helped() == 0 && held.Load() != 1 {
					t.Error("listed before it had USB to itself")
				}
			}
			f.mu.Unlock()
			env.listAll()
			env.settled()
			if turns.Load() != 1 || held.Load() != 0 || f.helped() != tc.helps || f.listed() == lists {
				t.Errorf("%d turns, %d held, %d re-enumerations", turns.Load(), held.Load(), f.helped())
			}
		})
	}
}

// A hub that stops while a recovery waits for its turn on USB makes no attempt,
// and its log says nothing of one.
func TestUSBRecovery_HubStopsWhileItWaits(t *testing.T) {
	env, f := newUSBEnv(t)
	var held atomic.Int32
	waiting := make(chan struct{})
	env.s.deps.AloneOnUSB = func(ctx context.Context, _ string) func() {
		held.Add(1)
		close(waiting)
		<-ctx.Done()
		return func() { held.Add(-1) }
	}
	env.failOn("IPHONE-1", 1)
	logged := captureLog(t)
	env.clock.advance(10 * time.Second)
	go func() { _, _ = env.local.Devices(context.Background(), "") }()
	<-waiting
	lists := f.listed()
	env.s.prep.shutdown(20 * time.Second)
	ep, _ := env.episodeOf("IPHONE-1")
	if f.helped() != 0 || f.listed() != lists || ep.attempts != 0 || held.Load() != 0 || env.s.prep.usbHeld("IPHONE-1") {
		t.Errorf("%d re-enumerations, %d usbmux listings, %d turns held, %+v", f.helped(), f.listed()-lists, held.Load(), ep)
	}
	if strings.Contains(logged(), "re-enumerat") {
		t.Errorf("logged:\n%s", logged())
	}
}

// A helper error counts as an attempt; a host that cannot re-enumerate
// stops the episode before any attempt, logged once, with no attempt
// counted or logged and nothing prepared.
func TestUSBRecovery_HelperErrors(t *testing.T) {
	t.Run("error", func(t *testing.T) {
		env, f := newUSBEnv(t)
		logged := captureLog(t)
		f.err = errors.New("mason-usb-reenumerate 00008120: both the plain open and the seize failed (exit 6): e00002c5")
		env.failOn("IPHONE-1", 2)
		env.clock.advance(10 * time.Second)
		env.listAll()
		ep, _ := env.episodeOf("IPHONE-1")
		if ep.attempts != 1 || ep.stopped || !strings.Contains(logged(), "prepare IPHONE-1: USB re-enumeration failed: "+f.err.Error()) {
			t.Fatalf("episode %+v, log:\n%s", ep, logged())
		}
		if !strings.Contains(logged(), "prepare IPHONE-1: preparing again after USB re-enumeration") {
			t.Fatal("not prepared again after the error")
		}
	})
	t.Run("unsupported", func(t *testing.T) {
		env, f := newUSBEnv(t)
		logged := captureLog(t)
		failStopped(t, env, f)
		// A destination failure from the tick's retry starts nothing.
		env.arm("IPHONE-1", 1)
		r, _ := env.recOf("IPHONE-1")
		env.clock.advance(r.retryAt.Sub(env.clock.now()))
		env.s.prep.tick()
		env.settled()
		env.clock.advance(time.Hour)
		env.listAll()
		if f.helped() != 0 || countIn(logged(), "prepare IPHONE-1: USB recovery is not available on this host") != 1 ||
			strings.Contains(logged(), "stopped after") || strings.Contains(logged(), "re-enumerating USB after") ||
			strings.Contains(logged(), "preparing again after USB re-enumeration") {
			t.Fatalf("helps %d, log:\n%s", f.helped(), logged())
		}
	})
}

// Two due phones are recovered one at a time, at least 30 seconds apart.
func TestUSBRecovery_OneAtATime(t *testing.T) {
	env, f := newUSBEnv(t)
	addIPhone(env, f, "IPHONE-2", 8)
	// Two failing phones of five Apple devices do not wedge the machine
	// (prepare_wedge.go): this is the per-phone USB path.
	spareAppleTVs(env, 3)
	env.failOn("IPHONE-1", 2)
	env.failOn("IPHONE-2", 2)
	entered, release := blockHelp(f)
	defer release()
	env.clock.advance(10 * time.Second)
	go func() { _, _ = env.local.Devices(context.Background(), "") }()
	<-entered
	// One runs: past the gap, the other still waits for it.
	env.clock.advance(time.Minute)
	env.device("IPHONE-2")
	if f.helped() != 1 {
		t.Fatalf("two recoveries at once: %v", f.helps)
	}
	f.mu.Lock()
	f.onHelp = nil
	f.mu.Unlock()
	release()
	env.settled()
	first := f.helps[0]
	ep, _ := env.episodeOf(first)
	env.listAll()
	if f.helped() != 2 || f.helps[1] == first {
		t.Fatalf("the second phone: %v", f.helps)
	}
	ep2, _ := env.episodeOf(f.helps[1])
	if ep2.lastAttempt.Sub(ep.lastAttempt) < 30*time.Second {
		t.Fatalf("%v apart", ep2.lastAttempt.Sub(ep.lastAttempt))
	}
	t.Logf("%s then %s, %v apart", first, f.helps[1], ep2.lastAttempt.Sub(ep.lastAttempt))
}

// Absence during the phone's own recovery keeps its attempt count.
func TestUSBRecovery_AbsenceDuringItsRecovery(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 2)
	entered, release := blockHelp(f)
	defer release()
	env.clock.advance(10 * time.Second)
	go func() { _, _ = env.local.Devices(context.Background(), "") }()
	<-entered
	env.setPhones(prepPixel)
	env.device("PIXEL-1")
	env.clock.advance(31 * time.Second)
	env.device("PIXEL-1")
	if ep, ok := env.episodeOf("IPHONE-1"); !ok || ep.attempts != 1 {
		t.Fatalf("the episode during its recovery: %+v %t", ep, ok)
	}
	env.setPhones(prepIPhone, prepPixel)
	release()
	env.settled()
	if ep, ok := env.episodeOf("IPHONE-1"); !ok || ep.attempts != 1 || !ep.absentSince.IsZero() {
		t.Fatalf("after its recovery: %+v %t", ep, ok)
	}
	env.listAll()
	if ep, ok := env.episodeOf("IPHONE-1"); !ok || ep.attempts != 1 || !ep.absentSince.IsZero() {
		t.Fatalf("listed again: %+v %t", ep, ok)
	}
}

// A phone still unlisted when its recovery ends left during it: its
// episode outlasts the usual 30 seconds gone, so a phone back after 40
// seconds that fails on its destination again waits for attempt 2's gap
// instead of starting afresh at attempt 1; gone for more than 10 minutes,
// it ends.
func TestUSBRecovery_SlowReturnKeepsTheEpisode(t *testing.T) {
	// unlisted runs attempt 1 on IPHONE-1 with the phone gone from the
	// registry from the helper call on, still unlisted when the hold ends.
	unlisted := func(t *testing.T) (*prepEnv, *usbFake) {
		env, f := newUSBEnv(t)
		// Failing on the failure, on its return, and after attempt 2.
		env.failOn("IPHONE-1", 3)
		entered, release := blockHelp(f)
		defer release()
		env.clock.advance(10 * time.Second)
		go func() { _, _ = env.local.Devices(context.Background(), "") }()
		<-entered
		env.setPhones(prepPixel)
		release()
		waitFor(t, func() bool { return !env.s.prep.usbHeld("IPHONE-1") })
		env.settled()
		if ep, ok := env.episodeOf("IPHONE-1"); !ok || ep.attempts != 1 || !ep.absentInRecovery || !ep.absentSince.Equal(env.clock.now()) {
			t.Fatalf("as the hold ended: %+v %t", ep, ok)
		}
		return env, f
	}
	t.Run("back after 40 seconds", func(t *testing.T) {
		env, f := unlisted(t)
		ep, _ := env.episodeOf("IPHONE-1")
		a1 := ep.lastAttempt
		for range 4 {
			env.clock.advance(10 * time.Second)
			env.listAll()
		}
		if ep, ok := env.episodeOf("IPHONE-1"); !ok || ep.attempts != 1 {
			t.Fatalf("40 seconds gone: %+v %t", ep, ok)
		}
		env.setPhones(prepIPhone, prepPixel)
		env.listAll()
		if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepFailed || !r.destination {
			t.Fatalf("back: %+v", r)
		}
		if ep, ok := env.episodeOf("IPHONE-1"); !ok || ep.attempts != 1 || ep.absentInRecovery || !ep.absentSince.IsZero() {
			t.Fatalf("back: %+v %t", ep, ok)
		}
		env.clock.advance(10 * time.Second)
		env.listAll()
		if f.helped() != 1 {
			t.Fatalf("a fresh attempt 1 ran 10 seconds after it came back: %v", f.helps)
		}
		env.clock.advance(a1.Add(5 * time.Minute).Sub(env.clock.now()))
		env.listAll()
		if ep, _ := env.episodeOf("IPHONE-1"); f.helped() != 2 || ep.attempts != 2 {
			t.Fatalf("attempt 2: helps %v, episode %+v", f.helps, ep)
		}
	})
	t.Run("gone for more than 10 minutes", func(t *testing.T) {
		env, _ := unlisted(t)
		env.listAll()
		env.clock.advance(10 * time.Minute)
		env.listAll()
		if _, ok := env.episodeOf("IPHONE-1"); !ok {
			t.Fatal("ended at 10 minutes")
		}
		env.clock.advance(time.Second)
		env.listAll()
		if _, ok := env.episodeOf("IPHONE-1"); ok {
			t.Fatal("kept after 10 minutes and a second gone")
		}
	})
}

// shutdown waits for a recovery in flight, whose restart then prepares
// nothing.
func TestUSBRecovery_ShutdownWaits(t *testing.T) {
	env, f := newUSBEnv(t)
	env.failOn("IPHONE-1", 1)
	entered, release := blockHelp(f)
	defer release()
	env.clock.advance(10 * time.Second)
	go func() { _, _ = env.local.Devices(context.Background(), "") }()
	<-entered
	done := make(chan struct{})
	go func() {
		env.s.prep.shutdown(20 * time.Second)
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("shutdown did not wait for the recovery")
	case <-time.After(100 * time.Millisecond):
	}
	sessions := env.sessions.Load()
	release()
	<-done
	if env.sessions.Load() != sessions || env.s.prep.usbHeld("IPHONE-1") {
		t.Fatal("prepared after shutdown, or still held")
	}
}
