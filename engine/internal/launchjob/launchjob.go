// Package launchjob runs one command under a transient launchd job whose
// ProcessType is Interactive.
//
// macOS coalesces the timers of a process tree that a launchd agent with no
// ProcessType started: a 16 ms sleep there takes 80 to 140 ms, and a program
// that paces itself with such timers, as Chrome paces its frames, runs at a
// few steps a second. Only an Interactive launchd job is free of it, so the
// command is started from one, with the caller's environment, directory,
// umask and file descriptors.
//
// The job's own program is this executable, run with a hidden argument (see
// Main). It is the job's supervisor: it starts the command, watches it and
// the caller, and takes the job out of launchd at the end. The command is
// made responsible for its own macOS privacy requests, so they name the
// command and not the supervisor.
//
// The command never outlives its job. It ends when the caller kills it, when
// the caller's process ends, when the supervisor ends, and when the job is
// booted out.
//
// On every system but macOS no job can be started: Coalesced is false, and
// Available and Start answer ErrUnavailable.
package launchjob

import (
	"errors"
	"fmt"
	"os"
	"sync"
)

// ErrUnavailable means that the job itself could not be made, so the command
// is not running. An error that starting the command gave is not one. The
// next job may work, unless the error is also ErrUnsupported.
var ErrUnavailable = errors.New("no Interactive launchd job")

// ErrUnsupported is an ErrUnavailable whose cause lasts as long as this
// process: no job of its can ever be made.
var ErrUnsupported = fmt.Errorf("%w from this process", ErrUnavailable)

// Spec is the command a job runs.
type Spec struct {
	Path string   // the program, as a path; PATH is not searched
	Args []string // its arguments, without the program's name
	Env  []string // its whole environment; nil is this process's own
	// Dir is its working directory; "" is this process's own, or / when
	// that has been removed.
	Dir string

	// Output is the command's stdout and stderr; nil discards them. Its
	// stdin is empty.
	Output *os.File
	// ExtraFiles are the command's file descriptors 3, 4, and so on. They
	// and Output stay the caller's to close, once Start has returned.
	ExtraFiles []*os.File
}

// Process is a command running in its job.
type Process struct {
	label  string
	pid    int
	exited chan struct{}
	kill   func() // SIGKILL to the job's process group

	mu     sync.Mutex // Kill against the closing of exited
	killed bool       // Kill has signalled
}

// PID is the command's own process id.
func (p *Process) PID() int { return p.pid }

// Label is the job's launchd label.
func (p *Process) Label() string { return p.label }

// Exited closes once the command has ended, however it ended.
func (p *Process) Exited() <-chan struct{} { return p.exited }

// Kill ends the command and every process it left in its process group, and
// does not wait for them: Exited says when the command is gone. After that
// it does nothing.
func (p *Process) Kill() {
	p.mu.Lock()
	defer p.mu.Unlock()
	select {
	case <-p.exited:
	default:
		p.killed = true
		p.kill()
	}
}
