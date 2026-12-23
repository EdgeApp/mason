package core

// maestro-d: the device emulation a driver applies for setDeviceEmulation,
// resetDeviceEmulation and getDeviceEmulation.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// DeviceEmulator is a driver that can emulate user preferences and device
// settings. The executor runs the three steps through it, and calls
// EndDeviceEmulation when a session that changed anything ends.
//
// A driver's setDarkMode and toggleDarkMode go through the same state: they
// are one more way to set prefers-color-scheme.
type DeviceEmulator interface {
	// UnsupportedEmulation lists the keys of want this device cannot
	// emulate, in a fixed order. It changes nothing.
	UnsupportedEmulation(want flow.DeviceEmulation) ([]string, error)
	// SetDeviceEmulation applies want. sessionApp is the app a per-app
	// locale goes to when want names none and the driver launched none.
	// A write the device refuses puts the keys this call had already
	// written back, and fails the step.
	SetDeviceEmulation(want flow.DeviceEmulation, sessionApp string) *CommandResult
	// ResetDeviceEmulation puts keys back to what the device had before
	// the session, every key when there are none.
	ResetDeviceEmulation(keys []string) *CommandResult
	// DeviceEmulation is what the session has in force. It answers at
	// once, even while a step is stuck.
	DeviceEmulation() flow.DeviceEmulation
	// EndDeviceEmulation puts everything back at the session's end, and is
	// final: no later step changes the device's emulation. Its device
	// calls run on ctx, never on the driver's own context.
	EndDeviceEmulation(ctx context.Context) error
}

// ErrSessionEnding is the failure of a step that would change the device's
// emulation once EndDeviceEmulation has run.
var ErrSessionEnding = errors.New("the session is ending")

// emulationWriteGrace is how long the session's end waits for the write a
// step has under way, and again once it has cut that write short.
var emulationWriteGrace = 2 * time.Second

// emulationGate closes a phone's emulation to its steps when the session
// ends, and keeps the end's writes behind the one a step has under way: a
// write that finished after them would undo the restore.
type emulationGate struct {
	// mu guards the fields below and those of the emulation that embeds the
	// gate, and is never held across a device call.
	mu      sync.Mutex
	ended   bool
	writing *emulationWrite // the step's write under way, if any
}

// emulationWrite is a device write whose answer is awaited.
type emulationWrite struct {
	cut  context.CancelFunc
	done chan struct{}
}

// ready fails once the session's end has run.
func (g *emulationGate) ready() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.ended {
		return ErrSessionEnding
	}
	return nil
}

// beginWrite opens a step's write, which runs on the context it answers and
// calls finish when the device has answered. A step makes one at a time.
func (g *emulationGate) beginWrite(ctx context.Context) (wctx context.Context, finish func(), err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.ended {
		return nil, nil, ErrSessionEnding
	}
	wctx, cut := context.WithCancel(ctx)
	w := &emulationWrite{cut: cut, done: make(chan struct{})}
	g.writing = w
	return wctx, func() { cut(); close(w.done) }, nil
}

// settle waits until w has returned, cutting it short after
// emulationWriteGrace. One that does not return even then is left behind.
func (w *emulationWrite) settle(ctx context.Context) {
	if w == nil {
		return
	}
	for range 2 {
		select {
		case <-w.done:
			return
		case <-time.After(emulationWriteGrace):
		case <-ctx.Done():
		}
		w.cut()
	}
	logger.Warn("device emulation: a write is still running at the session's end, and may land after the restore")
}

// emulationRollbackBound bounds all the calls that put back what a failed
// step had already changed.
var emulationRollbackBound = 20 * time.Second

// sessionContextKey is the context value of WithSessionContext.
type sessionContextKey struct{}

// WithSessionContext is ctx, a step's context, with the context of the
// session it runs in: a rollback outlives the first and not the second.
func WithSessionContext(ctx, session context.Context) context.Context {
	return context.WithValue(ctx, sessionContextKey{}, session)
}

// rollbackContext is the context a failed step undoes its writes on. The
// step may have failed because step, its own context, ended (a runFlow
// timeout, a client that went away), so the undo outlives that, within
// emulationRollbackBound. It ends with the session, whose end waits for the
// step and then restores every key itself.
func rollbackContext(step context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(step), emulationRollbackBound)
	session, ok := step.Value(sessionContextKey{}).(context.Context)
	if !ok {
		return ctx, cancel
	}
	stop := context.AfterFunc(session, cancel)
	return ctx, func() { stop(); cancel() }
}

// UnsupportedEmulationMessage is setDeviceEmulation's refusal of keys the
// device cannot emulate.
func UnsupportedEmulationMessage(platform string, keys []string) string {
	return fmt.Sprintf("setDeviceEmulation: this %s device cannot emulate %s; nothing was changed", platform, strings.Join(keys, ", "))
}
