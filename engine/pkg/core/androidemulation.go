package core

// maestro-d: setDeviceEmulation, resetDeviceEmulation and
// getDeviceEmulation on Android, and setDarkMode and toggleDarkMode, which
// share their state, over adb without root.
//
// Each key is a few of the device's own settings. The first change of a key
// reads them; its reset, and the session's end, write what was read back.

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"golang.org/x/text/language"
)

// The API levels the version-dependent settings need.
const (
	androidAPITimezone = 31 // cmd time_zone_detector (Android 12)
	androidAPILocale   = 33 // per-app locales (Android 13)
	androidAPIContrast = 34 // contrast_level (Android 14)
)

// androidTimezoneWait is how long a new time zone has to show in
// persist.sys.timezone, read every androidTimezonePoll.
var (
	androidTimezoneWait = 2 * time.Second
	androidTimezonePoll = 100 * time.Millisecond
)

// androidShellTimeout bounds one shell call of a step.
var androidShellTimeout = 20 * time.Second

// androidEmulationKeys are the keys Android takes, in the order they are
// written and restored.
var androidEmulationKeys = []string{flow.EmulationTimezone, flow.EmulationLocale, flow.FeatureReducedMotion, flow.FeatureContrast, flow.FeatureColorScheme}

// noSetting is what `settings get` prints for a setting that is not there.
const noSetting = "null"

// errAndroidAppGone is a per-app locale of an app that is not installed.
var errAndroidAppGone = errors.New("the app is not installed")

// androidContextShell is an AndroidShell whose calls can end with a context.
type androidContextShell interface {
	ShellContext(ctx context.Context, cmd string) (string, error)
}

// AndroidEmulationDevice is what an emulation needs of its driver.
type AndroidEmulationDevice struct {
	Shell    AndroidShell  // nil without adb access
	APILevel string        // ro.build.version.sdk
	App      func() string // the app the driver last launched, if any
	// Context is the driver's own, for the calls of a step.
	Context func() context.Context
}

// run runs one command until ctx ends, where the shell can.
func (d AndroidEmulationDevice) run(ctx context.Context, cmd string) (string, error) {
	var out string
	var err error
	if sh, ok := d.Shell.(androidContextShell); ok {
		out, err = sh.ShellContext(ctx, cmd)
	} else {
		out, err = d.Shell.Shell(cmd)
	}
	if err == nil {
		err = shellFailure(out)
	}
	return out, err
}

// androidStart is what the device had before a key's first change: the
// values its setting holds, and for the locale the app they are for.
type androidStart struct {
	app    string
	values []string
}

// AndroidEmulation implements DeviceEmulator over adb. Both adb drivers
// embed it, and set EmulationDevice.
type AndroidEmulation struct {
	// EmulationDevice answers the device as the driver has it now.
	EmulationDevice func() AndroidEmulationDevice

	emulationGate
	state  flow.DeviceEmulation
	starts map[string]androidStart
}

var _ DeviceEmulator = (*AndroidEmulation)(nil)

func (e *AndroidEmulation) device() AndroidEmulationDevice {
	if e.EmulationDevice == nil {
		return AndroidEmulationDevice{}
	}
	return e.EmulationDevice()
}

func (d AndroidEmulationDevice) api() int {
	n, _ := strconv.Atoi(strings.TrimSpace(d.APILevel))
	return n
}

// androidSetting is one key's settings on the device.
type androidSetting struct {
	// query prints the values, and parse reads them.
	query string
	parse func(out string) ([]string, error)
	// write is the command that sets the values, joined with && so that
	// its exit status tells a part that failed.
	write func(values []string) string
	// settles marks a setting that shows some time after its write.
	settles bool
}

// setting is key's settings; app is the locale's.
func (d AndroidEmulationDevice) setting(key, app string) androidSetting {
	switch key {
	case flow.EmulationTimezone:
		return androidTimezoneSetting
	case flow.EmulationLocale:
		return androidLocaleSetting(app)
	case flow.FeatureReducedMotion:
		return androidSettings("global", "window_animation_scale", "transition_animation_scale", "animator_duration_scale")
	case flow.FeatureContrast:
		if d.api() >= androidAPIContrast {
			return androidSettings("secure", "high_text_contrast_enabled", "contrast_level")
		}
		return androidSettings("secure", "high_text_contrast_enabled")
	default:
		return androidNightSetting
	}
}

// androidSettings are settings of one `settings` namespace. A value of
// "null" is a setting that is not there, and is written by deleting it.
func androidSettings(namespace string, names ...string) androidSetting {
	queries := make([]string, len(names))
	for i, name := range names {
		queries[i] = fmt.Sprintf("settings get %s %s", namespace, name)
	}
	return androidSetting{
		query: strings.Join(queries, " && "),
		parse: func(out string) ([]string, error) { return shellLines(out, len(names)) },
		write: func(values []string) string {
			cmds := make([]string, len(names))
			for i, name := range names {
				cmds[i] = fmt.Sprintf("settings put %s %s %s", namespace, name, ShellQuote(values[i]))
				if values[i] == noSetting {
					cmds[i] = fmt.Sprintf("settings delete %s %s", namespace, name)
				}
			}
			return strings.Join(cmds, " && ")
		},
	}
}

// androidNightSetting holds the night mode by name. A mode the device has no
// name for cannot be written back: it is held as "no", since it reads as
// light (ParseAndroidNightMode).
var androidNightSetting = androidSetting{
	query: AndroidDarkModeQuery,
	parse: func(out string) ([]string, error) {
		name, err := AndroidNightModeName(out)
		if name == "unknown" {
			name = AndroidNightModeValue(false)
		}
		return []string{name}, err
	},
	write: func(values []string) string { return AndroidDarkModeQuery + " " + ShellQuote(values[0]) },
}

// androidTimezoneSetting holds the zone, then whether it is detected
// automatically. The shell user may not suggest a manual zone to
// time_zone_detector, on any Android version; it may set the zone through
// the alarm service, which answers nothing for a zone it does not know. A
// device without detection, or whose policy locks it, refuses even to turn
// off what is off, so detection is turned off only where it is on.
var androidTimezoneSetting = androidSetting{
	query: "getprop persist.sys.timezone && cmd time_zone_detector is_auto_detection_enabled",
	parse: func(out string) ([]string, error) {
		values, err := shellLines(out, 2)
		if err != nil {
			return nil, err
		}
		if values[0] == "" {
			values[0] = "GMT" // what a device that was never given a zone uses
		}
		if values[1] != "true" && values[1] != "false" {
			return nil, fmt.Errorf("unrecognized automatic time zone detection %q", values[1])
		}
		return values, nil
	},
	write: func(values []string) string {
		cmd := `test "$(cmd time_zone_detector is_auto_detection_enabled)" != true || ` +
			"cmd time_zone_detector set_auto_detection_enabled false && cmd alarm set-timezone " + ShellQuote(values[0])
		if values[1] == "true" {
			cmd += " && cmd time_zone_detector set_auto_detection_enabled true"
		}
		return cmd
	},
	settles: true,
}

// androidLocaleSetting holds an app's locale list, "" when it has none.
func androidLocaleSetting(app string) androidSetting {
	return androidSetting{
		query: "cmd locale get-app-locales " + ShellQuote(app),
		parse: func(out string) ([]string, error) {
			// Locales for com.example.app for user 0 are [de-DE,fr]
			if unknownPackage(out) {
				return nil, fmt.Errorf("%s: %w", app, errAndroidAppGone)
			}
			_, list, opened := strings.Cut(out, "[")
			list, _, closed := strings.Cut(list, "]")
			if !opened || !closed {
				return nil, fmt.Errorf("unrecognized app locales %q", strings.TrimSpace(out))
			}
			return []string{strings.ReplaceAll(list, " ", "")}, nil
		},
		write: func(values []string) string {
			cmd := "cmd locale set-app-locales " + ShellQuote(app)
			if values[0] != "" {
				cmd += " --locales " + ShellQuote(values[0])
			}
			return cmd
		},
	}
}

func unknownPackage(out string) bool { return strings.Contains(out, "Unknown package") }

// shellLines are the first n lines of out.
func shellLines(out string, n int) ([]string, error) {
	lines := strings.Split(strings.ReplaceAll(out, "\r", ""), "\n")
	if len(lines) < n {
		return nil, fmt.Errorf("expected %d lines, got %q", n, strings.TrimSpace(out))
	}
	lines = lines[:n]
	for i := range lines {
		lines[i] = strings.TrimSpace(lines[i])
	}
	return lines, nil
}

// androidHolds reports whether the values read are the ones written. While
// the zone is detected automatically the device may replace it at any time,
// and Android may spell a locale its own way.
func androidHolds(key string, got, want []string) bool {
	switch {
	case key == flow.EmulationTimezone && want[1] == "true":
		return got[1] == "true"
	case key == flow.EmulationLocale:
		return canonicalLocales(got[0]) == canonicalLocales(want[0])
	}
	return slices.Equal(got, want)
}

func canonicalLocales(list string) string {
	tags := strings.Split(list, ",")
	for i, t := range tags {
		if tag, err := language.Parse(t); err == nil {
			tags[i] = tag.String()
		}
	}
	return strings.Join(tags, ",")
}

// androidValues are the values that put want's key in force.
func (d AndroidEmulationDevice) androidValues(key string, want flow.DeviceEmulation) []string {
	switch key {
	case flow.EmulationTimezone:
		return []string{want.Timezone, "false"}
	case flow.EmulationLocale:
		return []string{want.Locale}
	case flow.FeatureReducedMotion:
		if want.MediaFeatures[key] == "reduce" {
			return []string{"0", "0", "0"}
		}
		return []string{"1", "1", "1"}
	case flow.FeatureContrast:
		values := []string{"0", "0.0"}
		if want.MediaFeatures[key] == "more" {
			values = []string{"1", "1.0"}
		}
		if d.api() < androidAPIContrast {
			return values[:1]
		}
		return values
	default:
		return []string{AndroidNightModeValue(want.MediaFeatures[key] == "dark")}
	}
}

// onlyKey is e with key alone.
func onlyKey(e flow.DeviceEmulation, key string) flow.DeviceEmulation {
	var out flow.DeviceEmulation
	switch key {
	case flow.EmulationTimezone:
		out.Timezone = e.Timezone
	case flow.EmulationLocale:
		out.Locale, out.AppID = e.Locale, e.AppID
	default:
		if v := e.MediaFeatures[key]; v != "" {
			out.MediaFeatures = map[string]string{key: v}
		}
	}
	return out
}

// context is the driver's own.
func (d AndroidEmulationDevice) context() context.Context {
	if d.Context == nil {
		return context.Background()
	}
	return d.Context()
}

// stepContext is the driver's context cut at androidShellTimeout: a step
// that hangs keeps the session from ending.
func (d AndroidEmulationDevice) stepContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(d.context(), androidShellTimeout)
}

// shell runs one command that reads, for a step.
func (e *AndroidEmulation) shell(d AndroidEmulationDevice, cmd string) (string, error) {
	if err := e.ready(); err != nil {
		return "", err
	}
	ctx, cancel := d.stepContext()
	defer cancel()
	return d.run(ctx, cmd)
}

// shellWrite runs one command that writes, for a step. The session's end
// waits for it.
func (e *AndroidEmulation) shellWrite(d AndroidEmulationDevice, cmd string) error {
	ctx, cancel := d.stepContext()
	defer cancel()
	ctx, finish, err := e.beginWrite(ctx)
	if err != nil {
		return err
	}
	defer finish()
	_, err = d.run(ctx, cmd)
	return err
}

// shellFailurePattern is a line that reports a failure: "Error: mode must be
// …", "java.lang.SecurityException: …", "Security exception: …". An app's
// name inside another line is not one.
var shellFailurePattern = regexp.MustCompile(`(?m)^\s*(Error|Exception|Security exception|[\w.$]+(Error|Exception)\b)`)

// shellFailure reads a failure out of a command's output: cmd can exit 0
// for one.
func shellFailure(out string) error {
	if shellFailurePattern.MatchString(out) {
		return errors.New(strings.TrimSpace(out))
	}
	return nil
}

// read reads key's values.
func (e *AndroidEmulation) read(d AndroidEmulationDevice, key, app string) ([]string, error) {
	s := d.setting(key, app)
	out, err := e.shell(d, s.query)
	if err == nil {
		var values []string
		if values, err = s.parse(out); err == nil {
			return values, nil
		}
	}
	return nil, fmt.Errorf("read %s: %w", key, err)
}

// write sets key's values and reads them back.
func (e *AndroidEmulation) write(d AndroidEmulationDevice, key, app string, values []string) error {
	s := d.setting(key, app)
	if err := e.shellWrite(d, s.write(values)); err != nil {
		return fmt.Errorf("set %s: %w", key, err)
	}
	deadline := time.Now().Add(androidTimezoneWait)
	for {
		got, err := e.read(d, key, app)
		if err != nil {
			return err
		}
		if androidHolds(key, got, values) {
			return nil
		}
		if !s.settles || time.Now().After(deadline) {
			return fmt.Errorf("set %s: the device has %s after %s was written", key, strings.Join(got, ", "), strings.Join(values, ", "))
		}
		time.Sleep(androidTimezonePoll)
	}
}

// start is what the device had before key's first change.
func (e *AndroidEmulation) start(key string) (androidStart, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s, ok := e.starts[key]
	return s, ok
}

// keepStart stores what the device had, so that the session's end undoes a
// write that is cut short.
func (e *AndroidEmulation) keepStart(key string, s androidStart) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ended {
		return ErrSessionEnding
	}
	if e.starts == nil {
		e.starts = map[string]androidStart{}
	}
	e.starts[key] = s
	return nil
}

// inForce records that key now holds what now names, nothing at all when it
// was reset.
func (e *AndroidEmulation) inForce(key string, now flow.DeviceEmulation) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ended {
		return
	}
	now = onlyKey(now, key)
	e.state = e.state.Without([]string{key}).Merge(now)
	if now.IsZero() {
		delete(e.starts, key)
	}
}

// apply puts want's key in force.
func (e *AndroidEmulation) apply(d AndroidEmulationDevice, key string, want flow.DeviceEmulation) error {
	app := ""
	if key == flow.EmulationLocale {
		app = want.AppID
	}
	start, changed := e.start(key)
	if changed && start.app != app {
		// One app holds the locale at a time.
		if err := e.restore(d, key); err != nil {
			return err
		}
		changed = false
	}
	if !changed {
		values, err := e.read(d, key, app)
		if err != nil {
			return err
		}
		if err := e.keepStart(key, androidStart{app: app, values: values}); err != nil {
			return err
		}
	}
	if err := e.write(d, key, app, d.androidValues(key, want)); err != nil {
		return err
	}
	e.inForce(key, want)
	return nil
}

// restore puts back what the device had before key's first change.
func (e *AndroidEmulation) restore(d AndroidEmulationDevice, key string) error {
	start, changed := e.start(key)
	if !changed {
		return nil
	}
	if err := e.write(d, key, start.app, start.values); err != nil && !errors.Is(err, errAndroidAppGone) {
		return err
	}
	e.inForce(key, flow.DeviceEmulation{})
	return nil
}

// change puts want in force, key by key. When the device refuses one, the
// keys this call had already written go back to what they were before it.
func (e *AndroidEmulation) change(d AndroidEmulationDevice, want flow.DeviceEmulation) error {
	before := e.DeviceEmulation()
	var written []string
	for _, key := range androidEmulationKeys {
		if onlyKey(want, key).IsZero() {
			continue
		}
		written = append(written, key)
		err := e.apply(d, key, want)
		if err == nil {
			continue
		}
		ctx, cancel := rollbackContext(d.context())
		defer cancel()
		d.Context = func() context.Context { return ctx }
		for _, k := range slices.Backward(written) {
			if errors.Is(err, ErrSessionEnding) {
				break // the end restores every key itself
			}
			undo := e.restore
			if !onlyKey(before, k).IsZero() {
				undo = func(d AndroidEmulationDevice, key string) error { return e.apply(d, key, before) }
			}
			if uerr := undo(d, k); uerr != nil {
				err = fmt.Errorf("%w (and %s was not put back: %w)", err, k, uerr)
			}
		}
		return err
	}
	return nil
}

// emulationResult is a step's answer.
func emulationResult(step flow.StepType, message string, err error) *CommandResult {
	var unsupported *UnsupportedError
	if errors.As(err, &unsupported) {
		return UnsupportedResult(unsupported.Msg)
	}
	var no *errIOSNoAppearance
	if errors.As(err, &no) {
		return UnsupportedResult(fmt.Sprintf("%s: this device does not support it: %v", step, err))
	}
	if err != nil {
		err = fmt.Errorf("%s: %w", step, err)
		return ErrorResult(err, err.Error())
	}
	return SuccessResult(message, nil)
}

// errNoAndroidShell is a step on a driver without adb.
var errNoAndroidShell = errors.New("needs adb access to the device")

// open is the device a step works on.
func (e *AndroidEmulation) open() (AndroidEmulationDevice, error) {
	d := e.device()
	if d.Shell == nil {
		return d, errNoAndroidShell
	}
	return d, e.ready()
}

// UnsupportedEmulation implements DeviceEmulator.
func (e *AndroidEmulation) UnsupportedEmulation(want flow.DeviceEmulation) ([]string, error) {
	d := e.device()
	if d.Shell == nil {
		return nil, errNoAndroidShell
	}
	var unsupported []string
	for _, key := range want.Keys() {
		switch key {
		case flow.EmulationTimezone:
			if d.api() < androidAPITimezone {
				unsupported = append(unsupported, key+" (needs Android 12)")
			}
		case flow.EmulationLocale:
			if d.api() < androidAPILocale {
				unsupported = append(unsupported, key+" (needs Android 13)")
			}
		case flow.FeatureReducedMotion, flow.FeatureColorScheme:
		case flow.FeatureContrast:
			if v := want.MediaFeatures[key]; v != "more" && v != "no-preference" {
				unsupported = append(unsupported, key+": "+v)
			}
		default:
			unsupported = append(unsupported, key)
		}
	}
	return unsupported, nil
}

// SetDeviceEmulation implements DeviceEmulator. A locale goes to the app
// want names, else to the one the driver last launched, else to sessionApp.
func (e *AndroidEmulation) SetDeviceEmulation(want flow.DeviceEmulation, sessionApp string) *CommandResult {
	d, err := e.open()
	if err == nil && want.Locale != "" {
		if want.AppID == "" {
			want.AppID = d.App()
		}
		if want.AppID == "" {
			want.AppID = sessionApp
		}
		switch {
		case want.AppID == "":
			err = &UsageError{Msg: "locale needs an app: name one with appId, or launch it first"}
		case !PackageNamePattern.MatchString(want.AppID):
			err = &UsageError{Msg: fmt.Sprintf("locale needs an Android package name as its appId, got %q", want.AppID)}
		}
	}
	if err == nil {
		err = e.change(d, want)
	}
	return emulationResult(flow.StepSetDeviceEmulation, "", err)
}

// ResetDeviceEmulation implements DeviceEmulator. A key that fails does not
// keep the others from their reset.
func (e *AndroidEmulation) ResetDeviceEmulation(keys []string) *CommandResult {
	d, err := e.open()
	if err != nil {
		return emulationResult(flow.StepResetDeviceEmulation, "", err)
	}
	var errs []error
	for _, key := range androidEmulationKeys {
		feature := slices.Contains(flow.MediaFeatureNames, key)
		if len(keys) > 0 && !slices.Contains(keys, key) && !(feature && slices.Contains(keys, flow.EmulationMediaFeatures)) {
			continue
		}
		if err := e.restore(d, key); err != nil {
			errs = append(errs, err)
		}
	}
	return emulationResult(flow.StepResetDeviceEmulation, "", errors.Join(errs...))
}

// DeviceEmulation implements DeviceEmulator.
func (e *AndroidEmulation) DeviceEmulation() flow.DeviceEmulation {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.state.Clone()
}

// EndDeviceEmulation implements DeviceEmulator. It restores every key in one
// shell call. A key that fails is named, and does not stop the others.
func (e *AndroidEmulation) EndDeviceEmulation(ctx context.Context) error {
	d := e.device()
	e.mu.Lock()
	starts, writing := e.starts, e.writing
	e.ended, e.starts, e.state = true, nil, flow.DeviceEmulation{}
	e.mu.Unlock()
	if len(starts) == 0 {
		return nil
	}
	writing.settle(ctx)
	var cmds []string
	for _, key := range androidEmulationKeys {
		if start, ok := starts[key]; ok {
			cmds = append(cmds, fmt.Sprintf("{ %s; } 2>&1 || echo 'Error: %s was not restored'", d.setting(key, start.app).write(start.values), key))
		}
	}
	_, err := d.run(ctx, strings.Join(cmds, "; "))
	return err
}

// SetDarkMode runs setDarkMode: prefers-color-scheme by another name.
func (e *AndroidEmulation) SetDarkMode(enabled bool) *CommandResult {
	d, err := e.open()
	if err == nil {
		err = e.change(d, colorScheme(enabled))
	}
	return emulationResult(flow.StepSetDarkMode, fmt.Sprintf("Set %s mode", DarkModeStateName(enabled)), err)
}

// ToggleDarkMode runs toggleDarkMode.
func (e *AndroidEmulation) ToggleDarkMode() *CommandResult {
	d, err := e.open()
	dark := false
	if err == nil {
		dark, err = e.darkMode(d)
	}
	if err == nil {
		err = e.change(d, colorScheme(!dark))
	}
	return emulationResult(flow.StepToggleDarkMode, fmt.Sprintf("Set %s mode", DarkModeStateName(!dark)), err)
}

func (e *AndroidEmulation) darkMode(d AndroidEmulationDevice) (bool, error) {
	out, err := e.shell(d, AndroidDarkModeQuery)
	if err != nil {
		return false, fmt.Errorf("read the night mode: %w", err)
	}
	return ParseAndroidNightMode(out)
}

func colorScheme(dark bool) flow.DeviceEmulation {
	return flow.DeviceEmulation{MediaFeatures: map[string]string{flow.FeatureColorScheme: DarkModeStateName(dark)}}
}
