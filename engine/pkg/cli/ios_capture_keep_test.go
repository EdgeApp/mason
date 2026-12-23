package cli

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/quicktime"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// fakeUSB is a Mac's USB iOS devices as usbmuxd and CoreMediaIO show
// them: stopping any device's capture stream re-enumerates every device
// (seen on a hub Mac: one iPhone's capture stopped and another iPhone
// left usbmux 40 ms later), which ends the usbmux
// connections WebDriverAgent's port forward rides on.
type fakeUSB struct {
	mu      sync.Mutex
	gen     int // re-enumerations so far
	stopped []string
}

func (u *fakeUSB) generation() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.gen
}

func (u *fakeUSB) stopStream(udid string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.gen++
	u.stopped = append(u.stopped, udid)
}

// usbCaptureDevice is one device's capture on the fake helper; Close
// stops its stream on the bus.
type usbCaptureDevice struct {
	udid string
	usb  *fakeUSB
	sess *capture.Session
	log  *captureLog
}

func (d *usbCaptureDevice) Session() *capture.Session { return d.sess }
func (d *usbCaptureDevice) Wait(context.Context) quicktime.Result {
	d.log.add("wait")
	return quicktime.Result{Found: true, At: iosCaptureNow(), Match: "name"}
}

func (d *usbCaptureDevice) Close() {
	d.log.add("capture-close:" + d.udid)
	d.sess.Close()
	d.usb.stopStream(d.udid)
}

// usbPhone is a phone whose WebDriverAgent answers over a port forward
// that dies when the bus re-enumerates after its attach.
type usbPhone struct {
	udid   string
	server *httptest.Server
	runner *loggedRunner
	dev    *usbCaptureDevice
	fail   chan struct{} // closed: its capture source fails
	mu     sync.Mutex
	gen    int // the bus generation its forward was opened in; -1 before
}

// failingSource is an always-on source that runs until cancelled, or
// fails once fail is closed.
type failingSource struct{ fail chan struct{} }

func (failingSource) Mode() capture.Mode { return capture.AlwaysOn }
func (failingSource) FPSControl() bool   { return false }
func (s failingSource) Run(ctx context.Context, _ capture.Options, _ func(capture.Packet)) error {
	select {
	case <-ctx.Done():
		return nil
	case <-s.fail:
		return errors.New("the device's capture connection broke")
	}
}

func newUSBPhone(t *testing.T, f *captureFixture, usb *fakeUSB, udid string) *usbPhone {
	t.Helper()
	p := &usbPhone{udid: udid, gen: -1}
	p.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		if p.gen < 0 {
			p.gen = usb.generation()
		}
		dead := p.gen != usb.generation()
		p.mu.Unlock()
		if dead {
			// usbmuxd: "Failed connecting to service, error code:2"; the
			// forward resets the client's connection.
			conn, _, err := w.(http.Hijacker).Hijack()
			if err == nil {
				_ = conn.Close()
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"value":{"sessionId":"s","capabilities":{},"width":390,"height":844},"sessionId":"s","status":0}`))
	}))
	t.Cleanup(p.server.Close)
	p.runner = &loggedRunner{log: f.log, url: p.server.URL}
	p.fail = make(chan struct{})
	sess := capture.NewSession(failingSource{fail: p.fail})
	if err := sess.Start(capture.Options{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(sess.Close)
	p.dev = &usbCaptureDevice{udid: udid, usb: usb, sess: sess, log: f.log}
	return p
}

// twoPhoneFixture wires CreateIOSDriver for two USB iPhones on one Mac.
func twoPhoneFixture(t *testing.T) (*captureFixture, *fakeUSB, map[string]*usbPhone) {
	t.Helper()
	f := newCaptureFixture(t)
	usb := &fakeUSB{}
	phones := map[string]*usbPhone{}
	for _, udid := range []string{"00008120-PINK", "00008120-GRAY"} {
		phones[udid] = newUSBPhone(t, f, usb, udid)
		f.entries = append(f.entries, goios.DeviceEntry{Properties: goios.DeviceProperties{SerialNumber: udid, ConnectionType: "USB"}})
	}
	iosCaptureOpen = func(phone quicktime.Phone) iosCaptureDevice {
		f.log.add("open:" + phone.UDID)
		return phones[phone.UDID].dev
	}
	newIOSWDARunner = func(udid, team, bundle string) iosWDARunner { return phones[udid].runner }
	t.Cleanup(func() {
		for udid := range phones {
			if dev := iosKept.take(udid); dev != nil {
				dev.Close()
			}
		}
	})
	return f, usb, phones
}

// The attach under test, with or without keeping the capture.
func attachPhone(t *testing.T, udid string, keep bool) (core.Driver, func()) {
	t.Helper()
	cfg := captureCfg(udid)
	cfg.KeepScreenCapture = keep
	driver, cleanup, err := CreateIOSDriver(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return driver, cleanup
}

func pressHome(d core.Driver) *core.CommandResult {
	return d.Execute(&flow.PressKeyStep{Key: "home"})
}

// Before: releasing one iPhone stops its capture, the bus re-enumerates,
// and the other iPhone's WebDriverAgent is gone. Its steps then fail as a
// lost WebDriverAgent, never as an app crashing on launch.
func TestIOSCapture_ReleaseWithoutKeepBreaksOtherPhone(t *testing.T) {
	_, usb, _ := twoPhoneFixture(t)
	_, cleanupPink := attachPhone(t, "00008120-PINK", false)
	gray, cleanupGray := attachPhone(t, "00008120-GRAY", false)
	defer cleanupGray()
	if r := pressHome(gray); !r.Success {
		t.Fatalf("gray before the release: %s %v", r.Message, r.Error)
	}

	cleanupPink()
	if got := usb.generation(); got != 1 {
		t.Fatalf("re-enumerations after the release: %d, want 1", got)
	}
	var last *core.CommandResult
	for i := 0; i < 5; i++ {
		last = pressHome(gray)
		if last.Success {
			t.Fatalf("gray step %d succeeded over a dead forward", i)
		}
	}
	if !strings.Contains(last.Message, wda.WDALostMarker) || strings.Contains(last.Message, "crashing on launch") {
		t.Fatalf("gray's failure: %s", last.Message)
	}
}

// After: with KeepScreenCapture (the daemon's attach) a release keeps the
// capture running, nothing re-enumerates, the other iPhone keeps working,
// and the next attach of the released iPhone reuses its capture without
// opening one or waiting for usbmux.
func TestIOSCapture_KeptAcrossAttachesSparesOtherPhone(t *testing.T) {
	f, usb, phones := twoPhoneFixture(t)
	pink, cleanupPink := attachPhone(t, "00008120-PINK", true)
	gray, cleanupGray := attachPhone(t, "00008120-GRAY", true)

	// A stream of Pink's held by the first lease.
	sess, err := core.Unwrap(pink).(core.Capturer).Capture()
	if err != nil {
		t.Fatal(err)
	}
	sub, err := sess.Subscribe(capture.Options{})
	if err != nil {
		t.Fatal(err)
	}

	cleanupPink()
	if got := usb.generation(); got != 0 {
		t.Fatalf("the release re-enumerated the bus %d times (stopped %v)", got, usb.stopped)
	}
	if f.log.count("capture-close:00008120-PINK") != 0 {
		t.Fatalf("pink's capture closed: %s", f.log)
	}
	select {
	case _, ok := <-sub.Packets():
		if ok {
			t.Fatal("the old lease's stream got a packet")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the old lease's stream was not ended")
	}
	if st, _ := phones["00008120-PINK"].dev.sess.State(); st != capture.StateCapturing {
		t.Fatalf("pink's kept capture is %s", st)
	}
	for i := 0; i < 5; i++ {
		if r := pressHome(gray); !r.Success {
			t.Fatalf("gray step %d after pink's release: %s %v", i, r.Message, r.Error)
		}
	}

	// Pink's next lease: no usbmux listing, lockdown, open or re-listing.
	before := f.log.String()
	pink2, cleanupPink2 := attachPhone(t, "00008120-PINK", true)
	if got := strings.TrimSpace(strings.TrimPrefix(f.log.String(), before)); got != "build start device-info" {
		t.Fatalf("re-attach calls %q", got)
	}
	if s, err := core.Unwrap(pink2).(core.Capturer).Capture(); err != nil || s != phones["00008120-PINK"].dev.sess {
		t.Fatalf("re-attach capture: %v %v", s, err)
	}
	cleanupPink2()
	cleanupGray()
	if got := usb.generation(); got != 0 {
		t.Fatalf("re-enumerations: %d", got)
	}
	if f.log.count("open:00008120-PINK") != 1 || f.log.count("open:00008120-GRAY") != 1 {
		t.Fatalf("opens: %s", f.log)
	}
}

// A kept capture that is lost (the device was unplugged) is closed and
// forgotten; the next attach opens a fresh one.
func TestIOSCapture_KeptCaptureLostIsReplaced(t *testing.T) {
	f, _, phones := twoPhoneFixture(t)
	_, cleanup := attachPhone(t, "00008120-PINK", true)
	cleanup()
	if f.log.count("capture-close:00008120-PINK") != 0 {
		t.Fatalf("closed at the release: %s", f.log)
	}
	// The kept capture's source fails (the helper lost the device): the
	// watch closes and forgets it.
	close(phones["00008120-PINK"].fail)
	deadline := time.Now().Add(2 * time.Second)
	for {
		iosKept.mu.Lock()
		_, still := iosKept.m["00008120-PINK"]
		iosKept.mu.Unlock()
		if !still {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the lost capture is still kept")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for f.log.count("capture-close:00008120-PINK") == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("the lost capture was not closed: %s", f.log)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if dev := iosKept.take("00008120-PINK"); dev != nil {
		t.Fatal("take returned a capture that no longer captures")
	}
	before := f.log.count("open:00008120-PINK")
	_, cleanup2 := attachPhone(t, "00008120-PINK", true)
	defer cleanup2()
	if f.log.count("open:00008120-PINK") != before+1 {
		t.Fatalf("no fresh open: %s", f.log)
	}
}

// Without KeepScreenCapture (`maestro-d test`) cleanup still closes the
// capture, and nothing is kept.
func TestIOSCapture_NoKeepCloses(t *testing.T) {
	f, _, _ := twoPhoneFixture(t)
	_, cleanup := attachPhone(t, "00008120-GRAY", false)
	cleanup()
	if f.log.count("capture-close:00008120-GRAY") != 1 {
		t.Fatalf("calls %s", f.log)
	}
	iosKept.mu.Lock()
	n := len(iosKept.m)
	iosKept.mu.Unlock()
	if n != 0 {
		t.Fatalf("kept %d captures", n)
	}
}

// onDemandSource is a CoreDevice-like source: on demand, running until
// cancelled.
type onDemandSource struct{}

func (onDemandSource) Mode() capture.Mode { return capture.OnDemand }
func (onDemandSource) FPSControl() bool   { return false }
func (onDemandSource) Run(ctx context.Context, _ capture.Options, _ func(capture.Packet)) error {
	<-ctx.Done()
	return nil
}

// An idle CoreDevice session (no stream or recording) is closed at detach,
// and the next attach opens a new one: opening it touches nothing on USB.
func TestIOSCapture_CoreDeviceIdleClosedAtDetach(t *testing.T) {
	f := newCaptureFixture(t)
	f.version = "27.0"
	f.cd.sess = capture.NewSession(onDemandSource{})
	t.Cleanup(f.cd.sess.Close)
	_, cleanup := attachPhone(t, capturePhone, true)
	cleanup()
	if f.log.count("cd-close") != 1 {
		t.Fatalf("calls %s", f.log)
	}
	if iosKept.take(capturePhone) != nil {
		t.Fatal("an idle session was kept")
	}
	_, cleanup = attachPhone(t, capturePhone, true)
	cleanup()
	if f.log.count("cd-open") != 2 || f.log.count("open") != 0 {
		t.Fatalf("calls %s", f.log)
	}
}

// An attach whose CoreDevice route was not ready keeps nothing at detach:
// no QuickTime capture is running to keep, so nothing stands in the way of
// the hub's USB recovery of the phone.
func TestIOSCapture_CoreDeviceNotReadyKeepsNothing(t *testing.T) {
	f := newCaptureFixture(t)
	f.version = "27.0"
	f.cd.res = capture.StartResult{At: time.Now(), Err: &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "CoreDevice: no answer from the device's display service within 10s"}}
	f.cd.sess = capture.NewSession(onDemandSource{})
	t.Cleanup(f.cd.sess.Close)
	_, cleanup := attachPhone(t, capturePhone, true)
	cleanup()
	if HasKeptCapture(capturePhone) || f.log.count("cd-close") != 1 || f.log.count("open") != 0 {
		t.Fatalf("kept %t, calls %s", HasKeptCapture(capturePhone), f.log)
	}
}

// A CoreDevice session streaming at detach ends its subscribers and is
// kept; the next attach reuses it without opening anything.
func TestIOSCapture_CoreDeviceStreamingKept(t *testing.T) {
	f := newCaptureFixture(t)
	f.version = "27.0"
	f.cd.sess = capture.NewSession(onDemandSource{})
	t.Cleanup(f.cd.sess.Close)
	logPath := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(logPath); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	driver, cleanup := attachPhone(t, capturePhone, true)
	sess, err := core.Unwrap(driver).(core.Capturer).Capture()
	if err != nil {
		t.Fatal(err)
	}
	sub, err := sess.Subscribe(capture.Options{})
	if err != nil {
		t.Fatal(err)
	}
	waitState(t, sess, capture.StateCapturing)
	cleanup()
	if _, open := <-sub.Packets(); open {
		t.Fatal("the subscriber was not ended")
	}
	if f.log.count("cd-close") != 0 {
		t.Fatalf("closed: %s", f.log)
	}
	// The QuickTime reason (re-enumeration) is not this route's.
	if b, _ := os.ReadFile(logPath); !strings.Contains(string(b), "kept for the next attach while its stream runs") ||
		strings.Contains(string(b), "re-enumerate") {
		t.Fatalf("log:\n%s", b)
	}
	driver, cleanup = attachPhone(t, capturePhone, true)
	defer func() {
		cleanup()
		if kept := iosKept.take(capturePhone); kept != nil {
			kept.Close()
		}
	}()
	again, err := core.Unwrap(driver).(core.Capturer).Capture()
	if err != nil || again != sess || f.log.count("cd-open") != 1 {
		t.Fatalf("reuse: %v %v, calls %s", again == sess, err, f.log)
	}
}

// A kept CoreDevice capture whose stream stops once nobody watches it (the
// session's 10 s linger) is dropped and closed, so it no longer stands in
// the way of the hub's USB recovery of the phone.
func TestIOSCapture_CoreDeviceKeptDroppedWhenIdle(t *testing.T) {
	if testing.Short() {
		t.Skip("waits out the capture session's 10 s linger")
	}
	f := newCaptureFixture(t)
	f.version = "27.0"
	f.cd.sess = capture.NewSession(onDemandSource{})
	t.Cleanup(f.cd.sess.Close)
	driver, cleanup := attachPhone(t, capturePhone, true)
	sess, err := core.Unwrap(driver).(core.Capturer).Capture()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sess.Subscribe(capture.Options{}); err != nil {
		t.Fatal(err)
	}
	waitState(t, sess, capture.StateCapturing)
	cleanup()
	if !HasKeptCapture(capturePhone) {
		t.Fatal("the streaming capture was not kept")
	}
	deadline := time.Now().Add(15 * time.Second)
	for HasKeptCapture(capturePhone) || f.log.count("cd-close") == 0 {
		if time.Now().After(deadline) {
			st, _ := sess.State()
			t.Fatalf("still kept %t in state %v, calls %s", HasKeptCapture(capturePhone), st, f.log)
		}
		time.Sleep(50 * time.Millisecond)
	}
	if f.log.count("cd-close") != 1 || f.log.count("open") != 0 {
		t.Fatalf("calls %s", f.log)
	}
}

func waitState(t *testing.T, s *capture.Session, want capture.State) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if st, _ := s.State(); st == want {
			return
		}
		if time.Now().After(deadline) {
			st, _ := s.State()
			t.Fatalf("state %v, want %v", st, want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A detach's put and an attach's take of one phone's kept capture can run
// at once: they share the capture's watch under the lock (go test -race),
// every watch is cancelled once take has the capture, and a capture an
// attach took is never closed by a watch that fires late.
func TestIOSCapture_KeptPutRacesTake(t *testing.T) {
	k := &keptCaptures{m: map[string]*keptCapture{}}
	sess := capture.NewSession(idleSource{})
	if err := sess.Start(capture.Options{}); err != nil {
		t.Fatal(err)
	}
	dev := &fakeCaptureDevice{log: &captureLog{}, sess: sess}
	for range 200 {
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			k.put(capturePhone, dev)
		}()
		// Take it the moment put has stored it, while put may still be
		// registering its watch.
		for k.take(capturePhone) == nil && !returned(&wg) {
		}
		wg.Wait()
		k.take(capturePhone)
	}
	if k.has(capturePhone) {
		t.Fatal("a capture is still kept")
	}
	// A watch left behind would end (and close) the capture as it is lost.
	sess.Close()
	time.Sleep(100 * time.Millisecond)
	if n := dev.log.count("capture-close"); n != 0 {
		t.Fatalf("closed %d times by a watch take should have cancelled", n)
	}
}

// returned reports whether wg is done; it waits a moment first, so a spin
// on take does not starve put.
func returned(wg *sync.WaitGroup) bool {
	ch := make(chan struct{})
	go func() {
		wg.Wait()
		close(ch)
	}()
	select {
	case <-ch:
		return true
	case <-time.After(time.Microsecond):
		return false
	}
}
