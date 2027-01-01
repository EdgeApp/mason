// Package execbound runs a command under a time bound. maestro-d's device
// listings read adb and simctl on a path a hub gives each peer 3 s to
// answer, so no read may outlive its bound.
package execbound

import (
	"bytes"
	"errors"
	"os/exec"
	"time"
)

// ErrTimeout is the error of a command killed at its bound.
var ErrTimeout = errors.New("timed out")

// ListingTimeout bounds one listing by adb, simctl or the emulator, which a
// device discovery waits for. On a loaded host an answer takes seconds, so
// the bound only stops a tool that hangs. Tests shorten it.
var ListingTimeout = 30 * time.Second

// listingWaitDelay is how long Listing waits for the output of a command
// that has exited. A loaded host may read it late.
var listingWaitDelay = 5 * time.Second

// Listing runs cmd under ListingTimeout and returns what it printed. An
// output cut off is an error, since what is missing from a listing would be
// taken for gone.
func Listing(cmd *exec.Cmd) ([]byte, error) {
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.WaitDelay = listingWaitDelay
	err := run(cmd, ListingTimeout)
	return out.Bytes(), err
}

// waitDelay bounds the wait for a finished or killed command's output to
// close: its children (a wrapper script that does not exec the tool) may
// hold stdout open after it is gone.
const waitDelay = 100 * time.Millisecond

// Run starts cmd and waits for it, killing it once timeout passes. It
// returns cmd's own error, or ErrTimeout when it was killed. A command that
// exits 0 but leaves a child holding stdout succeeds: its output is
// complete, and only the wait for the child's copy of the pipe is cut off.
func Run(cmd *exec.Cmd, timeout time.Duration) error {
	cmd.WaitDelay = waitDelay
	err := run(cmd, timeout)
	if errors.Is(err, exec.ErrWaitDelay) {
		return nil
	}
	return err
}

// run is Run with cmd's own WaitDelay, and ErrWaitDelay for output cut off.
func run(cmd *exec.Cmd, timeout time.Duration) error {
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return err
	case <-time.After(timeout):
		_ = cmd.Process.Kill()
		<-done
		return ErrTimeout
	}
}
