package cli

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/quicktime"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// captureLog records step 0's and the runner's calls in order.
type captureLog struct {
	mu    sync.Mutex
	calls []string
}

func (l *captureLog) add(s string) {
	l.mu.Lock()
	l.calls = append(l.calls, s)
	l.mu.Unlock()
}

func (l *captureLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.calls, " ")
}

func (l *captureLog) count(s string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, c := range l.calls {
		if c == s {
			n++
		}
	}
	return n
}

type fakeCaptureDevice struct {
	log  *captureLog
	res  quicktime.Result
	sess *capture.Session
}

func (d *fakeCaptureDevice) Session() *capture.Session { return d.sess }
func (d *fakeCaptureDevice) Wait(context.Context) quicktime.Result {
	d.log.add("wait")
	return d.res
}
func (d *fakeCaptureDevice) Close() { d.log.add("capture-close") }

// fakeCoreDevice is the CoreDevice route's capture.
type fakeCoreDevice struct {
	log  *captureLog
	res  capture.StartResult
	sess *capture.Session
}

func (d *fakeCoreDevice) Session() *capture.Session { return d.sess }
func (d *fakeCoreDevice) Wait(context.Context) capture.StartResult {
	d.log.add("cd-wait")
	return d.res
}
func (d *fakeCoreDevice) Close() { d.log.add("cd-close") }

// idleSource is an always-on source that runs until cancelled.
type idleSource struct{}

func (idleSource) Mode() capture.Mode { return capture.AlwaysOn }
func (idleSource) FPSControl() bool   { return false }
func (idleSource) Run(ctx context.Context, _ capture.Options, _ func(capture.Packet)) error {
	<-ctx.Done()
	return nil
}

type loggedRunner struct {
	log      *captureLog
	url      string
	buildErr error
	startErr error
}

func (r *loggedRunner) Build(context.Context) error {
	r.log.add("build")
	return r.buildErr
}
func (r *loggedRunner) Start(context.Context) error {
	r.log.add("start")
	return r.startErr
}
func (r *loggedRunner) Restart(context.Context) error {
	r.log.add("restart")
	return r.startErr
}
func (r *loggedRunner) Cleanup()                        { r.log.add("runner-cleanup") }
func (r *loggedRunner) Port() uint16                    { return 0 }
func (r *loggedRunner) BaseURL() string                 { return r.url }
func (r *loggedRunner) Devicectl() *wda.DevicectlLookup { return nil }
func (r *loggedRunner) IsTV() bool                      { return false }

// captureFixture wires CreateIOSDriver's seams for a physical "phone"
// (usbmux lists it over USB, lockdown says iPhone) and a fake capture.
type captureFixture struct {
	log        *captureLog
	runner     *loggedRunner
	dev        *fakeCaptureDevice
	entries    []goios.DeviceEntry
	relisted   int // ListDevices calls (after the first) that omit the device
	class      string
	version    string // lockdown's ProductVersion
	ctlInfo    wda.DevicectlDevice
	ctlErr     error
	cd         *fakeCoreDevice
	listErr    error
	valuesErr  error
	devInfoErr error
	sleeps     []time.Duration
	opened     []string
}

const capturePhone = "00008110-FIXTURE0000PHONE"

func newCaptureFixture(t *testing.T, simulators ...string) *captureFixture {
	t.Helper()
	f := &captureFixture{log: &captureLog{}, class: "iPhone", version: "26.6.1",
		ctlInfo: wda.DevicectlDevice{Model: "iPhone14,2", OSVersion: "26.6.1"}}
	f.entries = []goios.DeviceEntry{
		{Properties: goios.DeviceProperties{SerialNumber: capturePhone, ConnectionType: "Network"}},
		{Properties: goios.DeviceProperties{SerialNumber: capturePhone, ConnectionType: "USB"}},
	}
	sess := capture.NewSession(idleSource{})
	if err := sess.Start(capture.Options{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(sess.Close)
	f.dev = &fakeCaptureDevice{log: f.log, sess: sess, res: quicktime.Result{Found: true, At: time.Now(), Match: "name"}}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"value":{"sessionId":"s","capabilities":{},"width":390,"height":844},"sessionId":"s","status":0}`))
	}))
	t.Cleanup(server.Close)
	f.runner = &loggedRunner{log: f.log, url: server.URL}

	// xcrun: simctl lists only the given simulators; devicectl is absent.
	bin := t.TempDir()
	var devs []string
	for _, s := range simulators {
		devs = append(devs, fmt.Sprintf(`{"udid":%q,"name":"Sim","state":"Booted"}`, s))
	}
	json := `{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-26-1":[` + strings.Join(devs, ",") + `]}}`
	script := "#!/bin/sh\nif [ \"$1\" = simctl ]; then cat <<'JSON'\n" + json + "\nJSON\nexit 0; fi\nexit 1\n"
	if err := os.WriteFile(filepath.Join(bin, "xcrun"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	oldGOOS, oldList, oldValues, oldOpen := iosCaptureGOOS, iosListDevices, iosGetValues, iosCaptureOpen
	oldNow, oldWait, oldRunner, oldInfo := iosCaptureNow, iosCaptureWait, newIOSWDARunner, devicectlDeviceInfo
	oldCD, oldCtl := iosCoreDeviceOpen, iosDevicectlInfo
	oldInstalledRunner := newInstalledIOSWDARunner
	t.Cleanup(func() {
		iosCaptureGOOS, iosListDevices, iosGetValues, iosCaptureOpen = oldGOOS, oldList, oldValues, oldOpen
		iosCaptureNow, iosCaptureWait, newIOSWDARunner, devicectlDeviceInfo = oldNow, oldWait, oldRunner, oldInfo
		iosCoreDeviceOpen, iosDevicectlInfo = oldCD, oldCtl
		newInstalledIOSWDARunner = oldInstalledRunner
	})
	cdSess := capture.NewSession(idleSource{})
	t.Cleanup(cdSess.Close)
	f.cd = &fakeCoreDevice{log: f.log, sess: cdSess, res: capture.StartResult{At: time.Now(), Match: "coredevice"}}
	iosCoreDeviceOpen = func(udid string) iosCaptureDevice {
		f.log.add("cd-open")
		return f.cd
	}
	iosDevicectlInfo = func(udid string) (wda.DevicectlDevice, error) {
		f.log.add("ctl-info")
		return f.ctlInfo, f.ctlErr
	}
	iosCaptureGOOS = "darwin"
	clock := time.Now()
	iosCaptureNow = func() time.Time { return clock }
	iosCaptureWait = func(d time.Duration) {
		f.sleeps = append(f.sleeps, d)
		clock = clock.Add(d)
	}
	f.dev.res.At = clock
	lists := 0
	iosListDevices = func() (goios.DeviceList, error) {
		lists++
		if lists == 1 {
			f.log.add("list")
		} else {
			f.log.add("relist")
		}
		if f.listErr != nil {
			return goios.DeviceList{}, f.listErr
		}
		if lists > 1 && lists-1 <= f.relisted {
			return goios.DeviceList{}, nil
		}
		return goios.DeviceList{DeviceList: f.entries}, nil
	}
	iosGetValues = func(e goios.DeviceEntry) (goios.GetAllValuesResponse, error) {
		f.log.add("values")
		if e.Properties.ConnectionType != "USB" {
			t.Errorf("lockdown asked over %s", e.Properties.ConnectionType)
		}
		var v goios.GetAllValuesResponse
		v.Value.DeviceClass, v.Value.DeviceName, v.Value.ProductVersion = f.class, "iPhone13Pro", f.version
		return v, f.valuesErr
	}
	iosCaptureOpen = func(phone quicktime.Phone) iosCaptureDevice {
		f.log.add("open")
		f.opened = append(f.opened, phone.UDID+"/"+phone.LockdownName)
		if phone.Names == nil {
			t.Error("opened with no name lookup")
		}
		return f.dev
	}
	newIOSWDARunner = func(udid, team, bundle string) iosWDARunner { return f.runner }
	// Capture tests own a fake runner on either host-selected launcher path.
	newInstalledIOSWDARunner = func(udid, bundle string) iosWDARunner {
		return newIOSWDARunner(udid, "", bundle)
	}
	devicectlDeviceInfo = func(udid string) (wda.DevicectlDevice, error) {
		f.log.add("device-info")
		return wda.DevicectlDevice{Name: "iPhone13Pro", OSVersion: "26.6.1"}, f.devInfoErr
	}
	return f
}

func captureCfg(udid string) *RunConfig {
	return &RunConfig{Devices: []string{udid}, ScreenCapture: true, NoAppInstall: true, NoDriverInstall: true, NoFlutterFallback: true}
}

// U41: step 0 runs before install and WebDriverAgent, waits for usbmux to
// list the re-enumerated device, and cleanup ends WDA before the capture.
func TestIOSCapture_StepZeroOrder(t *testing.T) {
	f := newCaptureFixture(t)
	f.relisted = 2
	f.dev.res.Match = "serial"
	logPath := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(logPath); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	driver, cleanup, err := CreateIOSDriver(captureCfg(capturePhone))
	if err != nil {
		t.Fatal(err)
	}
	// The quicktime Host logs "capturing (match: …)"; step 0 must not log it again.
	if b, _ := os.ReadFile(logPath); strings.Contains(string(b), "capturing (match:") {
		t.Fatalf("step 0 logged the capturing status:\n%s", b)
	}
	if got, want := f.log.String(), "list values open wait relist relist relist build start device-info"; got != want {
		t.Fatalf("order:\n got %s\nwant %s", got, want)
	}
	if len(f.opened) != 1 || f.opened[0] != capturePhone+"/iPhone13Pro" {
		t.Fatalf("opened %v", f.opened)
	}
	// Two 250 ms polls, then the rest of the 1.5 s since the status.
	if len(f.sleeps) != 3 || f.sleeps[0] != iosRelistPoll || f.sleeps[2] != iosRelistSettle-2*iosRelistPoll {
		t.Fatalf("sleeps %v", f.sleeps)
	}
	s, err := core.Unwrap(driver).(core.Capturer).Capture()
	if err != nil || s != f.dev.sess {
		t.Fatalf("Capture: %v %v", s, err)
	}
	cleanup()
	if got := f.log.String(); !strings.HasSuffix(got, "runner-cleanup capture-close") {
		t.Fatalf("cleanup order: %s", got)
	}
}

// U41: an attach that fails after step 0 closes the capture session (after
// what it started) before returning.
func TestIOSCapture_FailedAttachClosesCapture(t *testing.T) {
	cases := []struct {
		name  string
		setup func(*captureFixture, *RunConfig)
		tail  string
	}{
		{"install", func(_ *captureFixture, c *RunConfig) {
			c.NoAppInstall, c.AppFile = false, "/nonexistent/App.app"
		}, "wait capture-close"},
		{"setup", func(_ *captureFixture, c *RunConfig) {
			c.NoDriverInstall = false
		}, "wait capture-close"},
		{"build", func(f *captureFixture, _ *RunConfig) { f.runner.buildErr = errors.New("xcodebuild") }, "build capture-close"},
		{"start", func(f *captureFixture, _ *RunConfig) { f.runner.startErr = errors.New("no WDA") }, "start runner-cleanup capture-close"},
		{"device info", func(f *captureFixture, _ *RunConfig) { f.devInfoErr = errors.New("locked") }, "device-info runner-cleanup capture-close"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "setup" {
				t.Setenv("MAESTRO_RUNNER_HOME", t.TempDir())
				config.ResetHome()
				t.Cleanup(config.ResetHome)
			}
			f := newCaptureFixture(t)
			f.dev.res.Found = false
			cfg := captureCfg(capturePhone)
			tc.setup(f, cfg)
			_, cleanup, err := CreateIOSDriver(cfg)
			if tc.name == "setup" && runtime.GOOS == "linux" {
				// Linux auto uses the installed runner and must not require
				// Xcode sources, even with NoDriverInstall false.
				if err != nil {
					t.Fatal(err)
				}
				cleanup()
				if f.log.count("build") != 1 || f.log.count("start") != 1 || f.log.count("capture-close") != 1 {
					t.Fatalf("installed setup/cleanup: %s", f.log.String())
				}
				return
			}
			if err == nil {
				cleanup()
				t.Fatal("attach succeeded")
			}
			if got := f.log.String(); !strings.HasSuffix(got, tc.tail) || f.log.count("capture-close") != 1 {
				t.Fatalf("calls %s, want ending %q", got, tc.tail)
			}
		})
	}
}

// U42: a failed capture still starts WebDriverAgent, and the driver says
// why it has no capture; a failure before device-found skips the
// re-listing wait.
func TestIOSCapture_FailureStillStartsWDA(t *testing.T) {
	f := newCaptureFixture(t)
	f.dev.res = quicktime.Result{Err: &capture.Unavailable{Reason: capture.ReasonCameraPermission, Message: "denied"}}
	driver, cleanup, err := CreateIOSDriver(captureCfg(capturePhone))
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	if got := f.log.String(); got != "list values open wait capture-close build start device-info" {
		t.Fatalf("calls %s", got)
	}
	if _, err := driver.(core.Capturer).Capture(); capture.ReasonOf(err, "") != capture.ReasonCameraPermission {
		t.Fatalf("Capture: %v", err)
	}

	// After device-found, and after a learning run that proved nothing, the
	// device re-enumerated: the wait applies.
	for _, reason := range []string{capture.ReasonHelperFailed, capture.ReasonNoCaptureDevice} {
		g := newCaptureFixture(t)
		g.relisted = 1
		g.dev.res = quicktime.Result{Found: true, At: iosCaptureNow(), Err: &capture.Unavailable{Reason: reason}}
		_, cleanup2, err := CreateIOSDriver(captureCfg(capturePhone))
		if err != nil {
			t.Fatal(err)
		}
		cleanup2()
		if got := g.log.String(); !strings.HasPrefix(got, "list values open wait capture-close relist relist build") {
			t.Fatalf("%s: calls %s", reason, got)
		}
		if g.log.count("capture-close") != 1 {
			t.Fatalf("closed %d times", g.log.count("capture-close"))
		}
	}
}

// U42: the cases that never start capture, and what Capture answers.
func TestIOSCapture_Skipped(t *testing.T) {
	cases := []struct {
		name   string
		udid   string
		sim    bool
		setup  func(*captureFixture, *RunConfig)
		calls  string
		reason string
	}{
		{name: "capture off", udid: capturePhone, setup: func(_ *captureFixture, c *RunConfig) { c.ScreenCapture = false },
			calls: "build start device-info", reason: capture.ReasonUnsupportedPlatform},
		{name: "simulator", udid: "SIM-1", sim: true, calls: "build start", reason: capture.ReasonSimulator},
		{name: "not macOS", udid: capturePhone, setup: func(*captureFixture, *RunConfig) { iosCaptureGOOS = "linux" },
			calls: "build start device-info", reason: capture.ReasonNotMacOS},
		{name: "not listed", udid: capturePhone, setup: func(f *captureFixture, _ *RunConfig) { f.entries = nil },
			calls: "list ctl-info build start device-info", reason: capture.ReasonNoCaptureDevice},
		{name: "network only", udid: capturePhone, setup: func(f *captureFixture, _ *RunConfig) { f.entries = f.entries[:1] },
			calls: "list ctl-info build start device-info", reason: capture.ReasonNoCaptureDevice},
		{name: "usbmuxd down", udid: capturePhone, setup: func(f *captureFixture, _ *RunConfig) { f.listErr = errors.New("no usbmuxd") },
			calls: "list build start device-info", reason: capture.ReasonNoCaptureDevice},
		{name: "lockdown", udid: capturePhone, setup: func(f *captureFixture, _ *RunConfig) { f.valuesErr = errors.New("pairing") },
			calls: "list values build start device-info", reason: capture.ReasonNoCaptureDevice},
		{name: "Apple TV", udid: capturePhone, setup: func(f *captureFixture, _ *RunConfig) { f.class = "AppleTV" },
			calls: "list values build start device-info", reason: capture.ReasonUnsupportedPlatform},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var f *captureFixture
			if tc.sim {
				f = newCaptureFixture(t, tc.udid)
			} else {
				f = newCaptureFixture(t)
			}
			cfg := captureCfg(tc.udid)
			if tc.setup != nil {
				tc.setup(f, cfg)
			}
			driver, cleanup, err := CreateIOSDriver(cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer cleanup()
			if got := f.log.String(); got != tc.calls {
				t.Fatalf("calls %q, want %q", got, tc.calls)
			}
			if _, err := core.Unwrap(driver).(core.Capturer).Capture(); capture.ReasonOf(err, "") != tc.reason {
				t.Fatalf("Capture: %v, want %s", err, tc.reason)
			}
		})
	}
}

// waitingCapture is a capture whose Wait blocks until its context ends, as
// one that is still searching for its phone does.
type waitingCapture struct {
	*fakeCaptureDevice
	waiting chan struct{}
	found   bool
}

func (d *waitingCapture) Wait(ctx context.Context) quicktime.Result {
	d.log.add("wait")
	close(d.waiting)
	<-ctx.Done()
	return quicktime.Result{Found: d.found, At: iosCaptureNow(), Err: &capture.Unavailable{Reason: capture.ReasonHelperFailed, Message: ctx.Err().Error()}}
}

// U2, U6c: daemonNewDriver gives the capture start its context. When that
// ends there, also while the open queues for the USB gate, the device is
// closed and the attach answers INTERRUPTED: no app is installed and
// WebDriverAgent does not start. A phone that may have been re-enumerated is
// still waited for first. The next attach of the phone opens it again.
func TestIOSCapture_AttachEndsDuringStart(t *testing.T) {
	for _, tc := range []struct {
		found bool
		calls string
	}{
		{false, "list values open wait capture-close"},
		{true, "list values open wait capture-close relist"},
	} {
		f := newCaptureFixture(t)
		dev := &waitingCapture{fakeCaptureDevice: f.dev, waiting: make(chan struct{}), found: tc.found}
		iosCaptureOpen = func(quicktime.Phone) iosCaptureDevice {
			f.log.add("open")
			return dev
		}
		ctx, cancel := context.WithCancel(context.Background())
		go func() {
			<-dev.waiting
			cancel()
		}()
		driver, _, cleanup, err := daemonNewDriver(ctx, capturePhone, daemon.AttachConfig{Platform: "ios", AppFile: "/nonexistent/App.app"})
		var de *daemon.Error
		if !errors.As(err, &de) || de.Code != daemon.CodeInterrupted || driver != nil || cleanup != nil {
			t.Fatalf("found %v: driver %v, err %v", tc.found, driver, err)
		}
		if got := f.log.String(); got != tc.calls {
			t.Fatalf("found %v: calls %q, want %q", tc.found, got, tc.calls)
		}

		iosCaptureOpen = func(quicktime.Phone) iosCaptureDevice {
			f.log.add("open")
			return f.dev
		}
		_, _, cleanup, err = daemonNewDriver(context.Background(), capturePhone, daemon.AttachConfig{Platform: "ios", NoDriverInstall: true})
		if err != nil {
			t.Fatalf("found %v: the next attach: %v", tc.found, err)
		}
		if f.log.count("open") != 2 || f.log.count("start") != 1 {
			t.Fatalf("found %v: the next attach: calls %s", tc.found, f.log)
		}
		cleanup()
		iosKept.mu.Lock()
		kept := iosKept.m[capturePhone]
		iosKept.mu.Unlock()
		if kept != nil {
			iosKept.end(capturePhone, kept)
		}
	}
}

// U2: a capture that fails on its own does not end the attach, and neither
// does a context that ends after the capture started.
func TestIOSCapture_ContextEndsAfterStart(t *testing.T) {
	f := newCaptureFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	iosCaptureOpen = func(quicktime.Phone) iosCaptureDevice {
		cancel()
		return f.dev
	}
	cfg := captureCfg(capturePhone)
	cfg.Context = ctx
	_, cleanup, err := CreateIOSDriver(cfg)
	if err != nil {
		t.Fatal(err)
	}
	cleanup()
	if f.log.count("start") != 1 {
		t.Fatalf("calls %s", f.log)
	}
}

// The relisting wait gives up after its timeout.
func TestIOSCapture_RelistTimeout(t *testing.T) {
	f := newCaptureFixture(t)
	f.relisted = 1000
	if _, cleanup, err := CreateIOSDriver(captureCfg(capturePhone)); err != nil {
		t.Fatal(err)
	} else {
		cleanup()
	}
	if n := f.log.count("relist"); n != int(iosRelistTimeout/iosRelistPoll)+1 {
		t.Fatalf("relisted %d times", n)
	}
}

func parseTestFlow(t *testing.T, yaml string) flow.Flow {
	t.Helper()
	p := filepath.Join(t.TempDir(), "flow.yaml")
	if err := os.WriteFile(p, []byte(yaml), 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := flow.ParseFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return *f
}

// U42: `maestro-d test` captures only when a flow can record.
func TestFlowsRecord(t *testing.T) {
	head := "appId: x\n---\n"
	cases := map[string]bool{
		"- launchApp\n- tapOn: OK\n":                                                 false,
		"- runFlow:\n    commands:\n      - tapOn: OK\n":                             false,
		"- repeat:\n    times: 2\n    commands:\n      - tapOn: OK\n":                false,
		"- startRecording: clip\n":                                                   true,
		"- repeat:\n    times: 2\n    commands:\n      - startRecording: clip\n":     true,
		"- runFlow:\n    commands:\n      - startRecording: clip\n":                  true,
		"- runFlow: other.yaml\n":                                                    true,
		"- retry:\n    maxRetries: 1\n    commands:\n      - startRecording: clip\n": true,
		"- retry:\n    maxRetries: 1\n    file: other.yaml\n":                        true,
		"- runFlow:\n    when:\n      visible: x\n    commands:\n      - tapOn: OK\n    else:\n      - startRecording: clip\n": true,
	}
	for body, want := range cases {
		if got := flowsRecord([]flow.Flow{parseTestFlow(t, head+body)}); got != want {
			t.Errorf("%q: %v, want %v", body, got, want)
		}
	}
	hook := parseTestFlow(t, "appId: x\nonFlowStart:\n  - startRecording: clip\n---\n- tapOn: OK\n")
	done := parseTestFlow(t, "appId: x\nonFlowComplete:\n  - startRecording: clip\n---\n- tapOn: OK\n")
	plain := parseTestFlow(t, head+"- tapOn: OK\n")
	if !flowsRecord([]flow.Flow{plain, hook}) || !flowsRecord([]flow.Flow{done}) || flowsRecord([]flow.Flow{plain}) || flowsRecord(nil) {
		t.Fatal("hooks")
	}
}

// attachLogged attaches capturePhone with f's seams and a daemon log, and
// returns the driver's capture answer, the calls and the log.
func attachLogged(t *testing.T, f *captureFixture) (*capture.Session, error, string, string) {
	t.Helper()
	logPath := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(logPath); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	driver, cleanup, err := CreateIOSDriver(captureCfg(capturePhone))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(cleanup)
	sess, cerr := core.Unwrap(driver).(core.Capturer).Capture()
	b, _ := os.ReadFile(logPath)
	return sess, cerr, f.log.String(), string(b)
}

// iOS 27 or later on USB takes the CoreDevice display stream: QuickTime is
// never opened and nothing waits for the device to be listed again.
func TestIOSCapture_CoreDeviceOnUSB(t *testing.T) {
	for _, v := range []string{"27.0", "27.3", "28.1.2"} {
		f := newCaptureFixture(t)
		f.version = v
		sess, err, calls, log := attachLogged(t, f)
		if err != nil || sess != f.cd.sess {
			t.Fatalf("%s: Capture %v %v", v, sess, err)
		}
		if calls != "list values cd-open cd-wait build start device-info" {
			t.Fatalf("%s: calls %s", v, calls)
		}
		if !strings.Contains(log, "capture "+capturePhone+": CoreDevice display stream (iOS "+v+")") {
			t.Fatalf("%s: log\n%s", v, log)
		}
	}
}

// Below 27, QuickTime as before, with no devicectl call.
func TestIOSCapture_QuickTimeBelow27(t *testing.T) {
	for _, v := range []string{"26.6.1", "17.5"} {
		f := newCaptureFixture(t)
		f.version = v
		sess, err, calls, _ := attachLogged(t, f)
		if err != nil || sess != f.dev.sess || !strings.HasPrefix(calls, "list values open wait relist") || strings.Contains(calls, "cd-") || strings.Contains(calls, "ctl-info") {
			t.Fatalf("%s: %v %v, calls %s", v, sess, err, calls)
		}
	}
}

// No version from lockdown: devicectl's decides; with none, QuickTime.
func TestIOSCapture_VersionFromDevicectl(t *testing.T) {
	for _, tc := range []struct {
		lockdown string
		ctl      string
		ctlErr   error
		cd       bool
	}{
		{"", "27.1", nil, true},
		{"iOS", "27.0.1", nil, true},
		{"", "26.4", nil, false},
		{"", "", errors.New("devicectl timed out after 10s"), false},
	} {
		f := newCaptureFixture(t)
		f.version, f.ctlInfo.OSVersion, f.ctlErr = tc.lockdown, tc.ctl, tc.ctlErr
		_, err, calls, _ := attachLogged(t, f)
		want := "list values ctl-info open wait"
		if tc.cd {
			want = "list values ctl-info cd-open cd-wait build"
		}
		if err != nil || !strings.HasPrefix(calls, want) {
			t.Fatalf("%+v: %v, calls %s", tc, err, calls)
		}
	}
}

// A device on iOS 27 or later whose CoreDevice route is not ready at the
// attach (no tunnel, a service that refuses) attaches with its on-demand
// CoreDevice session and no running capture: QuickTime is never opened,
// and the log and the attach's output say why.
func TestIOSCapture_CoreDeviceNotReadyOnUSB(t *testing.T) {
	for _, reason := range []string{"CoreDevice: no CoreDevice tunnel to " + capturePhone + ": remoted holds no tunnel connection", "CoreDevice: the device does not offer the primary display's stream"} {
		f := newCaptureFixture(t)
		f.version = "27.0"
		f.cd.res = capture.StartResult{At: time.Now(), Err: &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: reason}}
		var sess *capture.Session
		var err error
		var calls, log string
		out, _ := captureOutput(t, func() { sess, err, calls, log = attachLogged(t, f) })
		if err != nil || sess != f.cd.sess {
			t.Fatalf("Capture %v %v", sess, err)
		}
		if calls != "list values cd-open cd-wait build start device-info" {
			t.Fatalf("calls %s", calls)
		}
		why := strings.TrimPrefix(reason, "CoreDevice: ")
		if !strings.Contains(log, "CoreDevice route not ready ("+why+"); the device attaches without a running capture") || strings.Contains(log, "QuickTime") {
			t.Fatalf("log\n%s", log)
		}
		if n := strings.Count(out, "Starting screen capture"); n != 1 || !strings.Contains(out, "Screen capture not ready: "+why) {
			t.Fatalf("output:\n%s", out)
		}
	}
}

// The first stream after an attach whose CoreDevice route was not ready
// tries the display stream again, and so does each one after a failure:
// the device is never moved to QuickTime.
func TestIOSCapture_CoreDeviceNotReadyRetriedByNextStream(t *testing.T) {
	f := newCaptureFixture(t)
	f.version = "27.3"
	f.cd.res = capture.StartResult{At: time.Now(), Err: &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "CoreDevice: no answer from the device's display service within 10s"}}
	src := &retrySource{failures: 1}
	f.cd.sess = capture.NewSession(src)
	t.Cleanup(f.cd.sess.Close)
	sess, err, _, _ := attachLogged(t, f)
	if err != nil || sess != f.cd.sess {
		t.Fatalf("Capture %v %v", sess, err)
	}
	sub, err := sess.Subscribe(capture.Options{})
	if err != nil {
		t.Fatal(err)
	}
	for range sub.Packets() {
	}
	if capture.ReasonOf(sub.Err(), "") != capture.ReasonCaptureLost {
		t.Fatalf("first stream: %v", sub.Err())
	}
	sub, err = sess.Subscribe(capture.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Close()
	waitState(t, sess, capture.StateCapturing)
	for deadline := time.Now().Add(2 * time.Second); src.count() < 2 && time.Now().Before(deadline); {
		time.Sleep(5 * time.Millisecond)
	}
	if st, _ := sess.State(); src.count() != 2 || st != capture.StateCapturing || f.log.count("open") != 0 {
		t.Fatalf("runs %d, state %v, calls %s", src.count(), st, f.log)
	}
}

// retrySource is an on-demand source whose first runs fail, as a display
// service that does not answer yet; later runs capture until cancelled.
type retrySource struct {
	mu       sync.Mutex
	failures int
	runs     int
}

func (*retrySource) Mode() capture.Mode { return capture.OnDemand }
func (*retrySource) FPSControl() bool   { return false }
func (s *retrySource) Run(ctx context.Context, _ capture.Options, _ func(capture.Packet)) error {
	s.mu.Lock()
	s.runs++
	fail := s.runs <= s.failures
	s.mu.Unlock()
	if fail {
		return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "no CoreDevice tunnel"}
	}
	<-ctx.Done()
	return nil
}

func (s *retrySource) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.runs
}

// A device on the network only takes CoreDevice, ready or not (a route not
// ready is tried again by the next stream), never QuickTime. Below 27 it is
// not on USB, as before.
func TestIOSCapture_NetworkOnly(t *testing.T) {
	f := newCaptureFixture(t)
	f.entries = f.entries[:1]
	f.ctlInfo = wda.DevicectlDevice{Model: "iPhone16,1", OSVersion: "27.0"}
	sess, err, calls, _ := attachLogged(t, f)
	if err != nil || sess != f.cd.sess || calls != "list ctl-info cd-open cd-wait build start device-info" {
		t.Fatalf("ready: %v %v, calls %s", sess, err, calls)
	}

	g := newCaptureFixture(t)
	g.entries = g.entries[:1]
	g.ctlInfo = wda.DevicectlDevice{Model: "iPad14,3", OSVersion: "27.2"}
	g.cd.res = capture.StartResult{At: time.Now(), Err: &capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "CoreDevice: no answer from the device's display service within 10s"}}
	sess, err, calls, _ = attachLogged(t, g)
	if err != nil || sess != g.cd.sess {
		t.Fatalf("not ready: %v %v", sess, err)
	}
	if calls != "list ctl-info cd-open cd-wait build start device-info" {
		t.Fatalf("not ready: calls %s", calls)
	}

	h := newCaptureFixture(t)
	h.entries = h.entries[:1]
	_, err, calls, _ = attachLogged(t, h)
	if capture.ReasonOf(err, "") != capture.ReasonNoCaptureDevice || !strings.Contains(err.Error(), "not connected over USB") || strings.Contains(calls, "cd-") {
		t.Fatalf("iOS 26: %v, calls %s", err, calls)
	}

	// An Apple TV on the network is not an iPhone or iPad.
	k := newCaptureFixture(t)
	k.entries = k.entries[:1]
	k.ctlInfo = wda.DevicectlDevice{Model: "AppleTV14,1", OSVersion: "27.0"}
	if _, _, calls, _ := attachLogged(t, k); strings.Contains(calls, "cd-") {
		t.Fatalf("Apple TV: calls %s", calls)
	}
}

// An Apple TV on iOS 27 over USB stays unsupported.
func TestIOSCapture_AppleTV27(t *testing.T) {
	f := newCaptureFixture(t)
	f.class, f.version = "AppleTV", "27.0"
	_, err, calls, _ := attachLogged(t, f)
	if capture.ReasonOf(err, "") != capture.ReasonUnsupportedPlatform || strings.Contains(calls, "cd-") {
		t.Fatalf("%v, calls %s", err, calls)
	}
}

// A CoreDevice capture lost after the attach never turns to QuickTime:
// that would re-enumerate the device under WebDriverAgent.
func TestIOSCapture_CoreDeviceLostStaysCoreDevice(t *testing.T) {
	f := newCaptureFixture(t)
	f.version = "27.0"
	lost := capture.NewSession(lostSource{})
	t.Cleanup(lost.Close)
	f.cd.sess = lost
	sess, err, _, _ := attachLogged(t, f)
	if err != nil || sess != lost {
		t.Fatalf("Capture %v %v", sess, err)
	}
	sub, err := sess.Subscribe(capture.Options{})
	if err != nil {
		t.Fatal(err)
	}
	for range sub.Packets() {
	}
	if st, _ := sess.State(); st != capture.StateLost && st != capture.StateUnavailable {
		t.Fatalf("state %v", st)
	}
	if f.log.count("open") != 0 {
		t.Fatalf("QuickTime opened: %s", f.log.String())
	}
}

// lostSource is an on-demand source whose run ends at once, lost.
type lostSource struct{}

func (lostSource) Mode() capture.Mode { return capture.OnDemand }
func (lostSource) FPSControl() bool   { return false }
func (lostSource) Run(context.Context, capture.Options, func(capture.Packet)) error {
	return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "the device sent nothing for 20s"}
}

func TestCoreDeviceReason(t *testing.T) {
	if got := coreDeviceReason(&capture.Unavailable{Reason: capture.ReasonNoCaptureDevice, Message: "CoreDevice: closed"}); got != "closed" {
		t.Errorf("unavailable: %q", got)
	}
	if got := coreDeviceReason(errors.New("plain")); got != "plain" {
		t.Errorf("plain: %q", got)
	}
}

func TestIOSMajorAndModelClass(t *testing.T) {
	for v, want := range map[string]int{"27.0": 27, " 27.3.1 ": 27, "9": 9, "": 0, "iOS": 0, "-1.0": 0} {
		if got := iosMajor(v); got != want {
			t.Errorf("iosMajor(%q) = %d", v, got)
		}
	}
	for m, want := range map[string]string{"iPhone16,1": "iPhone", "iPad14,3": "iPad", "AppleTV14,1": "AppleTV14,1", "": ""} {
		if got := modelClass(m); got != want {
			t.Errorf("modelClass(%q) = %q", m, got)
		}
	}
}

// HasKeptCapture reports a capturing session put for the next attach, and
// nothing once an attach takes it or it ends.
func TestHasKeptCapture(t *testing.T) {
	const udid = "00008110-KEPTCAPTURE00001"
	sess := capture.NewSession(idleSource{})
	if err := sess.Start(capture.Options{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(sess.Close)
	waitState(t, sess, capture.StateCapturing)
	log := &captureLog{}
	dev := &fakeCaptureDevice{log: log, sess: sess}
	if HasKeptCapture(udid) {
		t.Fatal("kept before put")
	}
	if !iosKept.put(udid, dev) || !HasKeptCapture(udid) {
		t.Fatal("not kept after put")
	}
	if got := iosKept.take(udid); got != dev || HasKeptCapture(udid) {
		t.Fatalf("take: %v, still kept %t", got, HasKeptCapture(udid))
	}
	if !iosKept.put(udid, dev) {
		t.Fatal("not kept after the second put")
	}
	iosKept.mu.Lock()
	kc := iosKept.m[udid]
	iosKept.mu.Unlock()
	iosKept.end(udid, kc)
	if HasKeptCapture(udid) || log.count("capture-close") != 1 {
		t.Fatalf("after end: kept %t, calls %s", HasKeptCapture(udid), log)
	}
}
