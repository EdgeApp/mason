package hubd

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// failDriverWith makes the next attaches' drivers fail with err, until the
// returned func is called.
func (e *prepEnv) failDriverWith(err error) (heal func()) {
	var healed atomic.Bool
	prev := e.s.deps.NewDriver
	e.s.deps.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
		if !healed.Load() {
			return nil, daemon.DriverInfo{}, nil, err
		}
		return prev(ctx, id, cfg)
	}
	return func() { healed.Store(true) }
}

var noStart = &daemon.DriverStartError{Err: errors.New("WDA start failed: " + notAnswering)}

// An attach whose driver does not start takes the iPhone out while its lease
// lasts; the lease's end prepares it before it is free, and it is ready again.
func TestDriverStart_TakesThePhoneOutUntilItIsPrepared(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	heal := env.failDriverWith(noStart)
	l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
	_, err := env.local.Attach(context.Background(), "IPHONE-1", *attachCfg)
	de := wantErrCode(t, err, daemon.CodeDeviceError)
	if want := "attach IPHONE-1: WDA start failed: " + notAnswering; de.Message != want {
		t.Errorf("the attach answered %q, want %q", de.Message, want)
	}
	env.wantReady("under the lease", "IPHONE-1", false)
	rec, _ := env.recOf("IPHONE-1")
	if rec.state != daemon.PrepFailed || rec.destination || env.destFailed("IPHONE-1") || !env.cd().wantedSince.IsZero() {
		t.Errorf("record %+v, reset %+v", rec, env.cd())
	}
	gate := make(chan struct{})
	env.setIOS(func(_ context.Context, _ string, attached func()) (map[string]any, error) {
		<-gate
		attached()
		return statusWithIP(iphoneIP), nil
	})
	if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.waitPrep("IPHONE-1", isState(daemon.PrepPreparing))
	env.wantReady("as the lease ends", "IPHONE-1", false)
	close(gate)
	heal()
	env.tornDown()
	env.wantReady("after the lease", "IPHONE-1", true)
	if d := env.device("IPHONE-1"); !d.Available || r.n.Load() != 0 {
		t.Errorf("after the lease %+v, %d resets", d, r.n.Load())
	}
}

// The same as the lease request's own attach: no lease is left, and a phone
// whose driver still does not start stays out until it does.
func TestDriverStart_InTheLeaseRequest(t *testing.T) {
	env := readyIPhone(t)
	heal := env.failDriverWith(noStart)
	env.setIOS(func(context.Context, string, func()) (map[string]any, error) {
		return nil, startErr("IPHONE-1", notAnswering)
	})
	_, err := env.local.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600, Attach: attachCfg})
	wantErrCode(t, err, daemon.CodeDeviceError)
	env.tornDown()
	d := env.device("IPHONE-1")
	env.wantReady("after the lease request", "IPHONE-1", false)
	env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): "+d.Prep.Reason)
	heal()
	env.works()
	env.clock.advance(5 * time.Minute)
	env.tickSettled()
	env.wantReady("once the driver starts", "IPHONE-1", true)
}

// An attach that works under the same lease makes the phone ready at once.
func TestDriverStart_TheNextAttachWorks(t *testing.T) {
	env := readyIPhone(t)
	heal := env.failDriverWith(noStart)
	env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
	_, err := env.local.Attach(context.Background(), "IPHONE-1", *attachCfg)
	wantErrCode(t, err, daemon.CodeDeviceError)
	env.wantReady("after the failed attach", "IPHONE-1", false)
	heal()
	env.attachUnderLease("IPHONE-1", false)
	env.wantReady("after the attach that worked", "IPHONE-1", true)
	if d := env.device("IPHONE-1"); d.Address == nil {
		t.Error("its address is gone")
	}
}

// What is the caller's takes no healthy iPhone out: an app that does not
// install, a build that fails, a lease or a request that ended.
func TestDriverStart_TheCallersFailureChangesNothing(t *testing.T) {
	env := readyIPhone(t)
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	for _, c := range []struct {
		what string
		ctx  context.Context
		err  error
	}{
		{"a bad app", context.Background(), errors.New("install app failed: the app is not signed for this device")},
		{"a failed build", context.Background(), errors.New("WDA build failed: no space left on device")},
		{"a cancelled lease", ended, noStart},
	} {
		ae := daemon.WrapErr(daemon.CodeDeviceError, fmt.Errorf("attach IPHONE-1: %w", c.err))
		env.s.prep.noteAttach(c.ctx, "IPHONE-1", ae)
		if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepReady || !r.retryAt.IsZero() {
			t.Errorf("%s: %+v", c.what, r)
		}
		env.wantReady("after "+c.what, "IPHONE-1", true)
	}
}

// A start failure leaves alone a phone that failed on its destination (USB
// recovery goes on), an Apple TV, and every iPhone of a hub with no team.
func TestDriverStart_LeavesOthersAlone(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	fail := func(id string) {
		env.s.prep.noteAttach(context.Background(), id, daemon.WrapErr(daemon.CodeDeviceError, fmt.Errorf("attach %s: %w", id, noStart)))
	}
	env.failOn("IPHONE-1", 1)
	fail("IPHONE-1")
	if r, _ := env.recOf("IPHONE-1"); !r.destination {
		t.Errorf("%+v", r)
	}
	fail("TV-1")
	env.wantReady("an Apple TV", "TV-1", true)
	env.s.prep.mu.Lock()
	env.s.prep.wdaTeam = func() bool { return false }
	env.s.prep.mu.Unlock()
	fail("IPHONE-2")
	env.wantReady("with no team", "IPHONE-2", true)
}

// A phone that had no record as its attach failed gets one that is failed.
func TestDriverStart_WithNoRecord(t *testing.T) {
	env := readyIPhone(t)
	if _, err := env.local.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600}); err != nil {
		t.Fatal(err)
	}
	env.setReady("IPHONE-1", false)
	env.listAll()
	env.s.prep.noteAttach(context.Background(), "IPHONE-1", daemon.WrapErr(daemon.CodeDeviceError, fmt.Errorf("attach IPHONE-1: %w", noStart)))
	env.setReady("IPHONE-1", true)
	env.listAll()
	env.wantReady("listed again", "IPHONE-1", false)
}
