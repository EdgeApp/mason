package core

// maestro-d: AndroidEmulation against a fake device that keeps the settings
// the commands read and write, and answers as Android 17 does.

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

const testApp = "com.example.app"

// fakeAndroid is an adb shell over a few settings.
type fakeAndroid struct {
	mu       sync.Mutex
	settings map[string]string // "global animator_duration_scale" -> value
	night    string
	zone     string
	auto     string
	noDetect bool              // refuses every change of the automatic detection
	locales  map[string]string // installed app -> its list
	log      []string

	ignore string // a write that holds this does nothing
	reply  func(cmd string) (out string, err error, handled bool)
	lag    int           // zone reads that still answer the old zone
	oldTZ  string        // what they answer
	block  chan struct{} // closed to let a blocked call go on
	hit    chan struct{} // told that a call is blocked
	on     string        // the call that blocks
}

func newFakeAndroid() *fakeAndroid {
	return &fakeAndroid{
		settings: map[string]string{"global window_animation_scale": "1.0", "global transition_animation_scale": "0.5"},
		night:    "yes", zone: "America/Los_Angeles", auto: "true",
		locales: map[string]string{testApp: "", "com.example.other": "fr,it"},
	}
}

func (f *fakeAndroid) snapshot() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return fmt.Sprint(f.settings, f.night, f.zone, f.auto, f.locales)
}

func (f *fakeAndroid) commands() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.log)
}

func (f *fakeAndroid) Shell(cmd string) (string, error) {
	f.mu.Lock()
	f.log = append(f.log, cmd)
	blocked := f.block != nil && strings.Contains(cmd, f.on)
	f.mu.Unlock()
	if blocked {
		f.hit <- struct{}{}
		<-f.block
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.reply != nil {
		if out, err, ok := f.reply(cmd); ok {
			return out, err
		}
	}
	// The one-call restore: { a && b; } 2>&1 || echo '…'; { … }
	var out strings.Builder
	for _, group := range strings.Split(cmd, "; {") {
		group = strings.TrimPrefix(strings.TrimSpace(group), "{ ")
		group, onFail, restoring := strings.Cut(group, "; } 2>&1 || echo ")
		for _, c := range strings.Split(group, " && ") {
			o, err := f.run(c)
			out.WriteString(o)
			if err != nil && !restoring {
				return out.String(), err
			}
			if err != nil {
				out.WriteString(strings.Trim(onFail, "'") + "\n")
				break
			}
		}
	}
	return out.String(), nil
}

var fakeWord = regexp.MustCompile(`'[^']*'|\S+`)

func (f *fakeAndroid) run(cmd string) (string, error) {
	if rest, ok := strings.CutPrefix(cmd, `test "$(cmd time_zone_detector is_auto_detection_enabled)" != true || `); ok {
		if f.auto != "true" {
			return "", nil
		}
		cmd = rest
	}
	var w []string
	for _, x := range fakeWord.FindAllString(cmd, -1) {
		w = append(w, strings.Trim(x, "'"))
	}
	if f.ignore != "" && strings.Contains(cmd, f.ignore) {
		return "", nil
	}
	switch w[0] + " " + w[1] {
	case "settings get":
		if v, ok := f.settings[w[2]+" "+w[3]]; ok {
			return v + "\n", nil
		}
		return "null\n", nil
	case "settings put":
		f.settings[w[2]+" "+w[3]] = w[4]
		return "", nil
	case "settings delete":
		delete(f.settings, w[2]+" "+w[3])
		return "Deleted 1 rows\n", nil
	case "cmd uimode":
		if len(w) == 4 {
			if w[3] == "unknown" {
				return "Error: mode must be 'yes', 'no', or 'auto'\n", errors.New("exit status 255")
			}
			f.night = w[3]
		}
		return "Night mode: " + f.night + "\n", nil
	case "getprop persist.sys.timezone":
		if f.lag > 0 {
			f.lag--
			return f.oldTZ + "\n", nil
		}
		return f.zone + "\n", nil
	case "cmd alarm":
		if w[3] != "Mars/X" {
			f.oldTZ, f.zone = f.zone, w[3]
		}
		return "", nil
	case "cmd time_zone_detector":
		if w[2] == "is_auto_detection_enabled" {
			return f.auto + "\r\n", nil
		}
		if f.noDetect {
			return "", errors.New("exit status 1")
		}
		f.auto = w[3]
		return "", nil
	case "cmd locale":
		list, ok := f.locales[w[3]]
		if !ok {
			return "Unknown package " + w[3] + " for userId 0\n", nil
		}
		if w[2] == "get-app-locales" {
			return "Locales for " + w[3] + " for user 0 are [" + list + "]\n", nil
		}
		f.locales[w[3]] = ""
		if len(w) > 5 {
			f.locales[w[3]] = w[5]
		}
		return "", nil
	}
	return "", fmt.Errorf("fake adb: no command %q", cmd)
}

// emulated is an emulation of sh at an API level, with app launched.
func emulated(sh AndroidShell, api, app string) *AndroidEmulation {
	return &AndroidEmulation{EmulationDevice: func() AndroidEmulationDevice {
		return AndroidEmulationDevice{Shell: sh, APILevel: api, App: func() string { return app }}
	}}
}

func features(kv ...string) flow.DeviceEmulation {
	e := flow.DeviceEmulation{MediaFeatures: map[string]string{}}
	for i := 0; i < len(kv); i += 2 {
		e.MediaFeatures[kv[i]] = kv[i+1]
	}
	return e
}

func everyAndroidKey() flow.DeviceEmulation {
	e := features(flow.FeatureReducedMotion, "reduce", flow.FeatureContrast, "more", flow.FeatureColorScheme, "light")
	e.Timezone, e.Locale = "Asia/Tokyo", "de-DE"
	return e
}

func mustPass(t *testing.T, r *CommandResult) {
	t.Helper()
	if !r.Success {
		t.Fatalf("failed: %s", r.Message)
	}
}

func mustFail(t *testing.T, r *CommandResult, part string) {
	t.Helper()
	if r.Success || r.Error == nil || !strings.Contains(r.Message, part) {
		t.Fatalf("result = %+v, want a failure with %q", r, part)
	}
}

func shortTimezoneWait(t *testing.T) {
	wait, poll := androidTimezoneWait, androidTimezonePoll
	androidTimezoneWait, androidTimezonePoll = 20*time.Millisecond, time.Millisecond
	t.Cleanup(func() { androidTimezoneWait, androidTimezonePoll = wait, poll })
}

func TestAndroidEmulation_EveryKey(t *testing.T) {
	f := newFakeAndroid()
	first := f.snapshot()
	e := emulated(f, "37", testApp)
	mustPass(t, e.SetDeviceEmulation(everyAndroidKey(), "com.example.session"))
	want := []string{
		"getprop persist.sys.timezone && cmd time_zone_detector is_auto_detection_enabled",
		`test "$(cmd time_zone_detector is_auto_detection_enabled)" != true || cmd time_zone_detector set_auto_detection_enabled false && cmd alarm set-timezone 'Asia/Tokyo'`,
		"getprop persist.sys.timezone && cmd time_zone_detector is_auto_detection_enabled",
		"cmd locale get-app-locales 'com.example.app'",
		"cmd locale set-app-locales 'com.example.app' --locales 'de-DE'",
		"cmd locale get-app-locales 'com.example.app'",
		"settings get global window_animation_scale && settings get global transition_animation_scale && settings get global animator_duration_scale",
		"settings put global window_animation_scale '0' && settings put global transition_animation_scale '0' && settings put global animator_duration_scale '0'",
		"settings get global window_animation_scale && settings get global transition_animation_scale && settings get global animator_duration_scale",
		"settings get secure high_text_contrast_enabled && settings get secure contrast_level",
		"settings put secure high_text_contrast_enabled '1' && settings put secure contrast_level '1.0'",
		"settings get secure high_text_contrast_enabled && settings get secure contrast_level",
		"cmd uimode night",
		"cmd uimode night 'no'",
		"cmd uimode night",
	}
	if got := f.commands(); !slices.Equal(got, want) {
		t.Errorf("commands:\n%s", strings.Join(got, "\n"))
	}
	if got := e.DeviceEmulation().String(); got != "timezone Asia/Tokyo, locale de-DE for com.example.app, prefers-reduced-motion reduce, prefers-contrast more, prefers-color-scheme light" {
		t.Errorf("state = %s", got)
	}

	// A second change keeps the first start.
	mustPass(t, e.SetDeviceEmulation(features(flow.FeatureReducedMotion, "no-preference", flow.FeatureContrast, "no-preference", flow.FeatureColorScheme, "dark"), ""))
	if f.settings["global animator_duration_scale"] != "1" || f.settings["secure contrast_level"] != "0.0" || f.settings["secure high_text_contrast_enabled"] != "0" {
		t.Errorf("no-preference left %v", f.settings)
	}

	mustPass(t, e.ResetDeviceEmulation([]string{flow.EmulationTimezone, flow.EmulationTouch}))
	if f.zone != "America/Los_Angeles" || f.auto != "true" || f.settings["global animator_duration_scale"] != "1" {
		t.Errorf("resetting the zone left %s", f.snapshot())
	}
	if e.DeviceEmulation().Timezone != "" {
		t.Error("the zone is still in the state")
	}
	mustPass(t, e.ResetDeviceEmulation([]string{flow.EmulationMediaFeatures}))
	if got := e.DeviceEmulation().Keys(); !slices.Equal(got, []string{flow.EmulationLocale}) {
		t.Errorf("after mediaFeatures: %v", got)
	}
	mustPass(t, e.ResetDeviceEmulation(nil))
	if !e.DeviceEmulation().IsZero() || f.snapshot() != first {
		t.Errorf("after the reset: %s, was %s", f.snapshot(), first)
	}

	// Nothing is set any more, so nothing is sent.
	sent := len(f.commands())
	mustPass(t, e.ResetDeviceEmulation(nil))
	if err := e.EndDeviceEmulation(context.Background()); err != nil || len(f.commands()) != sent {
		t.Errorf("an end with nothing set: %v, %v", err, f.commands()[sent:])
	}
}

func TestAndroidEmulation_NightModesComeBackByName(t *testing.T) {
	for _, mode := range []string{"yes", "no", "auto", "custom", "custom_schedule", "custom_bedtime", "solar"} {
		f := newFakeAndroid()
		f.night = mode
		e := emulated(f, "30", "")
		mustPass(t, e.SetDarkMode(mode == "no"))
		if got := e.DeviceEmulation().MediaFeatures[flow.FeatureColorScheme]; got != DarkModeStateName(mode == "no") {
			t.Errorf("%s: state %q", mode, got)
		}
		mustPass(t, e.ResetDeviceEmulation([]string{flow.FeatureColorScheme}))
		if f.night != mode {
			t.Errorf("%s came back as %s", mode, f.night)
		}
	}
}

// A device without automatic detection, or with it locked off, takes a zone
// and has its own put back.
func TestAndroidEmulation_TimezoneWithoutDetection(t *testing.T) {
	f := newFakeAndroid()
	f.auto, f.noDetect = "false", true
	first := f.snapshot()
	e := emulated(f, "35", "")
	tokyo := flow.DeviceEmulation{Timezone: "Asia/Tokyo"}
	mustPass(t, e.SetDeviceEmulation(tokyo, ""))
	if f.zone != "Asia/Tokyo" {
		t.Errorf("zone = %s", f.zone)
	}
	mustPass(t, e.ResetDeviceEmulation(nil))
	mustPass(t, e.SetDeviceEmulation(tokyo, ""))
	if err := e.EndDeviceEmulation(context.Background()); err != nil || f.snapshot() != first {
		t.Errorf("end = %v, %s", err, f.snapshot())
	}
}

// "unknown" is no mode the command takes, so the device goes back to light.
func TestAndroidEmulation_UnknownNightMode(t *testing.T) {
	for _, end := range []bool{false, true} {
		f := newFakeAndroid()
		f.night = "unknown"
		e := emulated(f, "35", "")
		mustPass(t, e.SetDarkMode(true))
		if end {
			if err := e.EndDeviceEmulation(context.Background()); err != nil {
				t.Error(err)
			}
		} else {
			mustPass(t, e.ResetDeviceEmulation(nil))
		}
		if f.night != "no" {
			t.Errorf("end %t: night %s", end, f.night)
		}
	}
}

func TestAndroidEmulation_ToggleDarkMode(t *testing.T) {
	f := newFakeAndroid()
	f.night = "custom_bedtime"
	e := emulated(f, "35", "")
	r := e.ToggleDarkMode()
	mustPass(t, r)
	if f.night != "yes" || r.Message != "Set dark mode" {
		t.Errorf("night %s, %q", f.night, r.Message)
	}
	mustPass(t, e.ToggleDarkMode())
	mustPass(t, e.SetDeviceEmulation(features(flow.FeatureColorScheme, "dark"), ""))
	if err := e.EndDeviceEmulation(context.Background()); err != nil || f.night != "custom_bedtime" {
		t.Errorf("end: %v, night %s", err, f.night)
	}

	f = newFakeAndroid()
	f.night = "solar"
	mustFail(t, emulated(f, "35", "").ToggleDarkMode(), `toggleDarkMode: unrecognized night mode "Night mode: solar"`)
	f.reply = func(string) (string, error, bool) { return "", errors.New("device offline"), true }
	mustFail(t, emulated(f, "35", "").ToggleDarkMode(), "device offline")
}

func TestAndroidEmulation_Unsupported(t *testing.T) {
	all := everyAndroidKey()
	all.MediaFeatures[flow.FeatureContrast] = "less"
	all.MediaFeatures[flow.FeatureForcedColors] = "active"
	all.Media, all.Touch, all.SafeAreaInsets = "print", &flow.TouchEmulation{}, &flow.SafeAreaInsets{}
	rest := []string{"prefers-contrast: less", "forced-colors", "media", "touch", "safeAreaInsets"}
	for api, more := range map[string][]string{
		"33": nil,
		"32": {"locale (needs Android 13)"},
		"30": {"timezone (needs Android 12)", "locale (needs Android 13)"},
		"":   {"timezone (needs Android 12)", "locale (needs Android 13)"},
	} {
		f := newFakeAndroid()
		got, err := emulated(f, api, "").UnsupportedEmulation(all)
		if err != nil || !slices.Equal(got, append(more, rest...)) || len(f.commands()) != 0 {
			t.Errorf("API %q: %v, %v, sent %v", api, got, err, f.commands())
		}
	}
	if got, err := emulated(newFakeAndroid(), "31", "").UnsupportedEmulation(features(flow.FeatureContrast, "custom", flow.FeatureReducedMotion, "reduce")); err != nil || !slices.Equal(got, []string{"prefers-contrast: custom"}) {
		t.Errorf("custom contrast: %v, %v", got, err)
	}
}

func TestAndroidEmulation_ContrastBelowAndroid14(t *testing.T) {
	f := newFakeAndroid()
	e := emulated(f, "33", "")
	mustPass(t, e.SetDeviceEmulation(features(flow.FeatureContrast, "more"), ""))
	if _, ok := f.settings["secure contrast_level"]; ok || f.settings["secure high_text_contrast_enabled"] != "1" {
		t.Errorf("settings = %v", f.settings)
	}
}

func TestAndroidEmulation_WithoutAdb(t *testing.T) {
	for name, e := range map[string]*AndroidEmulation{"no shell": emulated(nil, "37", ""), "no device": {}} {
		if _, err := e.UnsupportedEmulation(everyAndroidKey()); !errors.Is(err, errNoAndroidShell) {
			t.Errorf("%s: UnsupportedEmulation = %v", name, err)
		}
		mustFail(t, e.SetDeviceEmulation(everyAndroidKey(), testApp), "setDeviceEmulation: needs adb access")
		mustFail(t, e.ResetDeviceEmulation(nil), "resetDeviceEmulation: needs adb access")
		mustFail(t, e.SetDarkMode(true), "setDarkMode: needs adb access")
		mustFail(t, e.ToggleDarkMode(), "toggleDarkMode: needs adb access")
		if err := e.EndDeviceEmulation(context.Background()); err != nil {
			t.Errorf("%s: end = %v", name, err)
		}
	}
}

func TestAndroidEmulation_LocaleApp(t *testing.T) {
	locale := func(tag, app string) flow.DeviceEmulation { return flow.DeviceEmulation{Locale: tag, AppID: app} }
	f := newFakeAndroid()
	first := f.snapshot()

	var usage *UsageError
	for _, c := range []struct {
		want     flow.DeviceEmulation
		launched string
		session  string
	}{
		{locale("de", ""), "", ""},
		{locale("de", "it's"), testApp, testApp},
		{locale("de", ""), "", "https://example.com"},
	} {
		r := emulated(f, "37", c.launched).SetDeviceEmulation(c.want, c.session)
		if r.Success || !errors.As(r.Error, &usage) || len(f.commands()) != 0 {
			t.Errorf("%+v = %+v, sent %v", c, r, f.commands())
		}
	}

	// The app launched, over the session's.
	e := emulated(f, "37", testApp)
	mustPass(t, e.SetDeviceEmulation(locale("de", ""), "com.example.other"))
	if f.locales[testApp] != "de" {
		t.Errorf("locales = %v", f.locales)
	}
	// Another app: the first gets its own list back.
	mustPass(t, e.SetDeviceEmulation(locale("pt-BR", "com.example.other"), ""))
	if f.locales[testApp] != "" || f.locales["com.example.other"] != "pt-BR" || e.DeviceEmulation().AppID != "com.example.other" {
		t.Errorf("locales = %v, state %s", f.locales, e.DeviceEmulation())
	}
	mustPass(t, e.ResetDeviceEmulation([]string{flow.EmulationLocale}))
	if f.snapshot() != first {
		t.Errorf("reset: %s", f.snapshot())
	}

	// Nothing launched: the session's app.
	mustPass(t, emulated(f, "37", "").SetDeviceEmulation(locale("de", ""), testApp))
	if f.locales[testApp] != "de" {
		t.Errorf("locales = %v", f.locales)
	}
	mustFail(t, e.SetDeviceEmulation(locale("de", "com.not.there"), ""), "com.not.there: the app is not installed")

	// An app that Android spells its own way, and one whose name reads as a
	// failure.
	f.locales["com.example.ErrorApp"] = "iw,x_!"
	mustPass(t, e.SetDeviceEmulation(locale("de", "com.example.ErrorApp"), ""))
	mustPass(t, e.ResetDeviceEmulation(nil))
	if !androidHolds(flow.EmulationLocale, []string{"iw"}, []string{"he"}) {
		t.Error("iw is not read as he")
	}
}

func TestAndroidEmulation_AppGoneAtRestore(t *testing.T) {
	for _, end := range []bool{false, true} {
		f := newFakeAndroid()
		e := emulated(f, "37", testApp)
		mustPass(t, e.SetDeviceEmulation(flow.DeviceEmulation{Locale: "de"}, ""))
		delete(f.locales, testApp)
		if end {
			if err := e.EndDeviceEmulation(context.Background()); err != nil {
				t.Errorf("end = %v", err)
			}
			continue
		}
		mustPass(t, e.ResetDeviceEmulation(nil))
		if !e.DeviceEmulation().IsZero() {
			t.Errorf("state = %s", e.DeviceEmulation())
		}
	}
}

func TestAndroidEmulation_Timezone(t *testing.T) {
	shortTimezoneWait(t)
	zone := flow.DeviceEmulation{Timezone: "Asia/Tokyo"}

	// The new zone shows late.
	f := newFakeAndroid()
	e := emulated(f, "31", "")
	f.reply = func(cmd string) (string, error, bool) {
		if strings.Contains(cmd, "set-timezone 'Asia/Tokyo'") {
			f.lag = 3
		}
		return "", nil, false
	}
	mustPass(t, e.SetDeviceEmulation(zone, ""))

	// Automatic detection that was off stays off, and a device that never
	// had a zone gets GMT.
	f = newFakeAndroid()
	f.zone, f.auto = "", "false"
	e = emulated(f, "31", "")
	mustPass(t, e.SetDeviceEmulation(zone, ""))
	mustPass(t, e.ResetDeviceEmulation(nil))
	if f.zone != "GMT" || f.auto != "false" {
		t.Errorf("zone %q, auto %s", f.zone, f.auto)
	}

	// A zone the phone does not know: nothing is left changed.
	f = newFakeAndroid()
	first := f.snapshot()
	e = emulated(f, "31", "")
	mustFail(t, e.SetDeviceEmulation(flow.DeviceEmulation{Timezone: "Mars/X"}, ""), "set timezone: the device has America/Los_Angeles, false after Mars/X, false was written")
	if f.snapshot() != first || !e.DeviceEmulation().IsZero() {
		t.Errorf("left %s", f.snapshot())
	}

	f.auto = "perhaps"
	mustFail(t, e.SetDeviceEmulation(zone, ""), `unrecognized automatic time zone detection "perhaps"`)
	f.reply = func(string) (string, error, bool) { return "one line", nil, true }
	mustFail(t, e.SetDeviceEmulation(zone, ""), "read timezone: expected 2 lines")
}

// A failure is read from the output too: cmd can exit 0 for one.
func TestAndroidEmulation_FailuresAndRollback(t *testing.T) {
	fails := func(part, out string, err error) func(string) (string, error, bool) {
		return func(cmd string) (string, error, bool) { return out, err, strings.Contains(cmd, part) }
	}
	for _, c := range []struct {
		name, want string
		reply      func(string) (string, error, bool)
		ignore     string
	}{
		{"a non-zero exit", "adb: exit 255", fails("night 'no'", "", errors.New("adb: exit 255")), ""},
		{"Error with exit 0", "Error: mode must be", fails("night 'no'", "Error: mode must be 'yes'", nil), ""},
		{"an exception with exit 0", "java.lang.SecurityException: no", fails("night 'no'", "\njava.lang.SecurityException: no", nil), ""},
		{"a write without effect", "the device has yes after no was written", nil, "night 'no'"},
		{"an unreadable answer", "unrecognized night mode", fails("cmd uimode night", "Night mode:", nil), ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newFakeAndroid()
			first := f.snapshot()
			e := emulated(f, "37", testApp)
			f.reply, f.ignore = c.reply, c.ignore
			mustFail(t, e.SetDeviceEmulation(everyAndroidKey(), ""), c.want)
			if f.snapshot() != first || !e.DeviceEmulation().IsZero() {
				t.Errorf("left %s, state %s", f.snapshot(), e.DeviceEmulation())
			}
		})
	}

	// Keys of an earlier call go back to that call's values, another app's
	// locale included.
	f := newFakeAndroid()
	first := f.snapshot()
	e := emulated(f, "37", testApp)
	mustPass(t, e.SetDeviceEmulation(everyAndroidKey(), ""))
	before, state := f.snapshot(), e.DeviceEmulation().String()
	next := features(flow.FeatureReducedMotion, "no-preference", flow.FeatureColorScheme, "dark")
	next.Timezone, next.Locale, next.AppID = "Europe/Paris", "pt", "com.example.other"
	f.ignore = "night 'yes'"
	mustFail(t, e.SetDeviceEmulation(next, ""), "set prefers-color-scheme")
	if f.snapshot() != before || e.DeviceEmulation().String() != state {
		t.Errorf("rolled back to %s (%s), was %s (%s)", f.snapshot(), e.DeviceEmulation(), before, state)
	}

	// A key that cannot be put back stays in the state, and the end still
	// restores it.
	f.ignore = ""
	mustPass(t, e.ResetDeviceEmulation(nil))
	f.reply = func(cmd string) (string, error, bool) {
		return "", errors.New("adb: refused"), strings.Contains(cmd, "night 'no'") || strings.HasPrefix(cmd, "settings put global window_animation_scale '1.0'")
	}
	mustFail(t, e.SetDeviceEmulation(features(flow.FeatureReducedMotion, "reduce", flow.FeatureColorScheme, "light"), ""), "prefers-reduced-motion was not put back")
	if got := e.DeviceEmulation().Keys(); !slices.Equal(got, []string{flow.FeatureReducedMotion}) {
		t.Errorf("state = %v", got)
	}
	// Neither does a reset of it, which still resets the others.
	f.reply = func(cmd string) (string, error, bool) {
		return "", errors.New("adb: refused"), strings.HasPrefix(cmd, "settings put global window_animation_scale '1.0'")
	}
	mustPass(t, e.SetDeviceEmulation(features(flow.FeatureColorScheme, "light"), ""))
	mustFail(t, e.ResetDeviceEmulation(nil), "resetDeviceEmulation: set prefers-reduced-motion: adb: refused")
	if got := e.DeviceEmulation().Keys(); !slices.Equal(got, []string{flow.FeatureReducedMotion}) || f.night != "yes" {
		t.Errorf("state = %v, night %s", got, f.night)
	}
	f.reply = nil
	if err := e.EndDeviceEmulation(context.Background()); err != nil || f.snapshot() != first {
		t.Errorf("end = %v, %s", err, f.snapshot())
	}

	// The earlier app's locale cannot be put back: the new one is not set.
	f = newFakeAndroid()
	e = emulated(f, "37", testApp)
	mustPass(t, e.SetDeviceEmulation(flow.DeviceEmulation{Locale: "de"}, ""))
	f.ignore = "set-app-locales 'com.example.app'"
	f.reply = func(cmd string) (string, error, bool) {
		return "nothing here", nil, strings.Contains(cmd, "get-app-locales 'com.example.app'")
	}
	mustFail(t, e.SetDeviceEmulation(flow.DeviceEmulation{Locale: "pt", AppID: "com.example.other"}, ""), `unrecognized app locales "nothing here"`)
	if f.locales["com.example.other"] != "fr,it" {
		t.Errorf("locales = %v", f.locales)
	}
}

// contextAndroid is a fake whose calls take a context.
type contextAndroid struct {
	*fakeAndroid
	ctx context.Context
}

func (c *contextAndroid) ShellContext(ctx context.Context, cmd string) (string, error) {
	c.ctx = ctx
	return c.Shell(cmd)
}

// cancelledAndroid is a fake whose calls fail once their context has ended,
// and that ends the step's own at the write that holds at.
type cancelledAndroid struct {
	*fakeAndroid
	at     string
	cancel context.CancelFunc
}

func (c *cancelledAndroid) ShellContext(ctx context.Context, cmd string) (string, error) {
	if c.at != "" && strings.Contains(cmd, c.at) {
		c.cancel()
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	return c.Shell(cmd)
}

// A set whose own context ends midway still puts back what it had changed,
// to the device's own values or to an earlier call's.
func TestAndroidEmulation_RollsBackOnAnEndedContext(t *testing.T) {
	for _, earlier := range []bool{false, true} {
		base, cancel := context.WithCancel(context.Background())
		sh := &cancelledAndroid{fakeAndroid: newFakeAndroid(), cancel: cancel}
		e := emulated(sh, "37", testApp)
		device := e.EmulationDevice
		e.EmulationDevice = func() AndroidEmulationDevice {
			d := device()
			d.Context = func() context.Context { return base }
			return d
		}
		if earlier {
			mustPass(t, e.SetDeviceEmulation(everyAndroidKey(), ""))
		}
		before, state := sh.snapshot(), e.DeviceEmulation().String()
		want := features(flow.FeatureReducedMotion, "no-preference")
		want.Timezone, want.Locale, want.AppID = "Europe/Paris", "pt", "com.example.other"
		sh.at = "settings put global"
		r := e.SetDeviceEmulation(want, "")
		if r.Success || !errors.Is(r.Error, context.Canceled) || strings.Contains(r.Message, "put back") {
			t.Errorf("earlier %t: %+v", earlier, r)
		}
		if sh.snapshot() != before || e.DeviceEmulation().String() != state {
			t.Errorf("earlier %t: left %s (%s), was %s (%s)", earlier, sh.snapshot(), e.DeviceEmulation(), before, state)
		}
	}
}

// A rollback outlives its step for emulationRollbackBound at most, and ends
// with the session.
func TestRollbackContext(t *testing.T) {
	old := emulationRollbackBound
	t.Cleanup(func() { emulationRollbackBound = old })
	session, end := context.WithCancel(context.Background())
	step, cut := context.WithCancel(WithSessionContext(context.Background(), session))
	cut()
	ctx, cancel := rollbackContext(step)
	defer cancel()
	if ctx.Err() != nil {
		t.Fatalf("it ended with the step: %v", ctx.Err())
	}
	end()
	select {
	case <-ctx.Done():
	case <-time.After(10 * time.Second):
		t.Error("it outlived the session")
	}
	emulationRollbackBound = time.Millisecond
	ctx, cancel = rollbackContext(context.Background())
	defer cancel()
	select {
	case <-ctx.Done():
	case <-time.After(10 * time.Second):
		t.Error("it has no bound")
	}
}

func TestAndroidEmulation_EndInOneCall(t *testing.T) {
	f := &contextAndroid{fakeAndroid: newFakeAndroid()}
	f.settings["secure contrast_level"] = "it's"
	e := emulated(f, "37", testApp)
	mustPass(t, e.SetDeviceEmulation(everyAndroidKey(), ""))
	sent := len(f.commands())
	type key struct{}
	ctx := context.WithValue(context.Background(), key{}, 1)
	f.reply = func(string) (string, error, bool) { return "", nil, true }
	if err := e.EndDeviceEmulation(ctx); err != nil || f.ctx != ctx {
		t.Errorf("end = %v on %v", err, f.ctx)
	}
	want := `{ test "$(cmd time_zone_detector is_auto_detection_enabled)" != true || ` + "cmd time_zone_detector set_auto_detection_enabled false && cmd alarm set-timezone 'America/Los_Angeles' && cmd time_zone_detector set_auto_detection_enabled true; } 2>&1 || echo 'Error: timezone was not restored'; " +
		"{ cmd locale set-app-locales 'com.example.app'; } 2>&1 || echo 'Error: locale was not restored'; " +
		"{ settings put global window_animation_scale '1.0' && settings put global transition_animation_scale '0.5' && settings delete global animator_duration_scale; } 2>&1 || echo 'Error: prefers-reduced-motion was not restored'; " +
		`{ settings delete secure high_text_contrast_enabled && settings put secure contrast_level 'it'\''s'; } 2>&1 || echo 'Error: prefers-contrast was not restored'; ` +
		"{ cmd uimode night 'yes'; } 2>&1 || echo 'Error: prefers-color-scheme was not restored'"
	if got := f.commands()[sent:]; len(got) != 1 || got[0] != want {
		t.Errorf("restore = %s", strings.Join(got, "\n"))
	}

	// The end is final.
	sent = len(f.commands())
	if err := e.EndDeviceEmulation(ctx); err != nil {
		t.Errorf("second end = %v", err)
	}
	for _, r := range []*CommandResult{e.SetDeviceEmulation(everyAndroidKey(), ""), e.ResetDeviceEmulation(nil), e.SetDarkMode(true), e.ToggleDarkMode()} {
		if r.Success || !errors.Is(r.Error, ErrSessionEnding) {
			t.Errorf("after the end: %+v", r)
		}
	}
	if len(f.commands()) != sent || len(e.starts) != 0 {
		t.Errorf("after the end: sent %v, starts %v", f.commands()[sent:], e.starts)
	}
}

// hungAndroid is a shell whose calls return only when their context ends.
type hungAndroid struct{ hit chan struct{} }

func (hungAndroid) Shell(string) (string, error) { return "", errors.New("called without a context") }
func (h hungAndroid) ShellContext(ctx context.Context, _ string) (string, error) {
	h.hit <- struct{}{}
	<-ctx.Done()
	return "", ctx.Err()
}

// A step against a hung adb ends with the driver's context, and on its own
// once a call has run out.
func TestAndroidEmulation_AHungShellEnds(t *testing.T) {
	old := androidShellTimeout
	t.Cleanup(func() { androidShellTimeout = old })
	sh := hungAndroid{make(chan struct{}, 9)}
	base, cancel := context.WithCancel(context.Background())
	defer cancel()
	e := &AndroidEmulation{EmulationDevice: func() AndroidEmulationDevice {
		return AndroidEmulationDevice{Shell: sh, APILevel: "35", Context: func() context.Context { return base }}
	}}
	androidShellTimeout = 10 * time.Millisecond
	if r := e.SetDarkMode(true); r.Success || !errors.Is(r.Error, context.DeadlineExceeded) {
		t.Errorf("a call that ran out: %+v", r)
	}
	<-sh.hit
	androidShellTimeout = time.Minute
	go func() { <-sh.hit; cancel() }()
	if r := e.ToggleDarkMode(); r.Success || !errors.Is(r.Error, context.Canceled) {
		t.Errorf("a cancelled driver: %+v", r)
	}
}

func TestAndroidEmulation_EndNamesWhatFailed(t *testing.T) {
	f := newFakeAndroid()
	e := emulated(f, "37", "")
	mustPass(t, e.SetDeviceEmulation(features(flow.FeatureReducedMotion, "reduce", flow.FeatureColorScheme, "light"), ""))
	f.reply = func(string) (string, error, bool) {
		return "Error: prefers-reduced-motion was not restored\nNight mode: yes", nil, true
	}
	if err := e.EndDeviceEmulation(context.Background()); err == nil || !strings.Contains(err.Error(), "prefers-reduced-motion was not restored") {
		t.Errorf("end = %v", err)
	}
	f.reply = nil
	e = emulated(f, "37", "")
	mustPass(t, e.SetDarkMode(true))
	f.reply = func(string) (string, error, bool) { return "", errors.New("device offline"), true }
	if err := e.EndDeviceEmulation(context.Background()); err == nil || err.Error() != "device offline" {
		t.Errorf("end = %v", err)
	}
}

func shortWriteGrace(t *testing.T) {
	old := emulationWriteGrace
	emulationWriteGrace = 20 * time.Millisecond
	t.Cleanup(func() { emulationWriteGrace = old })
}

// The end waits for a write that is under way, so its own is the last.
func TestAndroidEmulation_EndWaitsForAWrite(t *testing.T) {
	f := newFakeAndroid()
	f.on, f.block, f.hit = "night 'no'", make(chan struct{}), make(chan struct{}, 1)
	e := emulated(f, "35", "")
	set, end := make(chan *CommandResult, 1), make(chan error, 1)
	go func() { set <- e.SetDarkMode(false) }()
	<-f.hit
	go func() { end <- e.EndDeviceEmulation(context.Background()) }()
	select {
	case err := <-end:
		t.Fatalf("the end did not wait: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(f.block)
	if r := <-set; r.Success || !errors.Is(r.Error, ErrSessionEnding) {
		t.Errorf("the set = %+v", r)
	}
	if err := <-end; err != nil || f.night != "yes" {
		t.Errorf("end = %v, night %s", err, f.night)
	}
}

// A write that does not return is cut short, so that the end can restore.
func TestAndroidEmulation_EndCutsAHungWrite(t *testing.T) {
	shortWriteGrace(t)
	sh := hungAndroid{make(chan struct{}, 9)}
	e := emulated(sh, "35", "")
	e.starts = map[string]androidStart{flow.FeatureColorScheme: {values: []string{"yes"}}}
	done := make(chan error, 1)
	go func() { done <- e.shellWrite(e.device(), "cmd uimode night 'no'") }()
	<-sh.hit
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	go func() { _ = e.EndDeviceEmulation(ctx) }()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("the write = %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the write was not cut short")
	}
	<-sh.hit // the restore
}

// A set stuck in a shell call holds up neither the state nor the end, and
// sends nothing once the end has run.
func TestAndroidEmulation_EndDuringASet(t *testing.T) {
	shortWriteGrace(t)
	for _, on := range []string{"settings get global", "settings put global window_animation_scale '0'"} {
		f := newFakeAndroid()
		f.on, f.block, f.hit = on, make(chan struct{}), make(chan struct{}, 1)
		e := emulated(f, "37", "")
		done := make(chan *CommandResult, 1)
		go func() {
			done <- e.SetDeviceEmulation(features(flow.FeatureReducedMotion, "reduce", flow.FeatureColorScheme, "light"), "")
		}()
		<-f.hit
		if !e.DeviceEmulation().IsZero() {
			t.Error("the state holds a key that is not in force yet")
		}
		if err := e.EndDeviceEmulation(context.Background()); err != nil {
			t.Errorf("end = %v", err)
		}
		sent := len(f.commands())
		close(f.block)
		r := <-done
		if r.Success || !errors.Is(r.Error, ErrSessionEnding) || len(f.commands()) != sent || len(e.starts) != 0 || !e.DeviceEmulation().IsZero() {
			t.Errorf("%s: the set after the end = %+v, sent %v, starts %v", on, r, f.commands()[sent:], e.starts)
		}
	}
}

// A step that starts while the restore is still running is refused.
func TestAndroidEmulation_StepsDuringTheRestore(t *testing.T) {
	f := newFakeAndroid()
	e := emulated(f, "37", testApp)
	mustPass(t, e.SetDarkMode(false))
	f.on, f.block, f.hit = "night 'yes'", make(chan struct{}), make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() { done <- e.EndDeviceEmulation(context.Background()) }()
	<-f.hit
	sent := len(f.commands())
	for _, r := range []*CommandResult{e.SetDeviceEmulation(everyAndroidKey(), ""), e.ResetDeviceEmulation(nil), e.SetDarkMode(false), e.ToggleDarkMode()} {
		if r.Success || !errors.Is(r.Error, ErrSessionEnding) {
			t.Errorf("during the restore: %+v", r)
		}
	}
	if err := e.EndDeviceEmulation(context.Background()); err != nil || len(f.commands()) != sent {
		t.Errorf("a second end = %v, sent %v", err, f.commands()[sent:])
	}
	close(f.block)
	if err := <-done; err != nil || f.night != "yes" || len(e.starts) != 0 {
		t.Errorf("restore = %v, night %s", err, f.night)
	}
}
