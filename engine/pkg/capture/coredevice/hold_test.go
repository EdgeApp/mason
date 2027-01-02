package coredevice

import (
	"context"
	"errors"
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
