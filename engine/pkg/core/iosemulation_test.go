package core

// maestro-d: IOSEmulation against a fake simulator and a fake iPhone that
// keep the settings simctl and devicectl read and write.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// fakeIOS is one device behind xcrun.
type fakeIOS struct {
	mu       sync.Mutex
	motion   string // a simulator's default: "", "0" or "1"
	contrast bool
	style    string
	log      []string

	fail  func(cmd string) (string, bool) // the output of a call that fails
	info  func() string                   // devicectl's record, when not the device's own
	on    string                          // the call that blocks
	block chan struct{}
	hit   chan struct{}
	ctx   context.Context // the last call's
}

func newFakeIOS(t *testing.T) *fakeIOS {
	f := &fakeIOS{motion: "0", style: "light"}
	sim, phone := RunXcrunContext, RunDevicectlJSON
	RunXcrunContext = func(ctx context.Context, args ...string) ([]byte, error) {
		out, err := f.call(ctx, args)
		return []byte(out), err
	}
	RunDevicectlJSON = func(ctx context.Context, _ time.Duration, args ...string) ([]byte, error) {
		out, err := f.call(ctx, append([]string{"devicectl"}, args...))
		if err != nil {
			return nil, fmt.Errorf("devicectl: %w: %s", err, out)
		}
		return []byte(out), nil
	}
	t.Cleanup(func() { RunXcrunContext, RunDevicectlJSON = sim, phone })
	return f
}

func (f *fakeIOS) call(ctx context.Context, w []string) (string, error) {
	cmd := strings.Join(w, " ")
	f.mu.Lock()
	f.log = append(f.log, cmd)
	f.ctx = ctx
	blocked := f.block != nil && strings.Contains(cmd, f.on)
	f.mu.Unlock()
	if blocked {
		f.hit <- struct{}{}
		<-f.block
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if f.fail != nil {
		if out, ok := f.fail(cmd); ok {
			return out, errors.New("exit status 1")
		}
	}
	switch {
	case strings.HasPrefix(cmd, "simctl spawn U defaults read"):
		if f.motion == "" {
			return "The domain/default pair of (com.apple.Accessibility, ReduceMotionEnabled) does not exist", errors.New("exit status 1")
		}
		return f.motion + "\n", nil
	case strings.HasPrefix(cmd, "simctl spawn U defaults write"):
		f.motion = map[string]string{"true": "1", "false": "0"}[w[len(w)-1]]
	case strings.HasPrefix(cmd, "simctl spawn U defaults delete"):
		if f.motion == "" {
			return "Domain (com.apple.Accessibility) not found.", errors.New("exit status 1")
		}
		f.motion = ""
	case strings.HasPrefix(cmd, "simctl spawn U notifyutil"):
	case strings.HasPrefix(cmd, "simctl ui U increase_contrast"):
		if len(w) == 4 {
			return map[bool]string{true: "enabled\n", false: "disabled\n"}[f.contrast], nil
		}
		f.contrast = w[4] == "enabled"
	case strings.HasPrefix(cmd, "simctl ui U appearance"):
		if len(w) == 4 {
			return f.style + "\n", nil
		}
		f.style = w[4]
	case strings.HasPrefix(cmd, "devicectl device settings appearance --device U"):
		for i := 6; i < len(w); i += 2 {
			switch w[i] {
			case "--mode":
				f.style = w[i+1]
			case "--increase-contrast":
				f.contrast = w[i+1] == "on"
			case "--reduce-motion":
				f.motion = map[string]string{"on": "1", "off": "0"}[w[i+1]]
			}
		}
		return `{"result":{}}`, nil
	case cmd == "devicectl device info appearance --device U":
		if f.info != nil {
			return f.info(), nil
		}
		record, _ := json.Marshal(map[string]any{"result": map[string]any{
			"reduceMotion": map[string]any{"enabled": f.motion == "1"}, "increaseContrast": f.contrast, "userInterfaceStyle": f.style}})
		return string(record), nil
	default:
		return "unknown command", errors.New("exit status 64")
	}
	return "", nil
}

func (f *fakeIOS) snapshot() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return fmt.Sprintf("motion=%s contrast=%t %s", f.motion, f.contrast, f.style)
}

// taken are the calls since the last time.
func (f *fakeIOS) taken() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	log := f.log
	f.log = nil
	return log
}

func iosEmulation(d IOSEmulationDevice) *IOSEmulation {
	return &IOSEmulation{EmulationDevice: func() IOSEmulationDevice { d.UDID = "U"; return d }}
}

func iosFeatures(motion, contrast, scheme string) flow.DeviceEmulation {
	m := map[string]string{}
	for k, v := range map[string]string{flow.FeatureReducedMotion: motion, flow.FeatureContrast: contrast, flow.FeatureColorScheme: scheme} {
		if v != "" {
			m[k] = v
		}
	}
	return flow.DeviceEmulation{MediaFeatures: m}
}

var iosAll = iosFeatures("reduce", "more", "dark")

var iosDevices = map[string]IOSEmulationDevice{"simulator": {Simulator: true}, "phone": {}}

func wantCalls(t *testing.T, f *fakeIOS, want ...string) {
	t.Helper()
	if got := f.taken(); !slices.Equal(got, want) {
		t.Errorf("calls:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestIOSEmulation_SimulatorCommands(t *testing.T) {
	f := newFakeIOS(t)
	e := iosEmulation(iosDevices["simulator"])
	mustPass(t, e.SetDeviceEmulation(iosAll, ""))
	notify := "simctl spawn U notifyutil -p com.apple.accessibility.cache.reduce.motion -p com.apple.accessibility.reduce.motion.status"
	wantCalls(t, f,
		"simctl spawn U defaults read com.apple.Accessibility ReduceMotionEnabled",
		"simctl ui U increase_contrast",
		"simctl ui U appearance",
		"simctl spawn U defaults write com.apple.Accessibility ReduceMotionEnabled -bool true",
		notify,
		"simctl ui U increase_contrast enabled",
		"simctl ui U appearance dark")
	// The other values, with the start already known.
	mustPass(t, e.SetDeviceEmulation(iosFeatures("no-preference", "no-preference", "light"), ""))
	wantCalls(t, f,
		"simctl spawn U defaults write com.apple.Accessibility ReduceMotionEnabled -bool false",
		notify,
		"simctl ui U increase_contrast disabled",
		"simctl ui U appearance light")
}

func TestIOSEmulation_PhoneTakesOneCommand(t *testing.T) {
	f := newFakeIOS(t)
	f.style = "dark"
	e := iosEmulation(iosDevices["phone"])
	read := "devicectl device info appearance --device U"
	write := "devicectl device settings appearance --device U "
	mustPass(t, e.SetDeviceEmulation(iosFeatures("reduce", "more", "light"), ""))
	wantCalls(t, f, read, write+"--reduce-motion on --increase-contrast on --mode light")
	mustPass(t, e.ResetDeviceEmulation([]string{flow.FeatureContrast, flow.EmulationTimezone}))
	wantCalls(t, f, write+"--increase-contrast off")
	if err := e.EndDeviceEmulation(context.Background()); err != nil {
		t.Fatal(err)
	}
	wantCalls(t, f, write+"--reduce-motion off --mode dark")
}

func TestIOSEmulation_ResetAndEndRestore(t *testing.T) {
	for name, device := range iosDevices {
		for _, motion := range []string{"0", "1", ""} {
			if motion == "" && !device.Simulator {
				continue
			}
			f := newFakeIOS(t)
			f.motion, f.contrast = motion, true
			first := f.snapshot()
			e := iosEmulation(device)
			mustPass(t, e.SetDeviceEmulation(iosFeatures("reduce", "no-preference", "dark"), ""))
			mustPass(t, e.ResetDeviceEmulation([]string{flow.FeatureColorScheme}))
			if got := e.DeviceEmulation().String(); strings.Contains(got, "scheme") || !strings.Contains(got, "reduce") {
				t.Errorf("%s: state %s", name, got)
			}
			mustPass(t, e.ResetDeviceEmulation([]string{flow.EmulationMediaFeatures}))
			if f.snapshot() != first || !e.DeviceEmulation().IsZero() {
				t.Errorf("%s: reset left %s, state %s", name, f.snapshot(), e.DeviceEmulation())
			}
			f.taken()
			mustPass(t, e.ResetDeviceEmulation(nil))
			wantCalls(t, f)

			mustPass(t, e.SetDeviceEmulation(iosAll, ""))
			if err := e.EndDeviceEmulation(context.Background()); err != nil || f.snapshot() != first {
				t.Errorf("%s: end = %v, left %s, want %s", name, err, f.snapshot(), first)
			}
			f.taken()
			if err := e.EndDeviceEmulation(context.Background()); err != nil {
				t.Error(err)
			}
			wantCalls(t, f)
		}
	}
}

// A preference that has gone meanwhile is already restored.
func TestIOSEmulation_MotionDeletedMeanwhile(t *testing.T) {
	f := newFakeIOS(t)
	f.motion = ""
	e := iosEmulation(iosDevices["simulator"])
	mustPass(t, e.SetDeviceEmulation(iosFeatures("reduce", "", ""), ""))
	f.motion = ""
	mustPass(t, e.ResetDeviceEmulation(nil))
}

func TestIOSEmulation_Unsupported(t *testing.T) {
	want := flow.DeviceEmulation{Timezone: "Asia/Tokyo", Locale: "de", Media: "print", Touch: &flow.TouchEmulation{Enabled: true},
		SafeAreaInsets: &flow.SafeAreaInsets{Top: 1}, MediaFeatures: map[string]string{
			flow.FeatureReducedMotion: "reduce", flow.FeatureContrast: "less", flow.FeatureColorScheme: "dark", "forced-colors": "active"}}
	for name, tc := range map[string]struct {
		device  IOSEmulationDevice
		allowed []string
	}{
		"simulator":    {IOSEmulationDevice{Simulator: true}, []string{flow.FeatureReducedMotion, flow.FeatureColorScheme}},
		"phone":        {IOSEmulationDevice{}, []string{flow.FeatureReducedMotion, flow.FeatureColorScheme}},
		"tv simulator": {IOSEmulationDevice{Simulator: true, TV: true}, nil},
		"tv":           {IOSEmulationDevice{TV: true}, nil},
	} {
		newFakeIOS(t)
		got, err := iosEmulation(tc.device).UnsupportedEmulation(want)
		var expect []string
		for _, key := range want.Keys() {
			switch {
			case slices.Contains(tc.allowed, key):
			case key == flow.FeatureContrast && tc.allowed != nil:
				expect = append(expect, key+": less")
			default:
				expect = append(expect, key)
			}
		}
		if err != nil || !slices.Equal(got, expect) {
			t.Errorf("%s: %v, %v, want %v", name, got, err, expect)
		}
	}
	for _, contrast := range []string{"more", "no-preference"} {
		newFakeIOS(t)
		if got, err := iosEmulation(iosDevices["phone"]).UnsupportedEmulation(iosFeatures("", contrast, "")); err != nil || got != nil {
			t.Errorf("contrast %s: %v, %v", contrast, got, err)
		}
	}
}

// Each way a phone shows that devicectl cannot change it, before any write.
func TestIOSEmulation_PhoneWithoutAppearance(t *testing.T) {
	record := func(s string) func() string { return func() string { return `{"result":{` + s + `}}` } }
	failing := func(s string) func(string) (string, bool) { return func(string) (string, bool) { return s, true } }
	for name, tc := range map[string]struct {
		info  func() string
		fail  func(string) (string, bool)
		quote string
	}{
		"no command":      {fail: failing("Error: Unknown option '--device'\nUsage: devicectl device info"), quote: "devicectl: Unknown option '--device'"},
		"no known option": {fail: failing("Error: At least one of --mode, --look-and-feel, or --text-size must be specified\nUsage: devicectl device settings appearance"), quote: "devicectl: At least one of --mode"},
		"no capability":   {fail: failing("ERROR: The capability \"Set Appearance\" is not supported by this device."), quote: `devicectl: capability "Set Appearance" is not supported by this device.`},
		"no motion":       {info: record(`"increaseContrast":true,"userInterfaceStyle":"dark"`), quote: "no reduceMotion"},
		"no contrast":     {info: record(`"reduceMotion":{"enabled":true},"userInterfaceStyle":"dark"`), quote: "no increaseContrast"},
		"no style":        {info: record(`"reduceMotion":{"enabled":true},"increaseContrast":true`), quote: "no userInterfaceStyle"},
	} {
		f := newFakeIOS(t)
		f.info, f.fail = tc.info, tc.fail
		want := iosAll.Clone()
		want.Timezone = "Asia/Tokyo"
		got, err := iosEmulation(IOSEmulationDevice{}).UnsupportedEmulation(want)
		if err != nil || len(got) != 4 || got[0] != "timezone" || got[1] != flow.FeatureReducedMotion || !strings.Contains(got[3], tc.quote) {
			t.Errorf("%s: %q, %v", name, got, err)
		}
		wantCalls(t, f, "devicectl device info appearance --device U")
		if tc.info == nil {
			e := iosEmulation(IOSEmulationDevice{})
			for step, r := range map[string]*CommandResult{"setDarkMode": e.SetDarkMode(true), "toggleDarkMode": e.ToggleDarkMode(),
				"assertDarkMode": e.AssertDarkMode(true), "assertLightMode": e.AssertDarkMode(false), "setDeviceEmulation": e.SetDeviceEmulation(iosAll, "")} {
				wantUnsupported(t, name+": "+step, r, tc.quote)
				if !strings.HasPrefix(r.Message, step+": ") {
					t.Errorf("%s: %s = %q", name, step, r.Message)
				}
			}
		}
	}

	f := newFakeIOS(t)
	f.fail = failing("The device is locked.")
	if got, err := iosEmulation(IOSEmulationDevice{}).UnsupportedEmulation(iosAll); err == nil || !strings.Contains(err.Error(), "locked") {
		t.Errorf("a locked phone: %v, %v", got, err)
	}
}

// A runner that tells no appearance does not keep a phone from the keys that
// take devicectl.
func TestIOSEmulation_PhoneKeysWithoutTheRunner(t *testing.T) {
	for option, want := range map[string]flow.DeviceEmulation{
		"--reduce-motion on":     iosFeatures("reduce", "", ""),
		"--increase-contrast on": iosFeatures("", "more", ""),
	} {
		f := newFakeIOS(t)
		e := iosEmulation(phoneRunner(f, func(context.Context) error { return errors.New("runner returned no appearance") }))
		if got, err := e.UnsupportedEmulation(want); err != nil || got != nil {
			t.Errorf("%s: %v, %v", want, got, err)
		}
		wantCalls(t, f, "devicectl device info appearance --device U")
		mustPass(t, e.SetDeviceEmulation(want, ""))
		wantCalls(t, f, "devicectl device info appearance --device U", "devicectl device settings appearance --device U "+option)
	}
}

func TestIOSEmulation_BadAnswers(t *testing.T) {
	for name, tc := range map[string]struct {
		device IOSEmulationDevice
		set    func(f *fakeIOS)
	}{
		"not JSON":       {IOSEmulationDevice{}, func(f *fakeIOS) { f.info = func() string { return "nope" } }},
		"unknown style":  {IOSEmulationDevice{}, func(f *fakeIOS) { f.style = "sepia" }},
		"unknown motion": {IOSEmulationDevice{Simulator: true}, func(f *fakeIOS) { f.motion = "maybe" }},
		"motion unreadable": {IOSEmulationDevice{Simulator: true}, func(f *fakeIOS) {
			f.fail = func(cmd string) (string, bool) { return "not booted", strings.Contains(cmd, "defaults read") }
		}},
		"contrast unreadable": {IOSEmulationDevice{Simulator: true}, func(f *fakeIOS) {
			f.fail = func(cmd string) (string, bool) { return "not booted", strings.Contains(cmd, "increase_contrast") }
		}},
	} {
		f := newFakeIOS(t)
		tc.set(f)
		e := iosEmulation(tc.device)
		if r := e.SetDeviceEmulation(iosAll, ""); r.Success || !e.DeviceEmulation().IsZero() {
			t.Errorf("%s: %+v, state %s", name, r, e.DeviceEmulation())
		}
		for _, c := range f.taken() {
			if strings.Contains(c, "write") || strings.Contains(c, "settings") {
				t.Errorf("%s: wrote %s", name, c)
			}
		}
	}
	newFakeIOS(t)
	RunXcrunContext = func(context.Context, ...string) ([]byte, error) { return []byte("unsupported"), nil }
	var unsupported *UnsupportedError
	if r := iosEmulation(iosDevices["simulator"]).SetDeviceEmulation(iosFeatures("", "more", ""), ""); r.Success || !errors.As(r.Error, &unsupported) ||
		r.Message != "setDeviceEmulation: this ios device cannot emulate prefers-contrast; nothing was changed" {
		t.Errorf("a runtime without contrast: %+v", r)
	}
	RunXcrunContext = func(context.Context, ...string) ([]byte, error) { return []byte("sometimes"), nil }
	if r := iosEmulation(iosDevices["simulator"]).SetDeviceEmulation(iosFeatures("", "more", ""), ""); r.Success || !strings.Contains(r.Message, `unrecognized increase_contrast "sometimes"`) {
		t.Errorf("an unknown contrast: %+v", r)
	}
	if r := (&IOSEmulation{}).SetDarkMode(true); r.Success || !strings.Contains(r.Message, "UDID") {
		t.Errorf("no device: %+v", r)
	}
	if _, err := (&IOSEmulation{}).UnsupportedEmulation(iosAll); err == nil {
		t.Error("no device: UnsupportedEmulation passed")
	}
	if r := (&IOSEmulation{}).ResetDeviceEmulation(nil); r.Success {
		t.Error("no device: reset passed")
	}
}

// A simulator, or its runner, that cannot tell its appearance still takes
// one, and is put back to light.
func TestIOSEmulation_UnreadableAppearance(t *testing.T) {
	f := newFakeIOS(t)
	silent := IOSEmulationDevice{Simulator: true,
		ReadDark: func(context.Context) (bool, error) { return false, errors.New("runner returned no appearance") },
		WriteDark: func(_ context.Context, dark bool) error {
			f.style = IOSAppearanceValue(dark)
			return nil
		}}
	for name, device := range map[string]IOSEmulationDevice{"simctl": iosDevices["simulator"], "runner": silent} {
		f.style = "unknown"
		e := iosEmulation(device)
		mustPass(t, e.SetDarkMode(true))
		if f.style != "dark" || e.DeviceEmulation().IsZero() {
			t.Errorf("%s: left %s, state %s", name, f.style, e.DeviceEmulation())
		}
		if err := e.EndDeviceEmulation(context.Background()); err != nil || f.style != "light" {
			t.Errorf("%s: end = %v, left %s", name, err, f.style)
		}
	}
	// A device that answers nothing at all still fails, at the write.
	f.fail = func(cmd string) (string, bool) { return "not booted", strings.Contains(cmd, "ui U appearance") }
	if r := iosEmulation(iosDevices["simulator"]).SetDarkMode(true); r.Success || !strings.Contains(r.Message, "not booted") {
		t.Errorf("not booted: %+v", r)
	}
}

// A simulator whose runner fails to tell the appearance is put back to the
// one simctl reads. A read cut short is not asked again.
func TestIOSEmulation_SimulatorAppearanceWithoutTheRunner(t *testing.T) {
	f := newFakeIOS(t)
	f.style = "dark"
	fails := 1
	device := phoneRunner(f, func(context.Context) error {
		if fails > 0 {
			fails--
			return errors.New("runner returned no appearance")
		}
		return nil
	})
	device.Simulator = true
	e := iosEmulation(device)
	mustPass(t, e.SetDarkMode(false))
	wantCalls(t, f, "simctl ui U appearance")
	if f.style != "light" {
		t.Errorf("set left %s", f.style)
	}
	if err := e.EndDeviceEmulation(context.Background()); err != nil || f.style != "dark" {
		t.Errorf("end = %v, left %s", err, f.style)
	}

	// The second read is the one that is cut short.
	ctx, cancel := context.WithCancel(context.Background())
	fails, f.style = 1, "dark"
	f.fail = func(string) (string, bool) { cancel(); return "signal: killed", true }
	device.Context = func() context.Context { return ctx }
	e = iosEmulation(device)
	if r := e.SetDarkMode(false); r.Success || len(e.starts) != 0 || f.style != "dark" {
		t.Errorf("cut short: %+v, starts %v, left %s", r, e.starts, f.style)
	}
}

// phoneRunner is a phone whose runner reads and writes f's appearance, unless
// dead answers an error.
func phoneRunner(f *fakeIOS, dead func(ctx context.Context) error) IOSEmulationDevice {
	return IOSEmulationDevice{
		ReadDark: func(ctx context.Context) (bool, error) { return f.style == "dark", dead(ctx) },
		WriteDark: func(ctx context.Context, dark bool) error {
			if err := dead(ctx); err != nil {
				return err
			}
			f.style = IOSAppearanceValue(dark)
			return nil
		}}
}

// A phone whose runner fails to tell the appearance is put back to the one
// devicectl reads; when neither tells, nothing is written.
func TestIOSEmulation_UnreadablePhoneAppearance(t *testing.T) {
	f := newFakeIOS(t)
	f.style = "dark"
	fails := 1
	device := phoneRunner(f, func(context.Context) error {
		if fails > 0 {
			fails--
			return errors.New("runner returned no appearance")
		}
		return nil
	})
	e := iosEmulation(device)
	mustPass(t, e.SetDarkMode(false))
	wantCalls(t, f, "devicectl device info appearance --device U")
	if f.style != "light" {
		t.Errorf("set left %s", f.style)
	}
	if err := e.EndDeviceEmulation(context.Background()); err != nil || f.style != "dark" {
		t.Errorf("end = %v, left %s", err, f.style)
	}

	fails = 1
	f.fail = func(string) (string, bool) { return "The device is locked.", true }
	e = iosEmulation(device)
	if r := e.SetDarkMode(false); r.Success || !strings.Contains(r.Message, "locked") || len(e.starts) != 0 || f.style != "dark" {
		t.Errorf("neither tells: %+v, starts %v, left %s", r, e.starts, f.style)
	}

	// Without devicectl's command the runner's failure is still one: the
	// phone takes the scheme through its runner.
	fails = 1
	f.fail = func(string) (string, bool) { return "Error: Unknown option '--device'", true }
	var unsupported *UnsupportedError
	if r := iosEmulation(device).SetDarkMode(false); r.Success || errors.As(r.Error, &unsupported) || !strings.Contains(r.Message, "runner returned no appearance") {
		t.Errorf("a runner's failure: %+v", r)
	}
}

// A read that its caller cuts short, as a detach does, says nothing about the
// device: the step fails, and the end leaves a dark simulator dark.
func TestIOSEmulation_CancelledRead(t *testing.T) {
	for name, throughRunner := range map[string]bool{"simctl": false, "runner": true} {
		f := newFakeIOS(t)
		f.style = "dark"
		ctx, cancel := context.WithCancel(context.Background())
		device := IOSEmulationDevice{Simulator: true, Context: func() context.Context { return ctx }}
		if throughRunner {
			device.ReadDark = func(ctx context.Context) (bool, error) { cancel(); return false, ctx.Err() }
			device.WriteDark = func(ctx context.Context, dark bool) error {
				if ctx.Err() == nil {
					f.style = IOSAppearanceValue(dark)
				}
				return ctx.Err()
			}
		} else {
			f.fail = func(string) (string, bool) { cancel(); return "signal: killed", true }
		}
		e := iosEmulation(device)
		if r := e.SetDarkMode(true); r.Success || len(e.starts) != 0 {
			t.Errorf("%s: %+v, starts %v", name, r, e.starts)
		}
		f.fail = nil
		if err := e.EndDeviceEmulation(context.Background()); err != nil || f.style != "dark" {
			t.Errorf("%s: end = %v, left %s", name, err, f.style)
		}
	}
}

// A runner that has died, or hangs, leaves a simulator's appearance to simctl
// at the end, and a phone's to devicectl.
func TestIOSEmulation_EndWithoutTheRunner(t *testing.T) {
	old := iosRunnerRestoreWait
	iosRunnerRestoreWait = 20 * time.Millisecond
	t.Cleanup(func() { iosRunnerRestoreWait = old })
	for name, dead := range map[string]func(context.Context) error{
		"dead":  func(context.Context) error { return errors.New("connection refused") },
		"hangs": func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() },
	} {
		for call, simulator := range map[string]bool{
			"simctl ui U appearance light":                                 true,
			"devicectl device settings appearance --device U --mode light": false,
		} {
			f := newFakeIOS(t)
			ended := false
			device := phoneRunner(f, func(ctx context.Context) error {
				if ended {
					return dead(ctx)
				}
				return nil
			})
			device.Simulator = simulator
			e := iosEmulation(device)
			mustPass(t, e.SetDarkMode(true))
			ended = true
			if err := e.EndDeviceEmulation(context.Background()); err != nil || f.style != "light" {
				t.Errorf("%s: end = %v, left %s", name, err, f.style)
			}
			wantCalls(t, f, call)
		}
	}
}

func TestIOSEmulation_RollsBack(t *testing.T) {
	for name, device := range iosDevices {
		f := newFakeIOS(t)
		e := iosEmulation(device)
		mustPass(t, e.SetDeviceEmulation(iosFeatures("", "more", ""), ""))
		before, state := f.snapshot(), e.DeviceEmulation().String()
		f.fail = func(cmd string) (string, bool) { return "refused", strings.HasSuffix(cmd, " dark") }
		r := e.SetDeviceEmulation(iosFeatures("reduce", "no-preference", "dark"), "")
		if r.Success || !strings.Contains(r.Message, "refused") || strings.Contains(r.Message, "put back") {
			t.Errorf("%s: %+v", name, r)
		}
		if f.snapshot() != before || e.DeviceEmulation().String() != state {
			t.Errorf("%s: left %s with %s, want %s with %s", name, f.snapshot(), e.DeviceEmulation(), before, state)
		}
	}
}

// A set whose own context ends midway still puts back what it had changed.
func TestIOSEmulation_RollsBackOnAnEndedContext(t *testing.T) {
	for name, at := range map[string]string{"simulator": " dark", "phone": "device settings", "phone with a runner": "device settings"} {
		f := newFakeIOS(t)
		base, cancel := context.WithCancel(context.Background())
		device := iosDevices["phone"]
		if name == "phone with a runner" {
			device = phoneRunner(f, func(ctx context.Context) error { return ctx.Err() })
		}
		device.Simulator, device.Context = name == "simulator", func() context.Context { return base }
		e := iosEmulation(device)
		mustPass(t, e.SetDeviceEmulation(iosFeatures("", "more", ""), ""))
		before, state := f.snapshot(), e.DeviceEmulation().String()
		f.fail = func(cmd string) (string, bool) {
			if base.Err() != nil || !strings.Contains(cmd, at) {
				return "", false
			}
			cancel()
			return "signal: killed", true
		}
		r := e.SetDeviceEmulation(iosFeatures("reduce", "no-preference", "dark"), "")
		if r.Success || base.Err() == nil || strings.Contains(r.Message, "put back") {
			t.Errorf("%s: %+v", name, r)
		}
		if f.snapshot() != before || e.DeviceEmulation().String() != state {
			t.Errorf("%s: left %s with %s, want %s with %s", name, f.snapshot(), e.DeviceEmulation(), before, state)
		}
	}
}

// wantUnsupported is a step answered UNSUPPORTED with devicectl's words.
func wantUnsupported(t *testing.T, what string, r *CommandResult, quote string) {
	t.Helper()
	var unsupported *UnsupportedError
	if r.Success || !errors.As(r.Error, &unsupported) || !strings.Contains(r.Message, quote) {
		t.Errorf("%s = %+v, want UNSUPPORTED with %q", what, r, quote)
	}
}

// A phone whose devicectl reads the appearance and cannot set it answers
// UNSUPPORTED to every step that sets one. Nothing is changed, so the end
// has nothing to put back.
func TestIOSEmulation_PhoneThatOnlyReads(t *testing.T) {
	const quote = "devicectl: Unknown option '--"
	refuse := func(cmd string) (string, bool) {
		return "Error: Unknown option '--mode'", strings.HasPrefix(cmd, "devicectl device settings")
	}
	for name, step := range map[string]func(*IOSEmulation) *CommandResult{
		"setDeviceEmulation": func(e *IOSEmulation) *CommandResult { return e.SetDeviceEmulation(iosAll, "") },
		"setDarkMode":        func(e *IOSEmulation) *CommandResult { return e.SetDarkMode(true) },
		"toggleDarkMode":     (*IOSEmulation).ToggleDarkMode,
	} {
		f := newFakeIOS(t)
		f.fail = refuse
		before := f.snapshot()
		e := iosEmulation(IOSEmulationDevice{})
		wantUnsupported(t, name, step(e), quote)
		if f.snapshot() != before || len(e.starts) != 0 || !e.DeviceEmulation().IsZero() {
			t.Errorf("%s: left %s, starts %v, state %s", name, f.snapshot(), e.starts, e.DeviceEmulation())
		}
		f.taken()
		mustPass(t, e.ResetDeviceEmulation(nil))
		if err := e.EndDeviceEmulation(context.Background()); err != nil {
			t.Errorf("%s: end = %v", name, err)
		}
		wantCalls(t, f)
	}

	// The scheme the runner had already set goes back, and a failure to put
	// it back is no UNSUPPORTED.
	for _, dies := range []bool{false, true} {
		f := newFakeIOS(t)
		f.fail = refuse
		writes := 0
		device := phoneRunner(f, func(context.Context) error { return nil })
		write := device.WriteDark
		device.WriteDark = func(ctx context.Context, dark bool) error {
			if writes++; dies && writes > 1 {
				return errors.New("connection refused")
			}
			return write(ctx, dark)
		}
		r := iosEmulation(device).SetDeviceEmulation(iosAll, "")
		if !dies {
			wantUnsupported(t, "with a runner", r, quote)
			if f.style != "light" {
				t.Errorf("left %s", f.style)
			}
			continue
		}
		var unsupported *UnsupportedError
		if r.Success || errors.As(r.Error, &unsupported) || !strings.Contains(r.Message, "was not put back") {
			t.Errorf("a runner that died = %+v", r)
		}
	}
}

// Once a setting stays changed, no failure is UNSUPPORTED, whichever call
// devicectl refused: a rollback after an ordinary failure, or a reset.
func TestIOSEmulation_RefusedPutBackIsNoUnsupported(t *testing.T) {
	const refusal = `ERROR: The capability "Set Appearance" is not supported by this device.`
	failed := func(what string, r *CommandResult) {
		t.Helper()
		var unsupported *UnsupportedError
		if r.Success || errors.As(r.Error, &unsupported) || !strings.Contains(r.Message, "is not supported by this device") {
			t.Errorf("%s = %+v", what, r)
		}
	}
	f := newFakeIOS(t)
	e := iosEmulation(IOSEmulationDevice{})
	writes := 0
	f.fail = func(cmd string) (string, bool) {
		if !strings.HasPrefix(cmd, "devicectl device settings") {
			return "", false
		}
		if writes++; writes == 1 {
			f.motion = "1" // it applies, and its answer is lost
			return "timed out", true
		}
		return refusal, true
	}
	r := e.SetDeviceEmulation(iosFeatures("reduce", "", ""), "")
	failed("a refused rollback", r)
	if !strings.Contains(r.Message, "timed out") || !strings.Contains(r.Message, "was not put back") {
		t.Errorf("message = %q", r.Message)
	}

	f = newFakeIOS(t)
	e = iosEmulation(IOSEmulationDevice{})
	mustPass(t, e.SetDeviceEmulation(iosFeatures("reduce", "", ""), ""))
	f.fail = func(string) (string, bool) { return refusal, true }
	failed("a refused reset", e.ResetDeviceEmulation(nil))
	if f.motion != "1" || e.DeviceEmulation().IsZero() {
		t.Errorf("left motion %s, state %s", f.motion, e.DeviceEmulation())
	}
}

func TestIOSEmulation_WhatCannotBePutBackStays(t *testing.T) {
	f := newFakeIOS(t)
	e := iosEmulation(iosDevices["simulator"])
	f.fail = func(cmd string) (string, bool) {
		return "refused", strings.HasSuffix(cmd, " dark") || strings.HasSuffix(cmd, "increase_contrast disabled")
	}
	r := e.SetDeviceEmulation(iosAll, "")
	if r.Success || !strings.Contains(r.Message, flow.FeatureContrast+" was not put back") {
		t.Errorf("%+v", r)
	}
	if got := e.DeviceEmulation(); len(got.MediaFeatures) != 1 || got.MediaFeatures[flow.FeatureContrast] != "more" {
		t.Errorf("state %s", got)
	}
	if r := e.ResetDeviceEmulation(nil); r.Success {
		t.Error("a refused reset passed")
	}
	if err := e.EndDeviceEmulation(context.Background()); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Errorf("end = %v", err)
	}
}

func TestIOSEmulation_DarkModeSharesTheState(t *testing.T) {
	devices := map[string]IOSEmulationDevice{"simulator": {Simulator: true}, "phone": {}, "tv simulator": {Simulator: true, TV: true}}
	for name, device := range devices {
		f := newFakeIOS(t)
		e := iosEmulation(device)
		mustPass(t, e.AssertDarkMode(false))
		mustPass(t, e.SetDarkMode(true))
		mustPass(t, e.AssertDarkMode(true))
		if r := e.AssertDarkMode(false); r.Success || !strings.Contains(r.Message, "expected light mode but the device is in dark mode") {
			t.Errorf("%s: %+v", name, r)
		}
		mustPass(t, e.ToggleDarkMode())
		mustPass(t, e.ToggleDarkMode())
		if got := e.DeviceEmulation().MediaFeatures[flow.FeatureColorScheme]; got != "dark" || f.style != "dark" {
			t.Errorf("%s: state %s, device %s", name, got, f.style)
		}
		mustPass(t, e.ResetDeviceEmulation(nil))
		if f.style != "light" {
			t.Errorf("%s: reset left %s", name, f.style)
		}
		mustPass(t, e.ToggleDarkMode())
		if err := e.EndDeviceEmulation(context.Background()); err != nil || f.style != "light" {
			t.Errorf("%s: end = %v, left %s", name, err, f.style)
		}
	}
	f := newFakeIOS(t)
	tv := iosEmulation(IOSEmulationDevice{TV: true})
	for _, r := range []*CommandResult{tv.SetDarkMode(true), tv.ToggleDarkMode(), tv.AssertDarkMode(true), tv.AssertDarkMode(false)} {
		wantUnsupported(t, "a physical Apple TV", r, "Mode: not supported on a physical Apple TV")
	}
	wantCalls(t, f)
}

func afterTheEnd(t *testing.T, f *fakeIOS, e *IOSEmulation) {
	t.Helper()
	f.taken()
	for i, r := range []*CommandResult{e.SetDeviceEmulation(iosAll, ""), e.ResetDeviceEmulation(nil), e.SetDarkMode(true), e.ToggleDarkMode()} {
		if r.Success || !errors.Is(r.Error, ErrSessionEnding) {
			t.Errorf("step %d after the end: %+v", i, r)
		}
	}
	wantCalls(t, f)
	if len(e.starts) != 0 || !e.DeviceEmulation().IsZero() {
		t.Errorf("after the end: starts %v, state %s", e.starts, e.DeviceEmulation())
	}
}

func TestIOSEmulation_TheEndIsFinal(t *testing.T) {
	for _, device := range iosDevices {
		f := newFakeIOS(t)
		e := iosEmulation(device)
		mustPass(t, e.SetDeviceEmulation(iosAll, ""))
		if err := e.EndDeviceEmulation(context.Background()); err != nil {
			t.Fatal(err)
		}
		afterTheEnd(t, f, e)
	}
}

// The end waits for a write that is under way, so its own is the last.
func TestIOSEmulation_EndWaitsForAWrite(t *testing.T) {
	for name, device := range iosDevices {
		f := newFakeIOS(t)
		f.on, f.block, f.hit = " dark", make(chan struct{}), make(chan struct{})
		e := iosEmulation(device)
		set, end := make(chan *CommandResult, 1), make(chan error, 1)
		go func() { set <- e.SetDarkMode(true) }()
		<-f.hit
		go func() { end <- e.EndDeviceEmulation(context.Background()) }()
		select {
		case err := <-end:
			t.Fatalf("%s: the end did not wait: %v", name, err)
		case <-time.After(100 * time.Millisecond):
		}
		close(f.block)
		<-set
		if err := <-end; err != nil || f.style != "light" {
			t.Errorf("%s: end = %v, left %s", name, err, f.style)
		}
	}
}

// A step stuck in a device call holds the end up for a bounded time, and makes no further call
// once the session has ended.
func TestIOSEmulation_StuckStep(t *testing.T) {
	shortWriteGrace(t)
	for name, tc := range map[string]struct {
		device IOSEmulationDevice
		on     string
	}{
		"a write":       {IOSEmulationDevice{Simulator: true}, "ReduceMotionEnabled -bool true"},
		"a read":        {IOSEmulationDevice{Simulator: true}, "defaults read"},
		"a phone write": {IOSEmulationDevice{}, "--reduce-motion on"},
		"a phone read":  {IOSEmulationDevice{}, "info appearance"},
	} {
		f := newFakeIOS(t)
		f.on, f.block, f.hit = tc.on, make(chan struct{}), make(chan struct{})
		e := iosEmulation(tc.device)
		done := make(chan *CommandResult)
		go func() { done <- e.SetDeviceEmulation(iosAll, "") }()
		<-f.hit
		if !e.DeviceEmulation().IsZero() {
			t.Errorf("%s: state %s", name, e.DeviceEmulation())
		}
		if err := e.EndDeviceEmulation(context.Background()); err != nil {
			t.Error(err)
		}
		f.taken()
		close(f.block)
		r := <-done
		if got := f.taken(); len(got) != 0 {
			t.Errorf("%s: calls after the end: %q", name, got)
		}
		if r.Success && !tc.device.Simulator && tc.on != "info appearance" {
			continue // its one write was already under way
		}
		if r.Success || !errors.Is(r.Error, ErrSessionEnding) {
			t.Errorf("%s: %+v", name, r)
		}
	}
}

func TestIOSEmulation_ContextsAndRunnerFunctions(t *testing.T) {
	f := newFakeIOS(t)
	type key struct{}
	base, cancel := context.WithCancel(context.WithValue(context.Background(), key{}, 1))
	onBase := func(ctx context.Context) bool { return ctx != nil && ctx.Value(key{}) != nil }
	dark, last := false, context.Context(nil)
	e := iosEmulation(IOSEmulationDevice{Simulator: true,
		Context:   func() context.Context { return base },
		ReadDark:  func(ctx context.Context) (bool, error) { last = ctx; return dark, ctx.Err() },
		WriteDark: func(ctx context.Context, d bool) error { last = ctx; dark = d; return ctx.Err() },
	})
	mustPass(t, e.SetDeviceEmulation(iosAll, ""))
	if !dark || !onBase(last) || !onBase(f.ctx) || f.style != "light" {
		t.Errorf("dark %t through the runner, on the driver's context %t", dark, onBase(last))
	}
	cancel()
	if r := e.ToggleDarkMode(); r.Success {
		t.Error("a step passed on a cancelled context")
	}
	if err := e.EndDeviceEmulation(context.Background()); err != nil || dark || f.snapshot() != "motion=0 contrast=false light" {
		t.Errorf("end = %v, dark %t, %s", err, dark, f.snapshot())
	}
	ended := iosCalls{IOSEmulationDevice: e.device(), ctx: context.Background(), ready: e.ready}
	if _, err := ended.readSimulator(flow.FeatureColorScheme); !errors.Is(err, ErrSessionEnding) {
		t.Errorf("a runner read after the end: %v", err)
	}
	if err := ended.writeSimulator(flow.FeatureColorScheme, "dark"); !errors.Is(err, ErrSessionEnding) || dark {
		t.Errorf("a runner write after the end: %v", err)
	}
}
