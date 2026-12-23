package executor

// maestro-d: undoing, when a session ends, what it set on the device: a
// traffic shape has no expiry, and airplane mode, a display density, an iOS
// text size and an emulated setting outlive the session that set them.

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// cleanupBound bounds each undo. They run side by side, but for the traffic
// reset, which waits for airplane mode to go off, so the whole cleanup takes
// two bounds at most: inside a hub's lease-shutdown wait (10 s), and well
// under `stop`'s 30 s.
var cleanupBound = 4 * time.Second

// emulationEndBound bounds the end of a device emulation, which may first
// wait for a step's write and whose devicectl call can take several seconds
// on a phone reached over the network. It runs beside the other undos.
var emulationEndBound = 8 * time.Second

// sessionUndo is what a session set that its end must undo.
type sessionUndo struct {
	shaped   bool // a setTrafficShape call was sent, and no reset since
	airplane bool // setAirplaneMode or toggleAirplaneMode reached the driver
	density  bool // setDisplayDensity reached the driver, and no reset since
	textSize bool // setTextSize reached the driver, and no resetTextSize since
	// emulation: setDeviceEmulation, setDarkMode or toggleDarkMode reached
	// the driver, and no reset of every key since.
	emulation bool
}

// noteSet records a setTrafficShape that may have reached the shaper: any
// outcome but "nothing was sent" counts, since a failed call may still
// have applied.
func (u *sessionUndo) noteSet(err error) {
	var config *netshape.ConfigError
	var value *netshape.ValueError
	if errors.Is(err, netshape.ErrNotConfigured) || errors.As(err, &config) || errors.As(err, &value) {
		return // nothing was sent
	}
	u.shaped = true
}

// Cleanup undoes what the session set: Android airplane mode off, the
// display density reset, the iOS text size and the device emulation undone,
// and the device's resetTrafficShape call, each bounded and
// run on ctx rather than the session's (by now cancelled) base context. A
// failure is logged and never stops the rest of the teardown. The daemon
// calls it after cancelling the attach and before Close.
func (s *Session) Cleanup(ctx context.Context) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	// No step runs after this, so none queued behind the lock can redo what
	// the cleanup undoes before the session closes.
	s.ending = true
	fr := s.fr
	fr.stopSamplers() // maestro-d: nothing reads a sampler after this
	if !fr.undo.airplane && !fr.undo.density && !fr.undo.textSize && !fr.undo.emulation && !(fr.undo.shaped && fr.shaper != nil) {
		return // nothing to undo: the common case, with no driver call
	}
	// The teardown runs outside any step, so nothing else would contain a
	// driver panic here: each part recovers its own, logs it, and the rest
	// of the teardown goes on.
	id := s.cleanupDeviceID()
	undo := fr.undo
	fr.undo = sessionUndo{}
	var wg sync.WaitGroup
	run := func(what string, set bool, f func()) {
		if set {
			wg.Add(1)
			go func() {
				defer wg.Done()
				guardCleanup(id, what, f)
			}()
		}
	}
	run("resetDisplayDensity", undo.density, func() { s.cleanupDensity(ctx, id) })
	run("text size", undo.textSize, func() { s.cleanupTextSize(ctx, id) })
	run("device emulation", undo.emulation, func() { s.cleanupEmulation(ctx, id) })
	if undo.airplane {
		guardCleanup(id, "airplane mode off", func() { s.cleanupAirplane(ctx, id) })
	}
	// After airplane mode: a phone's shaper may need its network address.
	if undo.shaped && fr.shaper != nil {
		guardCleanup(id, "resetTrafficShape", func() { s.cleanupShape(ctx, id) })
	}
	wg.Wait()
}

// cleanupShape sends the device's resetTrafficShape call.
func (s *Session) cleanupShape(ctx context.Context, id string) {
	rctx, cancel := context.WithTimeout(ctx, cleanupBound)
	defer cancel()
	if _, err := s.fr.shaper.Reset(rctx); err != nil {
		logger.Warn("session end: %s: resetTrafficShape failed: %v", id, err)
		return
	}
	logger.Info("session end: %s: traffic shape reset", id)
}

// cleanupDeviceID names the device in the cleanup's log lines.
func (s *Session) cleanupDeviceID() (id string) {
	id = "device"
	defer func() {
		if r := recover(); r != nil {
			logger.Error("session end: GetPlatformInfo panicked: %v", r)
		}
	}()
	if info := s.fr.driver.GetPlatformInfo(); info != nil && info.DeviceID != "" {
		id = info.DeviceID
	}
	return id
}

// guardCleanup runs one part of the cleanup, containing a panic.
func guardCleanup(id, what string, f func()) {
	defer func() {
		if r := recover(); r != nil {
			logger.Error("session end: %s: %s panicked: %v", id, what, r)
		}
	}()
	f()
}

// cleanupAirplane turns airplane mode off. The Android drivers run it
// through adb with no context, so the bound is enforced here: a call still
// running when it ends is abandoned, and ends when adb returns.
func (s *Session) cleanupAirplane(ctx context.Context, id string) {
	fr := s.fr
	actx, cancel := context.WithTimeout(ctx, cleanupBound)
	defer cancel()
	fr.driver.SetContext(actx)
	defer fr.driver.SetContext(s.baseCtx)
	done := make(chan *core.CommandResult, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				done <- &core.CommandResult{Success: false, Message: fmt.Sprintf("driver panic: %v", r)}
			}
		}()
		done <- fr.driver.Execute(&flow.SetAirplaneModeStep{BaseStep: flow.BaseStep{StepType: flow.StepSetAirplaneMode}, Enabled: false})
	}()
	select {
	case r := <-done:
		if r == nil || !r.Success {
			logger.Warn("session end: %s: airplane mode off failed: %v", id, resultMessage(r))
			return
		}
		logger.Info("session end: %s: airplane mode off", id)
	case <-actx.Done():
		logger.Warn("session end: %s: airplane mode off did not answer within %s; abandoned", id, cleanupBound)
	}
}

// cleanupDensity puts the display density back. Like airplane mode it runs
// over adb with no context, so a call still running at the bound is
// abandoned.
func (s *Session) cleanupDensity(ctx context.Context, id string) {
	c, ok := core.Unwrap(s.fr.driver).(core.DisplayDensityController)
	if !ok {
		return
	}
	dctx, cancel := context.WithTimeout(ctx, cleanupBound)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				done <- fmt.Errorf("driver panic: %v", r)
			}
		}()
		done <- c.ResetDisplayDensity()
	}()
	select {
	case err := <-done:
		if err != nil {
			logger.Warn("session end: %s: resetDisplayDensity failed: %v", id, err)
			return
		}
		logger.Info("session end: %s: display density reset", id)
	case <-dctx.Done():
		logger.Warn("session end: %s: resetDisplayDensity did not answer within %s; abandoned", id, cleanupBound)
	}
}

// cleanupTextSize undoes setTextSize with the driver's EndTextSize (a
// simulator's one simctl set, a physical iPhone's one terminate), never
// resetTextSize, which on a physical iPhone relaunches the app. A call still
// running at the bound is abandoned.
func (s *Session) cleanupTextSize(ctx context.Context, id string) {
	c, ok := core.Unwrap(s.fr.driver).(core.TextSizeController)
	if !ok {
		return
	}
	tctx, cancel := context.WithTimeout(ctx, cleanupBound)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				done <- fmt.Errorf("driver panic: %v", r)
			}
		}()
		done <- c.EndTextSize()
	}()
	select {
	case err := <-done:
		if err != nil {
			logger.Warn("session end: %s: text size: %v", id, err)
			return
		}
		logger.Info("session end: %s: text size undone", id)
	case <-tctx.Done():
		logger.Warn("session end: %s: text size did not answer within %s; abandoned", id, cleanupBound)
	}
}

// cleanupEmulation puts back what the device had before the session
// emulated anything.
func (s *Session) cleanupEmulation(ctx context.Context, id string) {
	if _, ok := core.Unwrap(s.fr.driver).(core.DeviceEmulator); !ok {
		return
	}
	if err := EndDeviceEmulation(ctx, s.fr.driver); err != nil {
		logger.Warn("session end: %s: device emulation: %v", id, err)
		return
	}
	logger.Info("session end: %s: device emulation undone", id)
}

// EndDeviceEmulation ends driver's device emulation (core.DeviceEmulator),
// if it has any, and contains a panic. The restore runs on a context of
// emulationEndBound made from ctx: a session's own, which the driver still holds,
// is cancelled by its end. A call still running at the bound is abandoned.
func EndDeviceEmulation(ctx context.Context, driver core.Driver) error {
	e, ok := core.Unwrap(driver).(core.DeviceEmulator)
	if !ok {
		return nil
	}
	ectx, cancel := context.WithTimeout(ctx, emulationEndBound)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				done <- fmt.Errorf("driver panic: %v", r)
			}
		}()
		done <- e.EndDeviceEmulation(ectx)
	}()
	select {
	case err := <-done:
		return err
	case <-ectx.Done():
		return fmt.Errorf("no answer within %s; abandoned", emulationEndBound)
	}
}

func resultMessage(r *core.CommandResult) string {
	if r == nil {
		return "no result"
	}
	if r.Message != "" {
		return r.Message
	}
	if r.Error != nil {
		return r.Error.Error()
	}
	return "failed"
}
