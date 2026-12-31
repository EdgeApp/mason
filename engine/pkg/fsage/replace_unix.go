//go:build !windows

package fsage

// isHeld is false: an open file is no bar to replacing it here.
func isHeld(error) bool { return false }
