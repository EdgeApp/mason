package daemon

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/flutter"
)

// hangingPhone is a phone whose log read ends with its context alone.
type hangingPhone struct{ reading atomic.Int32 }

func (p *hangingPhone) ShellContext(ctx context.Context, _ string) (string, error) {
	p.reading.Add(1)
	defer p.reading.Add(-1)
	<-ctx.Done()
	return "", ctx.Err()
}

func (p *hangingPhone) OpenPortForward(context.Context, string, int) (func() error, error) {
	return nil, errors.New("not reached")
}

// A detach and the daemon's stop end the look-up for a Flutter app that a
// step left in progress, and are over only after it.
func TestFlutterLookupEndsWithTheSession(t *testing.T) {
	for name, end := range map[string]func(*testEnv){
		"detach": func(env *testEnv) {
			if err := env.c.Detach(context.Background(), "d1"); err != nil {
				env.t.Fatal(err)
			}
		},
		"daemon stop": func(env *testEnv) {
			env.s.Shutdown("test")
			<-env.s.Done()
		},
	} {
		t.Run(name, func(t *testing.T) {
			env := newTestEnv(t, 0)
			phone := &hangingPhone{}
			var driver core.Driver
			newDriver := env.s.deps.NewDriver
			env.s.deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
				inner, info, cleanup, err := newDriver(ctx, id, cfg)
				if err != nil {
					return nil, info, nil, err
				}
				driver = flutter.Wrap(inner, nil, phone, cfg.AppID, "")
				return driver, info, func() { driver.(*flutter.FlutterDriver).Close(); cleanup() }, nil
			}
			env.attach("d1")
			step := &flow.AssertVisibleStep{Selector: flow.Selector{Text: "Native"}}
			step.StepType = flow.StepAssertVisible
			// A step may be over before its look-up has begun.
			for limit := time.Now().Add(5 * time.Second); phone.reading.Load() == 0; {
				if r := driver.Execute(step); !r.Success {
					t.Fatal(r.Error)
				}
				if time.Now().After(limit) {
					t.Fatal("no look-up began")
				}
			}
			start := time.Now()
			end(env)
			if n := phone.reading.Load(); n != 0 {
				t.Errorf("%d log reads left", n)
			}
			if took := time.Since(start); took > 10*time.Second {
				t.Errorf("the end took %v", took)
			}
		})
	}
}
