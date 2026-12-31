package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Where a browser runs. macOS coalesces the timers of a process tree that a
// launchd agent with no ProcessType started, and Chrome paces its frames
// with such timers: video in a page then plays at a few frames a second. A
// daemon in such a tree starts Chrome in an Interactive launchd job of its
// own (internal/launchjob); every other daemon starts it directly, and so
// does one whose job fails. See
// docs/daemon/README.md#browsers-and-macos-timer-coalescing.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/launchjob"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/launcher/flags"
)

// envBrowserJob set to "off" in the daemon's environment keeps its browsers
// out of launchd jobs.
const envBrowserJob = "MAESTRO_D_BROWSER_JOB"

// jobFailuresAllowed is how many launches in a row may fail in a job, or get
// none, and then succeed directly before this process stops using jobs.
const jobFailuresAllowed = 2

// jobProcess is a command running in a job: a *launchjob.Process, or a fake
// in tests.
type jobProcess interface {
	PID() int
	Label() string
	Exited() <-chan struct{}
	Kill()
}

// browserJobs decides whether a browser runs in a job, and remembers how
// this process's jobs went.
type browserJobs struct {
	coalesced func() bool
	available func() error
	start     func(ctx context.Context, s launchjob.Spec) (jobProcess, error)

	mu     sync.Mutex
	off    bool // jobs do not work here
	warned bool
	failed int // launches in a row whose job failed and that then succeeded directly

	// failures is how often failed was added to. A launch adds to it only
	// when that has not changed since the launch began, so launches that
	// overlap and meet one stall count once.
	failures int
}

// jobs is this process's; tests replace it.
var jobs = newBrowserJobs()

func newBrowserJobs() *browserJobs {
	return &browserJobs{
		coalesced: launchjob.Coalesced,
		available: launchjob.Available,
		start: func(ctx context.Context, s launchjob.Spec) (jobProcess, error) {
			p, err := launchjob.Start(ctx, s)
			if err != nil {
				return nil, err
			}
			return p, nil
		},
	}
}

// use reports whether the next browser is to run in a job, and the failures
// before it, which launched takes.
func (j *browserJobs) use() (inJob bool, failures int) {
	j.mu.Lock()
	off, failures := j.off, j.failures
	j.mu.Unlock()
	if off || os.Getenv(envBrowserJob) == "off" || !j.coalesced() {
		return false, failures
	}
	if err := j.available(); err != nil {
		j.warn(err)
		return false, failures
	}
	return true, failures
}

// jobWarning takes the reason and which browsers are launched directly.
const jobWarning = "[browser] macOS is coalescing this daemon's timers, so video in its browsers plays at a few frames a second; " +
	"the browser could not run in a launchd job: %v. Launching %s directly"

// warn logs, once per process, why a browser with coalesced timers is
// launched directly.
func (j *browserJobs) warn(reason error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.warned {
		return
	}
	j.warned = true
	log.Printf(jobWarning, reason, "it")
}

// giveUp makes every later launch of this process direct, and logs that
// once, whatever warn has logged.
func (j *browserJobs) giveUp(reason error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.off {
		return
	}
	j.off = true
	log.Printf(jobWarning, reason, "it and every later one")
}

// launched counts a launch that succeeded: in its job when jobErr is nil,
// else directly after its job failed with jobErr. failures is what use
// answered it.
func (j *browserJobs) launched(failures int, jobErr error) {
	j.mu.Lock()
	switch {
	case jobErr == nil:
		j.failed = 0
	case failures == j.failures:
		j.failed++
		j.failures++
	}
	giveUp := j.failed >= jobFailuresAllowed
	j.mu.Unlock()
	if giveUp {
		j.giveUp(jobErr)
	}
}

// launchRetrying starts a browser from a fresh newLauncher(), in a job when
// jobs.use says so. start kills a browser that has not given what it is
// awaited for (its DevTools address or answer) within launchTimeout; its
// temporary profile is removed when owned, and the launch is made again, up
// to launchAttempts in all. Any other error is returned at once. In a
// direct launch with a DevTools port, only the wait for a started browser's
// address is ended by that limit (launchBrowser).
//
// A browser that fails in a job, however it fails, used up one attempt, and
// the attempts after it are direct. A job that could not be made at all used
// up none: the same attempt is made directly. Either way the launch counts
// as one whose job failed (jobs.launched), since a busy Mac can cause both;
// only a cause that lasts as long as this process ends its use of jobs at
// once.
func launchRetrying(newLauncher func() *launcher.Launcher, ownsProfile bool, awaited string,
	start func(ctx context.Context, l *launcher.Launcher, inJob bool) error) error {
	inJob, failures := jobs.use()
	var jobErr error // what failed in the job
	for attempt := 1; ; attempt++ {
		l := newLauncher()
		run := func() error {
			ctx, cancel := context.WithTimeout(context.Background(), launchTimeout)
			defer cancel()
			return start(ctx, l, inJob)
		}
		err := run()
		if inJob && errors.Is(err, launchjob.ErrUnavailable) {
			if errors.Is(err, launchjob.ErrUnsupported) {
				jobs.giveUp(err)
			} else {
				jobErr = err
				log.Printf("[browser] The browser got no launchd job: %v (attempt %d of %d); launching it directly", err, attempt, launchAttempts)
			}
			inJob = false
			err = run()
		}
		if err == nil {
			if inJob || jobErr != nil {
				jobs.launched(failures, jobErr)
			}
			return nil
		}
		if ownsProfile {
			removeProfileDir(l)
		}
		timedOut := errors.Is(err, context.DeadlineExceeded)
		if !timedOut && (!inJob || attempt >= launchAttempts) {
			return fmt.Errorf("failed to launch browser: %w", err)
		}
		if attempt >= launchAttempts {
			return fmt.Errorf("failed to launch browser: no %s within %s in %d attempts: %w",
				awaited, launchTimeout, attempt, err)
		}
		if timedOut {
			err = fmt.Errorf("no %s within %s: %w", awaited, launchTimeout, err)
		}
		if inJob {
			inJob, jobErr = false, err
			log.Printf("[browser] The browser failed in its launchd job: %v (attempt %d of %d); launching it directly", err, attempt, launchAttempts)
			continue
		}
		log.Printf("[browser] The browser gave %v (attempt %d of %d); launching again", err, attempt, launchAttempts)
	}
}

// browserProcess is a browser this package started itself, in a job or
// directly. It is the profileLauncher of one with a DevTools port, and part
// of a pipeBrowser.
type browserProcess struct {
	pid  int
	dir  string        // the user-data-dir
	gone chan struct{} // closed once the browser itself has exited
	exit chan struct{} // closed once its output is read too, which a process it left behind can hold open
	// ended is how a browser started directly ended, such as "signal:
	// segmentation fault"; it is set once gone is closed.
	ended string
	kill  func()
}

// startProcess starts the browser l describes, in a job when inJob is set.
// What it prints goes to output, and files are its descriptors 3 and up. In
// a job ctx bounds the start; it ends nothing after that.
func startProcess(ctx context.Context, l *launcher.Launcher, inJob bool, output io.Writer, files ...*os.File) (*browserProcess, error) {
	bin := l.Get(flags.Bin)
	if bin == "" {
		return nil, errors.New("no browser binary")
	}
	env, _ := l.GetFlags(flags.Env) // nil is this process's own
	p := &browserProcess{dir: l.Get(flags.UserDataDir), gone: make(chan struct{}), exit: make(chan struct{})}
	if inJob {
		return p, p.startInJob(ctx, launchjob.Spec{Path: bin, Args: l.FormatArgs(), Env: env, Dir: l.Get(flags.WorkingDir), ExtraFiles: files}, output)
	}
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(bin, l.FormatArgs()...)
	cmd.ExtraFiles = files
	cmd.Dir = l.Get(flags.WorkingDir)
	cmd.Env = env
	cmd.Stdout, cmd.Stderr = w, w
	setProcessGroup(cmd)
	err = cmd.Start()
	_ = w.Close()
	if err != nil {
		_ = r.Close()
		return nil, err
	}
	p.pid = cmd.Process.Pid
	p.kill = func() {
		killProcessGroup(p.pid)
		if proc, err := os.FindProcess(p.pid); err == nil {
			_ = proc.Kill()
		}
	}
	go func() {
		_ = cmd.Wait()
		p.ended = cmd.ProcessState.String()
		close(p.gone)
	}()
	go func() {
		_, _ = io.Copy(output, r)
		_ = r.Close()
		<-p.gone
		close(p.exit)
	}()
	return p, nil
}

// lastOutputWait bounds the reading of what a browser printed before it
// exited, should a process it left behind still hold its output open.
const lastOutputWait = time.Second

// startInJob starts the browser s describes in a job, copying its output for
// as long as it runs.
func (p *browserProcess) startInJob(ctx context.Context, s launchjob.Spec, output io.Writer) error {
	r, w, err := os.Pipe()
	if err != nil {
		return err
	}
	s.Output = w
	job, err := jobs.start(ctx, s)
	_ = w.Close()
	if err != nil {
		_ = r.Close()
		return err
	}
	log.Printf("[browser] macOS is coalescing this daemon's timers; running the browser in an Interactive launchd job (%s)", job.Label())
	p.pid, p.kill = job.PID(), job.Kill
	copied := make(chan struct{})
	go func() {
		_, _ = io.Copy(output, r)
		close(copied)
	}()
	go func() {
		<-job.Exited()
		close(p.gone)
		select {
		case <-copied:
		case <-time.After(lastOutputWait):
		}
		_ = r.Close()
		close(p.exit)
	}()
	return nil
}

// PID is the browser's process id.
func (p *browserProcess) PID() int { return p.pid }

// Kill kills the browser and its helpers.
func (p *browserProcess) Kill() { p.kill() }

// Cleanup waits for the browser to exit and removes its profile directory.
func (p *browserProcess) Cleanup() {
	<-p.exit
	if p.dir != "" {
		_ = os.RemoveAll(p.dir)
	}
}

// Get answers the user-data-dir, the one flag removeProfileDir reads.
func (p *browserProcess) Get(name flags.Flag) string {
	if name == flags.UserDataDir {
		return p.dir
	}
	return ""
}

// exitsWithin waits, up to wait, for a killed browser to exit, so that its
// profile is not removed under it.
func (p *browserProcess) exitsWithin(wait time.Duration) bool {
	select {
	case <-p.exit:
		return true
	case <-time.After(wait):
		return false
	}
}

// startPortBrowser starts the browser l describes in a job and answers its
// control URL, as go-rod's Launch does for a direct launch. On any error the
// browser it started is killed; its profile is left to the caller.
func startPortBrowser(ctx context.Context, l *launcher.Launcher) (*browserProcess, string, error) {
	printed := launcher.NewURLParser().Context(ctx)
	p, err := startProcess(ctx, l, true, printed)
	if err != nil {
		return nil, "", err
	}
	controlURL, err := p.controlURL(ctx, printed)
	if err != nil {
		p.Kill()
		p.exitsWithin(cleanupWait)
		return nil, "", err
	}
	return p, controlURL, nil
}

// controlURL waits, up to ctx, for the browser to print its DevTools address
// and to answer on it.
func (p *browserProcess) controlURL(ctx context.Context, printed *launcher.URLParser) (string, error) {
	var address string
	select {
	case address = <-printed.URL:
	case <-p.exit:
		return "", printed.Err()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	type answer struct {
		url string
		err error
	}
	answered := make(chan answer, 1)
	go func() {
		var a answer
		// ResolveURL panics on an answer cut short.
		if err := rod.Try(func() { a.url, a.err = launcher.ResolveURL(address) }); err != nil {
			a.err = err
		}
		answered <- a
	}()
	select {
	case a := <-answered:
		return a.url, a.err
	case <-ctx.Done():
		return "", ctx.Err()
	}
}
