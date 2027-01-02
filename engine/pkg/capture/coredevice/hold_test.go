package coredevice

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestHoldTunnel(t *testing.T) {
	stub(t, &holdRetry, time.Millisecond)
	stub(t, &holdRetryMax, 4*time.Millisecond)
	calls := make(chan string, 100)
	n := 0
	stub(t, &holdOnce, func(ctx context.Context, udid string) error {
		calls <- udid
		if n++; n <= 5 {
			return errors.New("no device")
		}
		<-ctx.Done()
		return ctx.Err()
	})
	release := HoldTunnel(fakeUDID)
	for range 6 {
		if got := <-calls; got != fakeUDID {
			t.Errorf("held %s", got)
		}
	}
	release()
	release()
	if len(calls) != 0 {
		t.Errorf("%d holds after the release", len(calls))
	}
}

// The next hold is taken while the one before still holds, and a release
// ends them both.
func TestHoldTunnel_NoGapBetweenHolds(t *testing.T) {
	stub(t, &holdSwap, 5*time.Millisecond)
	var holding atomic.Int32
	both := make(chan struct{})
	stub(t, &holdOnce, func(ctx context.Context, _ string) error {
		if holding.Add(1) == 2 {
			close(both)
		}
		<-ctx.Done()
		holding.Add(-1)
		return ctx.Err()
	})
	release := HoldTunnel(fakeUDID)
	select {
	case <-both:
	case <-time.After(10 * time.Second):
		t.Error("the first hold was never joined by the next")
	}
	release()
	if n := holding.Load(); n != 0 {
		t.Errorf("%d holds after the release", n)
	}
}
