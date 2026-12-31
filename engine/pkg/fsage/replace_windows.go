//go:build windows

package fsage

import (
	"errors"

	"golang.org/x/sys/windows"
)

// isHeld reports whether a rename was refused as it is while another handle
// holds the target. A read-only target or directory is refused with
// ERROR_ACCESS_DENIED too, and cannot be told apart.
func isHeld(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_SHARING_VIOLATION)
}
