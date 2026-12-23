package cli

// maestro-d addition. This file is not part of upstream maestro-runner.
// Step 0 of CreateIOSDriver: a physical iPhone's or iPad's screen capture.
// On iOS 27 or later it is the device's CoreDevice display stream
// (pkg/capture/coredevice), which touches nothing on USB; a route that is
// not ready at the attach is tried again by the next stream, never
// replaced by QuickTime. Below 27 or with no version it is the QuickTime
// channel (pkg/capture/quicktime), which starts before
// anything else touches the device, because starting it re-enumerates the
// device on USB and drops every usbmux connection (WebDriverAgent's
// included). Capture runs only when RunConfig.ScreenCapture asks for it:
// the daemon's attach always does, `maestro-d test` only when it records
// (--record/--video, or a startRecording step anywhere in its flows). A
// capture that fails never fails the attach: the driver answers why
// through core.Capturer. ios.go reaches this through three hooks; see
// docs/daemon/UPSTREAM.md.
//
// Stopping one device's capture can re-enumerate the other USB iOS devices
// on the Mac (CoreMediaIO drops them off usbmux), killing their
// WebDriverAgent connections. So with RunConfig.KeepScreenCapture (the
// daemon's attach) a detach keeps the device's capture running, with no
// subscribers, and the next attach of the device reuses it: neither the
// detach nor that attach starts or stops a capture stream. A kept capture
// ends when it is lost (the device was unplugged) or with the process.

import (
	"context"
	"errors"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/coredevice"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/quicktime"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	wdadriver "github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// iosCaptureDevice is a device's capture: on the process's QuickTime
// helper (*quicktime.Device) or the device's CoreDevice display stream
// (*coredevice.Device).
type iosCaptureDevice interface {
	Session() *capture.Session
	Wait(ctx context.Context) capture.StartResult
	Close()
}

// iosCoreDeviceMajor is the first iOS major version whose display stream
// Mason captures.
const iosCoreDeviceMajor = 27

// Seams the tests replace.
var (
	iosCaptureGOOS = runtime.GOOS
	iosListDevices = goios.ListDevices
	iosGetValues   = goios.GetValues
	iosCaptureOpen = func(phone quicktime.Phone) iosCaptureDevice { return quicktime.Open(phone) }
	iosCaptureNow  = time.Now
	iosCaptureWait = time.Sleep
	// iosCoreDeviceOpen opens a device's CoreDevice display stream.
	iosCoreDeviceOpen = func(udid string) iosCaptureDevice { return coredevice.Open(udid) }
	// iosDevicectlInfo reads a device's OS version and model when lockdown
	// cannot: the device is not on USB, or lockdown gave no version.
	iosDevicectlInfo = wdadriver.DevicectlDeviceInfo
)

// The re-listing wait after a capture start re-enumerated the device.
var (
	iosRelistPoll    = 250 * time.Millisecond
	iosRelistTimeout = 15 * time.Second
	iosRelistSettle  = 1500 * time.Millisecond
)

// iosCapture is step 0's outcome for one device.
type iosCapture struct {
	udid string
	dev  iosCaptureDevice // nil when capture never started
	err  error            // why the device has no capture, or nil
	kept bool             // the driver owns it (bind)
	keep bool             // its end parks dev in iosKept instead of closing it
	// interrupted is why the attach ends here: its context ended before the
	// capture started. nil otherwise.
	interrupted error
}

// errAttachInterrupted is CreateIOSDriver's answer to an attach whose
// context (RunConfig.Context) ended while its screen capture started.
var errAttachInterrupted = errors.New("cancelled while its screen capture started")

// iosKept holds the captures kept running between attachments, by UDID.
var iosKept = &keptCaptures{m: map[string]*keptCapture{}}

type keptCaptures struct {
	mu sync.Mutex
	m  map[string]*keptCapture
}

type keptCapture struct {
	dev iosCaptureDevice
	// stop cancels the watch that ends it when it is lost or its stream
	// stops; done is set once take or end has had it. Both are under
	// keptCaptures.mu: the watch can fire (and end it) before OnState has
	// returned stop to put.
	stop func()
	done bool
}

// put keeps dev running for udid's next attach. It ends dev's subscribers
// (the last attachment's streams and recording) and reports false, keeping
// nothing, when dev's session is not capturing.
func (k *keptCaptures) put(udid string, dev iosCaptureDevice) bool {
	sess := dev.Session()
	if sess == nil {
		return false
	}
	if st, _ := sess.State(); st != capture.StateCapturing {
		return false
	}
	sess.EndSubscribers()
	kc := &keptCapture{dev: dev}
	k.mu.Lock()
	if old := k.m[udid]; old != nil && old.dev != dev {
		// Never expected (an attach takes the kept one first); do not leak it.
		go k.end(udid, old)
	}
	k.m[udid] = kc
	k.mu.Unlock()
	stop := sess.OnState(func(st capture.State, reason string) {
		switch {
		case st == capture.StateLost || st == capture.StateUnavailable:
			logger.Info("capture %s: the kept capture ended (%s)", udid, reason)
		case st == capture.StateIdle:
			// An on-demand stream stopped once nobody watched it: an
			// attach would not reuse it, and a kept capture keeps the
			// hub's USB recovery off the phone.
			logger.Info("capture %s: the kept capture's stream stopped; nothing is kept", udid)
		default:
			return
		}
		// Close waits for the source's Run, which is calling this.
		go k.end(udid, kc)
	})
	k.mu.Lock()
	if kc.done {
		// Taken or ended before OnState returned: its watch goes too.
		k.mu.Unlock()
		stop()
	} else {
		kc.stop = stop
		k.mu.Unlock()
	}
	if sess.Mode() == capture.AlwaysOn {
		logger.Info("capture %s: kept running for the next attach (stopping it would re-enumerate the Mac's USB iOS devices)", udid)
	} else {
		logger.Info("capture %s: kept for the next attach while its stream runs", udid)
	}
	return true
}

// has reports whether a capture is kept for udid.
func (k *keptCaptures) has(udid string) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.m[udid] != nil
}

// HasKeptCapture reports whether a screen capture is kept running for the
// iPhone udid's next attach (daemon.Deps.KeptCapture).
func HasKeptCapture(udid string) bool { return iosKept.has(udid) }

// take hands udid's kept capture to an attach, or nil when there is none
// or it no longer captures (that one is closed).
func (k *keptCaptures) take(udid string) iosCaptureDevice {
	k.mu.Lock()
	kc := k.m[udid]
	delete(k.m, udid)
	stop := kc.finishLocked()
	k.mu.Unlock()
	if kc == nil {
		return nil
	}
	if stop != nil {
		stop()
	}
	if st, _ := kc.dev.Session().State(); st != capture.StateCapturing {
		kc.dev.Close()
		return nil
	}
	return kc.dev
}

// end forgets and closes kc unless take or end already had it (an attach
// that took it owns it).
func (k *keptCaptures) end(udid string, kc *keptCapture) {
	k.mu.Lock()
	if kc.done {
		k.mu.Unlock()
		return
	}
	if k.m[udid] == kc {
		delete(k.m, udid)
	}
	stop := kc.finishLocked()
	k.mu.Unlock()
	if stop != nil {
		stop()
	}
	kc.dev.Close()
}

// finishLocked marks kc (nil: none) taken or ended and returns its watch's
// cancel, nil when put has not set it yet (put cancels it then) or it was
// already returned. The caller holds keptCaptures.mu.
func (kc *keptCapture) finishLocked() func() {
	if kc == nil {
		return nil
	}
	stop := kc.stop
	kc.stop, kc.done = nil, true
	return stop
}

// startIOSCapture is CreateIOSDriver's step 0. It returns nil when the
// run does not capture (the driver then answers that capture is off).
func startIOSCapture(cfg *RunConfig, udid string, isSimulator bool) *iosCapture {
	if !cfg.ScreenCapture || isSimulator {
		return nil
	}
	c := &iosCapture{udid: udid, keep: cfg.KeepScreenCapture}
	if iosCaptureGOOS != "darwin" {
		c.err = &capture.Unavailable{Reason: capture.ReasonNotMacOS, Message: "iOS screen capture needs a macOS host"}
		return c
	}
	if dev := iosKept.take(udid); dev != nil {
		// Still capturing since the last detach: the device did not
		// re-enumerate, and nothing waits for it to be listed again.
		c.dev = dev
		logger.Info("capture %s: reusing the capture kept since the last detach", udid)
		printSetupSuccess("Screen capture already running (kept since the last detach)")
		return c
	}
	entry, onUSB, err := usbEntry(udid)
	if err != nil {
		c.err = &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "usbmuxd: " + err.Error()}
		return c
	}
	var values goios.GetAllValuesResponse
	var class, version string
	if onUSB {
		if values, err = iosGetValues(entry); err != nil {
			c.err = &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "lockdown: " + err.Error()}
			return c
		}
		class, version = values.Value.DeviceClass, values.Value.ProductVersion
	}
	if !onUSB || iosMajor(version) == 0 {
		if info, err := iosDevicectlInfo(udid); err != nil {
			logger.Info("capture %s: devicectl: %v", udid, err)
		} else {
			if iosMajor(version) == 0 {
				version = info.OSVersion
			}
			if class == "" {
				class = modelClass(info.Model)
			}
		}
	}
	if iosMajor(version) >= iosCoreDeviceMajor && (class == "iPhone" || class == "iPad") {
		printSetupStep("Starting screen capture...")
		dev := iosCoreDeviceOpen(udid)
		res := dev.Wait(context.Background())
		// The display stream is on demand: its source dials the device
		// again for each run, so a route that is not ready now is tried
		// again by the next stream or recording. The session is kept
		// either way, and QuickTime is never opened: its always-on capture
		// would be kept between leases, and stopping it re-enumerates the
		// Mac's USB iOS devices.
		c.dev = dev
		if res.Err == nil {
			logger.Info("capture %s: CoreDevice display stream (iOS %s)", udid, version)
			printSetupSuccess("Screen capture started (match: " + res.Match + ")")
			return c
		}
		logger.Warn("capture %s: CoreDevice route not ready (%s); the device attaches without a running capture, and the next stream tries the display stream again", udid, coreDeviceReason(res.Err))
		printSetupWarning("Screen capture not ready: " + coreDeviceReason(res.Err) + "; the next stream tries again")
		return c
	}
	if !onUSB {
		c.err = &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "not connected over USB"}
		logger.Info("capture %s: skipped, not connected over USB", udid)
		return c
	}
	switch class {
	case "iPhone", "iPad":
	default:
		c.err = &capture.Unavailable{Reason: capture.ReasonUnsupportedPlatform, Message: "screen capture supports iPhones and iPads, not " + class}
		logger.Info("capture %s: skipped, device class %q", udid, class)
		return c
	}

	printSetupStep("Starting screen capture...")
	c.dev = iosCaptureOpen(quicktime.Phone{UDID: udid, LockdownName: values.Value.DeviceName, Names: wdadriver.DevicectlNames})
	ctx := cfg.Context
	if ctx == nil {
		ctx = context.Background()
	}
	res := c.dev.Wait(ctx)
	if res.Err != nil {
		c.err = res.Err
		c.dev.Close()
		c.dev = nil
	}
	if res.Err != nil && ctx.Err() != nil {
		c.interrupted = errAttachInterrupted
		logger.Info("capture %s: the attach ended while its screen capture started: %v", udid, ctx.Err())
	} else if res.Err != nil {
		logger.Warn("capture %s: %v; the device attaches without screen capture", udid, res.Err)
		printSetupWarning("Screen capture unavailable: " + res.Err.Error())
	} else {
		printSetupSuccess("Screen capture started (match: " + res.Match + ")")
	}
	if res.Found {
		waitForRelisting(udid, res.At)
	}
	return c
}

// coreDeviceReason is why the CoreDevice route is not ready, without the
// Unavailable's prefixes.
func coreDeviceReason(err error) string {
	var u *capture.Unavailable
	if errors.As(err, &u) {
		return strings.TrimPrefix(u.Message, "CoreDevice: ")
	}
	return err.Error()
}

// iosMajor is an iOS version's major number, or 0 when it has none.
func iosMajor(version string) int {
	major, _, _ := strings.Cut(strings.TrimSpace(version), ".")
	n, err := strconv.Atoi(major)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

// modelClass is a product type's device class: "iPhone16,1" is an
// iPhone, "iPad14,3" an iPad.
func modelClass(model string) string {
	for _, class := range []string{"iPhone", "iPad"} {
		if strings.HasPrefix(model, class) {
			return class
		}
	}
	return model
}

// usbEntry finds the device's usbmux entry over USB.
func usbEntry(udid string) (goios.DeviceEntry, bool, error) {
	list, err := iosListDevices()
	if err != nil {
		return goios.DeviceEntry{}, false, err
	}
	for _, d := range list.DeviceList {
		if d.Properties.SerialNumber == udid && d.Properties.ConnectionType == "USB" {
			return d, true, nil
		}
	}
	return goios.DeviceEntry{}, false, nil
}

// waitForRelisting waits until usbmux lists the device again after the
// capture start re-enumerated it, and at least iosRelistSettle has passed
// since the status that said so, before anything opens a connection.
func waitForRelisting(udid string, at time.Time) {
	deadline := iosCaptureNow().Add(iosRelistTimeout)
	for {
		if _, ok, _ := usbEntry(udid); ok {
			break
		}
		if !iosCaptureNow().Before(deadline) {
			logger.Warn("capture %s: usbmuxd did not list the device again within %s", udid, iosRelistTimeout)
			break
		}
		iosCaptureWait(iosRelistPoll)
	}
	if rest := iosRelistSettle - iosCaptureNow().Sub(at); rest > 0 {
		iosCaptureWait(rest)
	}
}

// ended is why the attach stops after step 0, or nil.
func (c *iosCapture) ended() error {
	if c == nil {
		return nil
	}
	return c.interrupted
}

// session is the capture session, or nil.
func (c *iosCapture) session() *capture.Session {
	if c == nil || c.dev == nil {
		return nil
	}
	return c.dev.Session()
}

// close ends the device's capture session unless the driver kept it.
func (c *iosCapture) closeUnlessKept() {
	if c != nil && !c.kept {
		c.close()
	}
}

// close ends the device's capture session, or keeps it running for the
// next attach (keep).
func (c *iosCapture) close() {
	if c == nil || c.dev == nil {
		return
	}
	if c.keep && iosKept.put(c.udid, c.dev) {
		return
	}
	c.dev.Close()
}

// bind hands the capture to the WebDriverAgent driver and orders cleanup:
// WebDriverAgent first, then the capture session (stopping it can
// re-enumerate the device, and nothing is connected by then), which the
// driver lets go of first so a kept session holds nothing of it.
func (c *iosCapture) bind(driver core.Driver, cleanup func()) func() {
	if c == nil {
		return cleanup
	}
	wd, _ := core.Unwrap(driver).(*wdadriver.Driver)
	if wd != nil {
		wd.SetCapture(c.session(), c.err)
	}
	c.kept = true
	return func() {
		cleanup()
		if wd != nil {
			wd.SetCapture(nil, c.err)
		}
		c.close()
	}
}

// flowsRecord reports whether any flow can record: a startRecording step
// anywhere in its step trees (the steps, the inline commands of runFlow,
// repeat and retry, and the onFlowStart/onFlowComplete hooks), or a
// runFlow or retry that names a file, which is parsed only when it runs.
func flowsRecord(flows []flow.Flow) bool {
	for _, f := range flows {
		if stepsRecord(f.Steps) || stepsRecord(f.Config.OnFlowStart) || stepsRecord(f.Config.OnFlowComplete) {
			return true
		}
	}
	return false
}

func stepsRecord(steps []flow.Step) bool {
	for _, s := range steps {
		switch st := s.(type) {
		case *flow.StartRecordingStep:
			return true
		case *flow.RunFlowStep:
			if st.File != "" || st.ElseFile != "" || stepsRecord(st.Steps) || stepsRecord(st.ElseSteps) {
				return true
			}
		case *flow.RepeatStep:
			if stepsRecord(st.Steps) {
				return true
			}
		case *flow.RetryStep:
			if st.File != "" || stepsRecord(st.Steps) {
				return true
			}
		}
	}
	return false
}
