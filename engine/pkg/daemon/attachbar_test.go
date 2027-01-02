package daemon

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// A barred device takes no attach: one under way is cancelled, and one that
// lands all the same is closed before the next may begin.
func TestBarAttach(t *testing.T) {
	env := newTestEnv(t, 0)
	base := env.s.deps.NewDriver
	refusal := func() *Error { return Errorf(CodeDeviceInUse, "barred") }
	ctx := context.Background()
	attach := func(cfg *AttachConfig) *Error {
		_, e := env.s.AttachDevice(ctx, "mock-1", cfg)
		return e
	}
	barred := func(when string, e *Error) {
		t.Helper()
		if e == nil || e.Message != "barred" {
			t.Errorf("%s: %v", when, e)
		}
		if env.s.getAttached("mock-1") != nil {
			t.Errorf("%s: a session is open", when)
		}
	}
	for name, obeys := range map[string]bool{"cancelled": true, "lands late": false} {
		begun, land := make(chan struct{}), make(chan struct{})
		env.s.deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
			close(begun)
			if obeys {
				<-ctx.Done()
				return nil, DriverInfo{}, nil, ctx.Err()
			}
			<-land
			return base(context.Background(), id, cfg)
		}
		before := atomic.LoadInt32(&env.cleanups)
		done := make(chan *Error, 1)
		go func() { done <- attach(&AttachConfig{}) }()
		<-begun
		lift := env.s.BarAttach("mock-1", refusal)
		barred(name+", a new one", attach(&AttachConfig{}))
		lift() // it is turned back all the same
		close(land)
		barred(name, <-done)
		if closed := atomic.LoadInt32(&env.cleanups) - before; (closed == 1) == obeys {
			t.Errorf("%s: %d sessions closed", name, closed)
		}
	}
	env.s.deps.NewDriver = base
	lift := env.s.BarAttach("mock-1", refusal)
	again := env.s.BarAttach("mock-1", refusal)
	lift() // an earlier bar's end leaves the later one
	barred("barred again", attach(&AttachConfig{}))
	// The hub's own sessions are not barred.
	if _, err := env.s.MaintenanceStatus(ctx, "mock-1", nil); !errors.Is(err, errNoWDA) {
		t.Errorf("a maintenance session: %v", err)
	}
	again()
	if e := attach(&AttachConfig{}); e != nil {
		t.Fatal(e)
	}
	// A bar leaves the session that is open.
	defer env.s.BarAttach("mock-1", refusal)()
	if env.s.getAttached("mock-1") == nil {
		t.Error("the bar closed a session")
	}
}
