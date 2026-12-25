//go:build !darwin

package launchjob

import "context"

// Main does nothing: there is no launchd to start a supervisor.
func Main() {}

// Coalesced is false: only macOS coalesces a process tree's timers.
func Coalesced() bool { return false }

// Available answers ErrUnavailable.
func Available() error { return ErrUnavailable }

// Start answers ErrUnavailable.
func Start(context.Context, Spec) (*Process, error) { return nil, ErrUnavailable }

// Loaded is false.
func Loaded(string) bool { return false }

// Responsible is 0: only macOS holds a process responsible for another.
func Responsible(int) int { return 0 }
