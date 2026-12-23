package core

// maestro-d: setDeviceEmulation, resetDeviceEmulation and
// getDeviceEmulation on iOS, and setDarkMode, toggleDarkMode, assertDarkMode
// and assertLightMode, which share their state: simctl on a simulator,
// devicectl on a physical iPhone or iPad.
//
// The first change of a key reads what the device has; its reset, and the
// session's end, write that back.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// iosRunnerRestoreWait bounds the runner's part in a restore, which simctl or
// devicectl does without it.
var iosRunnerRestoreWait = 3 * time.Second

// iosEmulationKeys are the keys iOS takes, in the order they are written.
var iosEmulationKeys = []string{flow.FeatureReducedMotion, flow.FeatureContrast, flow.FeatureColorScheme}

// iosDevicectlTimeout bounds one devicectl call of a step.
var iosDevicectlTimeout = 20 * time.Second

// The values a key has on the device. Reduced motion has a third one on a
// simulator, iosNotSet.
const (
	iosOn     = "on"
	iosOff    = "off"
	iosNotSet = ""
)

// A simulator keeps Reduce Motion in a preference; the notifications tell
// the processes that are running, whose accessibility library caches it.
const (
	iosMotionDomain = "com.apple.Accessibility"
	iosMotionKey    = "ReduceMotionEnabled"
	iosMotionCache  = "com.apple.accessibility.cache.reduce.motion"
	iosMotionStatus = "com.apple.accessibility.reduce.motion.status"
)

// iosNoDefault is what `defaults` prints for a key or a domain that is not
// there.
var iosNoDefault = regexp.MustCompile(`does not exist|not found`)

// iosNoAppearance matches devicectl's answers when it has no appearance
// command, or the device does not take one. A command that names only options
// it does not know is told that at least one must be specified.
var iosNoAppearance = regexp.MustCompile(`(?i)unknown (option|subcommand)|unexpected argument|at least one of --.* must be specified|capability\b.*\bnot\b.*\bsupported`)

// errIOSNoAppearance is a phone whose appearance devicectl cannot read or
// change. A step that meets it answers UNSUPPORTED (emulationResult).
type errIOSNoAppearance struct{ devicectl string }

func (e *errIOSNoAppearance) Error() string { return "devicectl: " + e.devicectl }

// ordinaryError is err as a plain failure when it holds an
// errIOSNoAppearance. UNSUPPORTED says that nothing was changed, so once a
// setting could not be put back no error of the step may answer it.
func ordinaryError(err error) error {
	var no *errIOSNoAppearance
	if errors.As(err, &no) {
		return errors.New(err.Error())
	}
	return err
}

// IOSEmulationDevice is what an emulation needs of its driver.
type IOSEmulationDevice struct {
	UDID      string
	Simulator bool
	TV        bool
	// Context is the driver's own, for the calls of a step.
	Context func() context.Context
	// ReadDark and WriteDark read and write the colour scheme; without
	// them it goes through simctl or devicectl.
	ReadDark  func(ctx context.Context) (bool, error)
	WriteDark func(ctx context.Context, dark bool) error
}

// IOSEmulation implements DeviceEmulator through simctl and devicectl. Both
// iOS drivers embed it, and set EmulationDevice.
type IOSEmulation struct {
	// EmulationDevice answers the device the driver is for.
	EmulationDevice func() IOSEmulationDevice

	emulationGate
	state  flow.DeviceEmulation
	starts map[string]string // key -> what the device had before its first change
}

var _ DeviceEmulator = (*IOSEmulation)(nil)

// iosCalls makes device calls on ctx, each one after ready allows it.
type iosCalls struct {
	IOSEmulationDevice
	ctx   context.Context
	ready func() error // nil: always
}

func (c iosCalls) check() error {
	if c.ready == nil {
		return nil
	}
	return c.ready()
}

func (c iosCalls) xcrun(args ...string) (string, error) {
	if err := c.check(); err != nil {
		return "", err
	}
	out, err := RunXcrunContext(c.ctx, args...)
	text := strings.TrimSpace(string(out))
	if err != nil {
		return text, fmt.Errorf("%w: %s", err, text)
	}
	return text, nil
}

// iosAppearance is devicectl's appearance record; a field it does not
// report stays nil.
type iosAppearance struct {
	ReduceMotion *struct {
		Enabled *bool `json:"enabled"`
	} `json:"reduceMotion"`
	IncreaseContrast   *bool   `json:"increaseContrast"`
	UserInterfaceStyle *string `json:"userInterfaceStyle"`
}

func (c iosCalls) devicectl(args ...string) (iosAppearance, error) {
	var doc struct {
		Result iosAppearance `json:"result"`
	}
	if err := c.check(); err != nil {
		return doc.Result, err
	}
	data, err := RunDevicectlJSON(c.ctx, iosDevicectlTimeout, args...)
	if err != nil {
		for line := range strings.Lines(err.Error()) {
			if at := iosNoAppearance.FindStringIndex(line); at != nil {
				return doc.Result, &errIOSNoAppearance{strings.TrimSpace(line[at[0]:])}
			}
		}
		return doc.Result, err
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return doc.Result, fmt.Errorf("devicectl output: %w", err)
	}
	return doc.Result, nil
}

func iosSwitch(on bool) string {
	if on {
		return iosOn
	}
	return iosOff
}

// throughDevicectl reports whether devicectl holds key.
func (d IOSEmulationDevice) throughDevicectl(key string) bool {
	return !d.Simulator && (key != flow.FeatureColorScheme || d.ReadDark == nil)
}

// groups are keys in the sets that one write each takes: one devicectl
// command for all of a phone's.
func (d IOSEmulationDevice) groups(keys []string) [][]string {
	var phone []string
	var groups [][]string
	for _, key := range iosEmulationKeys {
		switch {
		case !slices.Contains(keys, key):
		case d.throughDevicectl(key):
			phone = append(phone, key)
		default:
			groups = append(groups, []string{key})
		}
	}
	if len(phone) > 0 {
		groups = append(groups, phone)
	}
	return groups
}

// read reads what the device has for keys.
func (c iosCalls) read(keys []string) (map[string]string, error) {
	values := map[string]string{}
	var phone *iosAppearance
	for _, key := range keys {
		if c.throughDevicectl(key) {
			if phone == nil {
				a, err := c.devicectl("device", "info", "appearance", "--device", c.UDID)
				if err != nil {
					return nil, err
				}
				phone = &a
			}
			v, err := phone.value(key)
			if err != nil {
				return nil, err
			}
			values[key] = v
			continue
		}
		v, err := c.readSimulator(key)
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", key, err)
		}
		values[key] = v
	}
	return values, nil
}

// value is key's value in a.
func (a *iosAppearance) value(key string) (string, error) {
	switch key {
	case flow.FeatureReducedMotion:
		if a.ReduceMotion != nil && a.ReduceMotion.Enabled != nil {
			return iosSwitch(*a.ReduceMotion.Enabled), nil
		}
		return "", &errIOSNoAppearance{"no reduceMotion in the device's appearance"}
	case flow.FeatureContrast:
		if a.IncreaseContrast != nil {
			return iosSwitch(*a.IncreaseContrast), nil
		}
		return "", &errIOSNoAppearance{"no increaseContrast in the device's appearance"}
	default:
		if a.UserInterfaceStyle != nil {
			dark, err := ParseIOSAppearance(*a.UserInterfaceStyle)
			return IOSAppearanceValue(dark), err
		}
		return "", &errIOSNoAppearance{"no userInterfaceStyle in the device's appearance"}
	}
}

// readSimulator reads one key of a simulator, or the colour scheme through
// the driver's own function.
func (c iosCalls) readSimulator(key string) (string, error) {
	switch key {
	case flow.FeatureReducedMotion:
		out, err := c.xcrun("simctl", "spawn", c.UDID, "defaults", "read", iosMotionDomain, iosMotionKey)
		if err != nil {
			if iosNoDefault.MatchString(out) {
				return iosNotSet, nil
			}
			return "", err
		}
		switch out {
		case "1":
			return iosOn, nil
		case "0":
			return iosOff, nil
		}
		return "", fmt.Errorf("unrecognized %s %q", iosMotionKey, out)
	case flow.FeatureContrast:
		out, err := c.xcrun("simctl", "ui", c.UDID, "increase_contrast")
		if err != nil {
			return "", err
		}
		switch out {
		case "enabled":
			return iosOn, nil
		case "disabled":
			return iosOff, nil
		case "unsupported":
			// Its runtime has no such setting. This read comes before a
			// call's first write.
			return "", &UnsupportedError{Msg: UnsupportedEmulationMessage("ios", []string{key})}
		}
		return "", fmt.Errorf("unrecognized increase_contrast %q", out)
	default:
		if c.ReadDark != nil {
			if err := c.check(); err != nil {
				return "", err
			}
			dark, err := c.ReadDark(c.ctx)
			return IOSAppearanceValue(dark), err
		}
		out, err := c.xcrun("simctl", "ui", c.UDID, "appearance")
		if err != nil {
			return "", err
		}
		dark, err := ParseIOSAppearance(out)
		return IOSAppearanceValue(dark), err
	}
}

// write writes the values of one group (groups).
func (c iosCalls) write(group []string, values map[string]string) error {
	if !c.throughDevicectl(group[0]) {
		if err := c.writeSimulator(group[0], values[group[0]]); err != nil {
			return fmt.Errorf("set %s: %w", group[0], err)
		}
		return nil
	}
	args := []string{"device", "settings", "appearance", "--device", c.UDID}
	for _, key := range group {
		option := map[string]string{
			flow.FeatureReducedMotion: "--reduce-motion",
			flow.FeatureContrast:      "--increase-contrast",
			flow.FeatureColorScheme:   "--mode",
		}[key]
		args = append(args, option, values[key])
	}
	if _, err := c.devicectl(args...); err != nil {
		return fmt.Errorf("set %s: %w", strings.Join(group, ", "), err)
	}
	return nil
}

// restore writes one group at the session's end. A runner that has died is
// a common reason for one: the colour scheme then goes back through simctl,
// a phone's through devicectl.
func (c iosCalls) restore(group []string, starts map[string]string) error {
	if c.WriteDark != nil && group[0] == flow.FeatureColorScheme {
		runner := c
		ctx, cancel := context.WithTimeout(c.ctx, iosRunnerRestoreWait)
		defer cancel()
		runner.ctx = ctx
		err := runner.write(group, starts)
		if err == nil {
			return nil
		}
		logger.Warn("device emulation: %s: the runner did not put the appearance back, xcrun does: %v", c.UDID, err)
		c.ReadDark, c.WriteDark = nil, nil
	}
	return c.write(group, starts)
}

// writeSimulator writes one key of a simulator, or the colour scheme
// through the driver's own function.
func (c iosCalls) writeSimulator(key, value string) error {
	var err error
	switch key {
	case flow.FeatureReducedMotion:
		if value == iosNotSet {
			var out string
			out, err = c.xcrun("simctl", "spawn", c.UDID, "defaults", "delete", iosMotionDomain, iosMotionKey)
			if err != nil && iosNoDefault.MatchString(out) {
				err = nil
			}
		} else {
			_, err = c.xcrun("simctl", "spawn", c.UDID, "defaults", "write", iosMotionDomain, iosMotionKey, "-bool", fmt.Sprint(value == iosOn))
		}
		if err == nil {
			_, err = c.xcrun("simctl", "spawn", c.UDID, "notifyutil", "-p", iosMotionCache, "-p", iosMotionStatus)
		}
	case flow.FeatureContrast:
		state := "disabled"
		if value == iosOn {
			state = "enabled"
		}
		_, err = c.xcrun("simctl", "ui", c.UDID, "increase_contrast", state)
	default:
		if c.WriteDark == nil {
			_, err = c.xcrun("simctl", "ui", c.UDID, "appearance", value)
		} else if err = c.check(); err == nil {
			err = c.WriteDark(c.ctx, value == IOSAppearanceValue(true))
		}
	}
	return err
}

// iosValue is the value that puts a feature's value in force.
func iosValue(key, feature string) string {
	switch key {
	case flow.FeatureReducedMotion:
		return iosSwitch(feature == "reduce")
	case flow.FeatureContrast:
		return iosSwitch(feature == "more")
	default:
		return feature
	}
}

func (e *IOSEmulation) device() IOSEmulationDevice {
	if e.EmulationDevice == nil {
		return IOSEmulationDevice{}
	}
	return e.EmulationDevice()
}

// open is the device a step's calls go to.
func (e *IOSEmulation) open() (iosCalls, error) {
	c := iosCalls{IOSEmulationDevice: e.device(), ctx: context.Background(), ready: e.ready}
	if c.Context != nil {
		c.ctx = c.Context()
	}
	if c.UDID == "" {
		return c, errors.New("needs the device's UDID")
	}
	return c, e.ready()
}

// startScheme reads the colour scheme to put back, where devicectl does not
// hold it. When the runner does not tell, xcrun is asked: simctl for a
// simulator, devicectl for a phone. An appearance a simulator cannot tell at
// all is no reason not to set one: it is put back as light, a simulator's own
// default. A phone's is someone's choice, and the step fails.
func (c iosCalls) startScheme() (string, error) {
	scheme := []string{flow.FeatureColorScheme}
	// A read that was cut short tells nothing of the device.
	cut := func(err error) bool { return errors.Is(err, ErrSessionEnding) || c.ctx.Err() != nil }
	start, err := c.read(scheme)
	if err != nil && !cut(err) && c.ReadDark != nil {
		logger.Warn("device emulation: %s: the runner did not tell the appearance, xcrun is asked: %v", c.UDID, err)
		runner := err
		c.ReadDark = nil
		var no *errIOSNoAppearance
		if start, err = c.read(scheme); errors.As(err, &no) {
			// The phone takes the scheme through its runner, which failed.
			err = fmt.Errorf("read %s: %w (and %v)", scheme[0], runner, no)
		}
	}
	if err != nil && !cut(err) && c.Simulator {
		logger.Warn("device emulation: %s: the appearance cannot be read, and will be put back as light: %v", c.UDID, err)
		return IOSAppearanceValue(false), nil
	}
	return start[scheme[0]], err
}

// keepStarts reads and stores what the device has for those of keys that
// this session has not changed, so that its end undoes a write that is cut
// short.
func (e *IOSEmulation) keepStarts(c iosCalls, keys []string) error {
	e.mu.Lock()
	missing := slices.DeleteFunc(slices.Clone(keys), func(key string) bool {
		_, ok := e.starts[key]
		return ok
	})
	e.mu.Unlock()
	scheme := []string{flow.FeatureColorScheme}
	unsure := slices.Contains(missing, scheme[0]) && !c.throughDevicectl(scheme[0])
	if unsure {
		missing = slices.DeleteFunc(missing, func(key string) bool { return key == scheme[0] })
	}
	values, err := c.read(missing)
	if err != nil {
		return err
	}
	if unsure {
		start, err := c.startScheme()
		if err != nil {
			return err
		}
		values[scheme[0]] = start
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ended {
		return ErrSessionEnding
	}
	if e.starts == nil {
		e.starts = map[string]string{}
	}
	maps.Copy(e.starts, values)
	return nil
}

// inForce records that the keys of group now hold what now names, nothing
// at all when they were reset.
func (e *IOSEmulation) inForce(group []string, now flow.DeviceEmulation) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.ended {
		return
	}
	for _, key := range group {
		only := onlyKey(now, key)
		e.state = e.state.Without([]string{key}).Merge(only)
		if only.IsZero() {
			delete(e.starts, key)
		}
	}
}

// writeStep is c.write for a step. The session's end waits for it.
func (e *IOSEmulation) writeStep(c iosCalls, group []string, values map[string]string) error {
	ctx, finish, err := e.beginWrite(c.ctx)
	if err != nil {
		return err
	}
	defer finish()
	c.ctx = ctx
	return c.write(group, values)
}

// putBack writes group's keys as before has them, or as the device had them
// before the session.
func (e *IOSEmulation) putBack(c iosCalls, group []string, before flow.DeviceEmulation) error {
	e.mu.Lock()
	values := map[string]string{}
	for _, key := range group {
		values[key] = e.starts[key]
		if feature := before.MediaFeatures[key]; feature != "" {
			values[key] = iosValue(key, feature)
		}
	}
	e.mu.Unlock()
	if err := e.writeStep(c, group, values); err != nil {
		return err
	}
	e.inForce(group, before)
	return nil
}

// change puts want in force. When the device refuses a write, the keys this
// call has written go back to what they were before it.
func (e *IOSEmulation) change(c iosCalls, want flow.DeviceEmulation) error {
	before := e.DeviceEmulation()
	keys := want.Keys()
	if err := e.keepStarts(c, keys); err != nil {
		return err
	}
	values := map[string]string{}
	for _, key := range keys {
		values[key] = iosValue(key, want.MediaFeatures[key])
	}
	var written [][]string
	for _, group := range c.groups(keys) {
		written = append(written, group)
		err := e.writeStep(c, group, values)
		if err == nil {
			e.inForce(group, want)
			continue
		}
		ctx, cancel := rollbackContext(c.ctx)
		defer cancel()
		c.ctx = ctx
		var no *errIOSNoAppearance
		if errors.As(err, &no) {
			// devicectl refused the command, so this group is as it was.
			written = written[:len(written)-1]
			e.inForce(group, before)
		}
		for _, g := range slices.Backward(written) {
			if errors.Is(err, ErrSessionEnding) {
				break // the end restores every key itself
			}
			if uerr := e.putBack(c, g, before); uerr != nil {
				err = fmt.Errorf("%w (and %s was not put back: %w)", ordinaryError(err), strings.Join(g, ", "), ordinaryError(uerr))
			}
		}
		return err
	}
	return nil
}

// UnsupportedEmulation implements DeviceEmulator. A phone is asked through
// devicectl for the keys that take it, which tells whether it can change them.
func (e *IOSEmulation) UnsupportedEmulation(want flow.DeviceEmulation) ([]string, error) {
	c, err := e.open()
	if err != nil {
		return nil, err
	}
	refused := map[string]string{} // key -> how the message names it
	var asked []string             // keys that take devicectl
	for _, key := range want.Keys() {
		v := want.MediaFeatures[key]
		switch {
		case c.TV || !slices.Contains(iosEmulationKeys, key):
			refused[key] = key
		case key == flow.FeatureContrast && v != "more" && v != "no-preference":
			refused[key] = key + ": " + v
		case c.throughDevicectl(key):
			asked = append(asked, key)
		}
	}
	if len(asked) > 0 {
		_, err := c.read(asked)
		var no *errIOSNoAppearance
		if err != nil && !errors.As(err, &no) {
			return nil, err
		}
		if no != nil {
			for _, key := range asked {
				refused[key] = key
			}
			last := asked[len(asked)-1]
			refused[last] = fmt.Sprintf("%s (%s)", last, no)
		}
	}
	var unsupported []string
	for _, key := range want.Keys() {
		if name, ok := refused[key]; ok {
			unsupported = append(unsupported, name)
		}
	}
	return unsupported, nil
}

// SetDeviceEmulation implements DeviceEmulator.
func (e *IOSEmulation) SetDeviceEmulation(want flow.DeviceEmulation, _ string) *CommandResult {
	c, err := e.open()
	if err == nil {
		err = e.change(c, want)
	}
	return emulationResult(flow.StepSetDeviceEmulation, "", err)
}

// ResetDeviceEmulation implements DeviceEmulator. A key that fails does not
// keep the others from their reset.
func (e *IOSEmulation) ResetDeviceEmulation(keys []string) *CommandResult {
	c, err := e.open()
	if err != nil {
		return emulationResult(flow.StepResetDeviceEmulation, "", err)
	}
	all := len(keys) == 0 || slices.Contains(keys, flow.EmulationMediaFeatures)
	e.mu.Lock()
	var changed []string
	for key := range e.starts {
		if all || slices.Contains(keys, key) {
			changed = append(changed, key)
		}
	}
	e.mu.Unlock()
	var errs []error
	for _, group := range c.groups(changed) {
		errs = append(errs, e.putBack(c, group, flow.DeviceEmulation{}))
	}
	return emulationResult(flow.StepResetDeviceEmulation, "", ordinaryError(errors.Join(errs...)))
}

// DeviceEmulation implements DeviceEmulator.
func (e *IOSEmulation) DeviceEmulation() flow.DeviceEmulation {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.state.Clone()
}

// EndDeviceEmulation implements DeviceEmulator. A simulator's keys are
// restored side by side, so that simctl, at a second or more a call, fits
// the end's bound.
func (e *IOSEmulation) EndDeviceEmulation(ctx context.Context) error {
	c := iosCalls{IOSEmulationDevice: e.device(), ctx: ctx}
	e.mu.Lock()
	starts, writing := e.starts, e.writing
	e.ended, e.starts, e.state = true, nil, flow.DeviceEmulation{}
	e.mu.Unlock()
	if len(starts) == 0 {
		return nil
	}
	writing.settle(ctx)
	groups := c.groups(slices.Collect(maps.Keys(starts)))
	errs := make([]error, len(groups))
	var wg sync.WaitGroup
	for i, group := range groups {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = c.restore(group, starts)
		}()
	}
	wg.Wait()
	return errors.Join(errs...)
}

// openAppearance is the device the appearance step works on: any but a
// physical Apple TV.
func (e *IOSEmulation) openAppearance(step flow.StepType) (iosCalls, error) {
	c, err := e.open()
	if err == nil && c.TV && !c.Simulator {
		err = &UnsupportedError{Msg: string(step) + ": not supported on a physical Apple TV"}
	}
	return c, err
}

// darkMode reads the colour scheme.
func (c iosCalls) darkMode() (bool, error) {
	values, err := c.read([]string{flow.FeatureColorScheme})
	return values[flow.FeatureColorScheme] == IOSAppearanceValue(true), err
}

// SetDarkMode runs setDarkMode: prefers-color-scheme by another name.
func (e *IOSEmulation) SetDarkMode(enabled bool) *CommandResult {
	c, err := e.openAppearance(flow.StepSetDarkMode)
	if err == nil {
		err = e.change(c, colorScheme(enabled))
	}
	return emulationResult(flow.StepSetDarkMode, fmt.Sprintf("Set %s mode", DarkModeStateName(enabled)), err)
}

// ToggleDarkMode runs toggleDarkMode.
func (e *IOSEmulation) ToggleDarkMode() *CommandResult {
	c, err := e.openAppearance(flow.StepToggleDarkMode)
	dark := false
	if err == nil {
		dark, err = c.darkMode()
	}
	if err == nil {
		err = e.change(c, colorScheme(!dark))
	}
	return emulationResult(flow.StepToggleDarkMode, fmt.Sprintf("Set %s mode", DarkModeStateName(!dark)), err)
}

// AssertDarkMode runs assertDarkMode (want true) and assertLightMode.
func (e *IOSEmulation) AssertDarkMode(want bool) *CommandResult {
	step := flow.StepAssertLightMode
	if want {
		step = flow.StepAssertDarkMode
	}
	c, err := e.openAppearance(step)
	got := false
	if err == nil {
		got, err = c.darkMode()
	}
	if err == nil && got != want {
		err = DarkModeAssertionError(want, got)
		return ErrorResult(err, err.Error())
	}
	return emulationResult(step, fmt.Sprintf("Device is in %s mode", DarkModeStateName(want)), err)
}
