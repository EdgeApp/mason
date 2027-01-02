package coredevice

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const (
	// holdSession is how long one devicectl holds a tunnel. A hold whose
	// process was killed ends by then too.
	holdSession = time.Hour
	// holdName is a notification that nobody posts.
	holdName = "app.mason.hold"
)

// holdRetry and holdRetryMax bound the wait before the hold is taken
// again, which doubles while it fails at once. holdSwap is when the next
// devicectl joins a running one: before its end, so that the tunnel is held
// all the time. Tests shorten them.
var (
	holdSwap     = holdSession - time.Minute
	holdRetry    = time.Second
	holdRetryMax = 30 * time.Second
)

// holdOnce holds udid's tunnel until ctx ends or the session is over.
// Tests replace it.
var holdOnce = func(ctx context.Context, udid string) error {
	seconds := int(holdSession / time.Second)
	cmd := exec.CommandContext(ctx, "xcrun", "devicectl", "device", "notification", "observe", "--device", udid,
		"--name", holdName, "--session-timeout", strconv.Itoa(seconds), "--timeout", strconv.Itoa(seconds+10), "-q")
	cmd.Cancel = func() error { return cmd.Process.Signal(os.Interrupt) } // so that it gives the device back
	cmd.WaitDelay = 5 * time.Second
	return cmd.Run()
}

// HoldTunnel keeps udid's CoreDevice tunnel up until release: macOS drops
// one that nothing holds after about a second. It waits for a notification
// that nobody posts, which touches no app.
func HoldTunnel(udid string) (release func()) {
	ctx, cancel := context.WithCancel(context.Background())
	var all sync.WaitGroup
	hold := func() <-chan error {
		ended := make(chan error, 1)
		all.Add(1)
		go func() {
			defer all.Done()
			ended <- holdOnce(ctx, udid)
		}()
		return ended
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		wait := holdRetry
		for ctx.Err() == nil {
			start := time.Now()
			select {
			case <-time.After(holdSwap):
				wait = holdRetry
				continue // the next one starts while this one still holds
			case <-ctx.Done():
				return
			case err := <-hold():
				if ctx.Err() != nil {
					return
				}
				if time.Since(start) > holdRetryMax {
					wait = holdRetry
				}
				logger.Info("coredevice %s: the hold on its tunnel ended (%v); taking it again in %v", udid, err, wait)
			}
			select {
			case <-time.After(wait):
			case <-ctx.Done():
			}
			wait = min(2*wait, holdRetryMax)
		}
	}()
	return sync.OnceFunc(func() {
		cancel()
		<-done // no hold is started any more
		all.Wait()
	})
}
