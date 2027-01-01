//go:build !linux

package cdp

// noCoreDumps has nothing to do here: only Linux holds a crash back for one.
func noCoreDumps() error { return nil }
