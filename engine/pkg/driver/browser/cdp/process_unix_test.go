//go:build !windows

package cdp

import (
	"errors"
	"syscall"
)

// processAlive reports whether pid still exists.
func processAlive(pid int) bool {
	return !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)
}
