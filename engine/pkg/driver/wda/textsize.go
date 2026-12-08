package wda

// maestro-d: setTextSize and resetTextSize (core.TextSizeController). A
// simulator's Dynamic Type is set for the whole simulator with simctl ui
// content_size; a physical iPhone has no such setting from the host, so the
// app under test is relaunched with -UIPreferredContentSizeCategoryName.

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// launchRecord is a launchApp: the app, its arguments and its environment.
type launchRecord struct {
	bundleID string
	args     []string
	env      map[string]string
}

// textSizeState is what setTextSize set and the session's end undoes.
type textSizeState struct {
	// Simulator: the size before the first set, read once, and the size
	// now set.
	start   *core.TextSize
	current string
	// Physical iPhone: the size every launch carries (empty: none) and the
	// apps launched with it, in order.
	size core.TextSize
	apps []string
}

const textSizeNoAppMessage = "on a physical iPhone setTextSize relaunches the app under test: launch it first or name appId"

// withTextSizeArg appends the size argument to a launch while a size is
// set on a physical iPhone, and notes the app for the session's end.
func (d *Driver) withTextSizeArg(bundleID string, args []string) []string {
	if d.isSimulator() || d.text.size.Category == "" {
		return args
	}
	if !slices.Contains(d.text.apps, bundleID) {
		d.text.apps = append(d.text.apps, bundleID)
	}
	return append(slices.Clone(args), core.TextSizeLaunchArgument, d.text.size.Category)
}

// SetTextSize sets size: for the whole simulator, or on a physical iPhone
// for appID (default: the app the session last launched), relaunching it.
func (d *Driver) SetTextSize(size core.TextSize, appID string) (core.TextSizeResult, error) {
	if d.isTV {
		return core.TextSizeResult{}, &core.UnsupportedError{Msg: "setTextSize: tvOS has no Dynamic Type to set"}
	}
	if d.isSimulator() {
		return d.setSimulatorTextSize(size)
	}
	bundleID := appID
	if bundleID == "" {
		bundleID = d.lastLaunch.bundleID
	}
	if bundleID == "" {
		return core.TextSizeResult{}, &core.UsageError{Msg: textSizeNoAppMessage}
	}
	previous := core.TextSizeDevice
	if d.text.size.Name != "" {
		previous = d.text.size.Name
	}
	// The size and the apps that took it stand only once the relaunch
	// succeeds: a failed step registers no undo, so a size left set would
	// ride on every later launchApp.
	was := textSizeState{size: d.text.size, apps: slices.Clone(d.text.apps)}
	d.text.size = size
	if err := d.relaunch(bundleID); err != nil {
		d.text.size, d.text.apps = was.size, was.apps
		return core.TextSizeResult{}, err
	}
	return core.TextSizeResult{Size: size.Name, Previous: previous, Scope: core.TextSizeScopeApp, AppID: bundleID}, nil
}

// ResetTextSize goes back to the starting size: the simulator's size before
// the first set, or on a physical iPhone the device's own, relaunching the
// app without the argument. With nothing set it changes nothing.
func (d *Driver) ResetTextSize() (core.TextSizeResult, error) {
	if d.isTV {
		return core.TextSizeResult{}, &core.UnsupportedError{Msg: "resetTextSize: tvOS has no Dynamic Type to set"}
	}
	if d.isSimulator() {
		return d.resetSimulatorTextSize()
	}
	if d.text.size.Category == "" {
		return core.TextSizeResult{Size: core.TextSizeDevice, Previous: core.TextSizeDevice, Scope: core.TextSizeScopeApp, AppID: d.lastLaunch.bundleID}, nil
	}
	previous := d.text.size.Name
	apps := d.text.apps
	d.text = textSizeState{}
	// The app last launched at the size is relaunched without it; any
	// other app that took the size is stopped, so its next launch has none.
	bundleID := d.lastLaunch.bundleID
	if !slices.Contains(apps, bundleID) && len(apps) > 0 {
		bundleID = apps[len(apps)-1]
	}
	for _, app := range apps {
		if app != bundleID {
			_ = d.terminateApp(app)
		}
	}
	if err := d.relaunch(bundleID); err != nil {
		// The size stays cleared, so later launches carry none, but the
		// apps stay noted: the session's end (EndTextSize) still stops an
		// app the failed relaunch may have left running at the size.
		d.text.apps = apps
		return core.TextSizeResult{}, err
	}
	return core.TextSizeResult{Size: core.TextSizeDevice, Previous: previous, Scope: core.TextSizeScopeApp, AppID: bundleID}, nil
}

// EndTextSize undoes the size when the session ends, without relaunching
// anything: a simulator's starting size is set with one simctl call (no
// read-back), and on a physical iPhone each app launched with the size is
// terminated, so the next launch by anyone follows the device's own size.
func (d *Driver) EndTextSize() error {
	if d.isSimulator() {
		if d.text.start == nil {
			return nil
		}
		start := *d.text.start
		d.text = textSizeState{}
		return d.simctlContentSize(start.Simctl)
	}
	apps := d.text.apps
	d.text = textSizeState{}
	var errs []error
	for _, app := range apps {
		if err := d.terminateApp(app); err != nil {
			errs = append(errs, fmt.Errorf("terminate %s: %w", app, err))
		}
	}
	return errors.Join(errs...)
}

// relaunch stops bundleID and launches it again with the arguments and
// environment of its last launchApp (none when the last launchApp was of
// another app), plus the size argument while one is set. d.lastLaunch is
// left as launchApp recorded it.
func (d *Driver) relaunch(bundleID string) error {
	var args []string
	var env map[string]string
	if d.lastLaunch.bundleID == bundleID {
		args, env = d.lastLaunch.args, d.lastLaunch.env
	}
	args = d.withTextSizeArg(bundleID, args)
	defer d.invalidateViewport()
	d.SetExpectedApp(bundleID)
	if r := d.launchInSession(bundleID, args, env, true, false); !r.Success {
		if r.Error != nil {
			return r.Error
		}
		return errors.New(r.Message)
	}
	return nil
}

func (d *Driver) setSimulatorTextSize(size core.TextSize) (core.TextSizeResult, error) {
	if d.text.start == nil {
		start, err := d.simctlReadContentSize()
		if err != nil {
			return core.TextSizeResult{}, err
		}
		d.text.start = &start
		d.text.current = start.Name
	}
	previous := d.text.current
	if err := d.simctlSetAndCheck(size); err != nil {
		return core.TextSizeResult{}, err
	}
	d.text.current = size.Name
	return core.TextSizeResult{Size: size.Name, Previous: previous, Scope: core.TextSizeScopeSimulator}, nil
}

func (d *Driver) resetSimulatorTextSize() (core.TextSizeResult, error) {
	if d.text.start == nil {
		cur, err := d.simctlReadContentSize()
		if err != nil {
			return core.TextSizeResult{}, err
		}
		return core.TextSizeResult{Size: cur.Name, Previous: cur.Name, Scope: core.TextSizeScopeSimulator}, nil
	}
	start := *d.text.start
	previous := d.text.current
	if err := d.simctlSetAndCheck(start); err != nil {
		return core.TextSizeResult{}, err
	}
	d.text = textSizeState{}
	return core.TextSizeResult{Size: start.Name, Previous: previous, Scope: core.TextSizeScopeSimulator}, nil
}

// simctlSetAndCheck sets the simulator's size and reads it back.
func (d *Driver) simctlSetAndCheck(size core.TextSize) error {
	if err := d.simctlContentSize(size.Simctl); err != nil {
		return err
	}
	got, err := d.simctlReadContentSize()
	if err != nil {
		return err
	}
	if got.Name != size.Name {
		return fmt.Errorf("simctl ui content_size: set %s, but the simulator reads %s", size.Simctl, got.Simctl)
	}
	return nil
}

// simctlContentSize sets the simulator's size (simctl ui content_size).
func (d *Driver) simctlContentSize(value string) error {
	if d.udid == "" {
		return errors.New("simctl ui content_size: the simulator's UDID is unknown")
	}
	if out, err := core.RunXcrun("simctl", "ui", d.udid, "content_size", value); err != nil {
		return fmt.Errorf("simctl ui content_size %s: %w: %s", value, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// simctlReadContentSize reads the simulator's size.
func (d *Driver) simctlReadContentSize() (core.TextSize, error) {
	if d.udid == "" {
		return core.TextSize{}, errors.New("simctl ui content_size: the simulator's UDID is unknown")
	}
	out, err := core.RunXcrun("simctl", "ui", d.udid, "content_size")
	if err != nil {
		return core.TextSize{}, fmt.Errorf("simctl ui content_size: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return core.TextSizeFromSimctl(string(out))
}
