// Package browsers is a hub's browser pool: the browser devices Mason's
// engine offers, by capability set, on what a real Chrome on this computer
// can do. The pool keeps the last probe (the cdp driver's Probe) in
// <home>/browser-probe.json and probes again only at the hub's start, on a
// Re-check, and when a lease sees another browser version or GPU driver
// than the probe did. It never probes on a timer. A probe that timed out
// (cdp's Inconclusive) replaces no probe that found a browser: a loaded host
// keeps the sets it offered.
package browsers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// EnvStartProbe set to off holds off the probe at the hub's start: the
// start loads the stored result and probes nothing, while Re-check and the
// fingerprint rule still probe. It is a test switch; nothing in Mason sets
// it.
const EnvStartProbe = "MAESTRO_D_BROWSER_START_PROBE"

// ProbeFile is the stored probe, in the engine's home.
const ProbeFile = "browser-probe.json"

// LastOKFile is the last probe that found a browser, in the engine's home
// beside ProbeFile: a browser a durable lease holds attaches with it after
// an engine restart, though the stored probe failed (8.harness-review.4).
const LastOKFile = "browser-probe-ok.json"

// Probe triggers, as the engine log names them.
const (
	TriggerStart       = "start"
	TriggerRecheck     = "recheck"
	TriggerFingerprint = "fingerprint"
)

// inconclusiveBackoff is how long a fingerprint whose probe was
// inconclusive starts no other: the host is loaded, and each lease's
// browser reports the same fingerprint again.
const inconclusiveBackoff = 5 * time.Minute

// believeTimeouts inconclusive probes of the start and Re-check in a row,
// over believeTimeoutsAfter at least, are believed: a loaded host answers one
// in that time, and a browser that hangs, as after a driver update, never
// does. A run ends with a conclusive probe, with a lease's GPU browser that
// reports in, which does not hang, and after timeoutsApart without another.
const (
	believeTimeouts      = 3
	believeTimeoutsAfter = time.Hour
	timeoutsApart        = 24 * time.Hour
)

// Set is a capability set: its name, the prefix of its devices' ids, and
// the features each of its browsers offers.
type Set struct {
	Name     string
	Prefix   string
	Label    string
	Features []string
}

// Sets are the four capability sets, least capable first.
var Sets = []Set{
	{Name: "generic", Prefix: "browser-generic-", Label: "Generic"},
	{Name: "gpu", Prefix: "browser-gpu-", Label: "GPU", Features: []string{"gpu"}},
	{Name: "videoDecode", Prefix: "browser-video-", Label: "GPU + video decode", Features: []string{"gpu", "videoDecode"}},
	{Name: "hevc", Prefix: "browser-hevc-", Label: "GPU + video decode + HEVC", Features: []string{"gpu", "videoDecode", "hevc"}},
}

// Count is set's count in b.
func (s Set) Count(b netshape.Browsers) int {
	switch s.Name {
	case "generic":
		return b.Generic
	case "gpu":
		return b.GPU
	case "videoDecode":
		return b.VideoDecode
	case "hevc":
		return b.HEVC
	}
	return 0
}

// Supported are the sets r supports: generic when it found a browser, then
// each set whose features it all detected. A failed probe, and none, offer
// nothing.
func Supported(r *cdp.ProbeResult) []string {
	if r == nil || r.State != cdp.ProbeOK {
		return []string{}
	}
	detected := map[string]bool{"gpu": r.GPU, "videoDecode": r.VideoDecode, "hevc": r.HEVC}
	out := []string{}
	for _, s := range Sets {
		if !slices.ContainsFunc(s.Features, func(f string) bool { return !detected[f] }) {
			out = append(out, s.Name)
		}
	}
	return out
}

// Options are a pool's dependencies.
type Options struct {
	// Home is the engine's home, where the probe is stored.
	Home string
	// Counts reads config.json's browsers block, live; nil is all zeros.
	Counts func() netshape.Browsers
	// Probe is cdp.Probe, or a fake in tests.
	Probe func(context.Context, cdp.ProbeOptions) cdp.ProbeResult
	// Changed, when set, is called after a probe that changed the
	// supported sets, so the hub publishes its devices again.
	Changed func()
	// Logf is the engine log (logger.Info when nil).
	Logf func(format string, args ...any)
	// Now is the clock (time.Now when nil).
	Now func() time.Time
}

// observed is what a lease's browser reported: its fingerprint and that
// one's version, or for a GPU-off browser its version alone. The zero value
// is a probe no browser asked for.
type observed struct {
	fingerprint, version string
}

// inconclusive is the last inconclusive probe a browser's report started,
// and when it ended.
type inconclusive struct {
	observed
	at time.Time
}

// Pool is a hub's browser pool. Every probe belongs to the pool's
// lifetime: it runs on the hub's run context, never a request's, and Close
// cancels it and waits for it.
type Pool struct {
	o Options

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu   sync.Mutex
	last *cdp.ProbeResult // the last finished probe, stored or run
	// lastOK is the last probe that found a browser: a browser a live
	// lease or attach holds still attaches with its binary and backend
	// after a later probe failed (Attach).
	lastOK *cdp.ProbeResult
	// lastGPU is the last ok probe that found the GPU: a held browser of
	// a GPU set keeps its backend after a later probe did not find it.
	lastGPU *cdp.ProbeResult
	// inconclusive holds off another probe for the same report; a
	// conclusive probe clears it.
	inconclusive inconclusive
	// timeouts is the run of inconclusive probes that believeTimeouts
	// counts.
	timeouts struct {
		n           int
		since, last time.Time
	}
	running bool
	closed  bool
	held    func(id string) bool // Bind's; nil until then
}

// New is a pool that has probed nothing yet: Start loads the stored probe.
func New(o Options) *Pool {
	if o.Logf == nil {
		o.Logf = logger.Info
	}
	if o.Counts == nil {
		o.Counts = func() netshape.Browsers { return netshape.Browsers{} }
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	p := &Pool{o: o}
	p.ctx, p.cancel = context.WithCancel(context.Background())
	return p
}

// path is the stored probe's file.
func (p *Pool) path() string { return filepath.Join(p.o.Home, ProbeFile) }

// okPath is the stored last ok probe's file.
func (p *Pool) okPath() string { return filepath.Join(p.o.Home, LastOKFile) }

// load reads a stored probe: nil when the file is missing or unreadable
// (logged).
func (p *Pool) load(path string) *cdp.ProbeResult {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	var r cdp.ProbeResult
	if err == nil {
		err = json.Unmarshal(data, &r)
	}
	if err != nil {
		p.o.Logf("browser probe: ignoring %s: %v", path, err)
		return nil
	}
	return &r
}

// Start loads the stored probe and ties the pool's probes to ctx, the
// hub's run context: when it ends, a running probe is cancelled. It
// starts no probe: Ready does, once the hub serves. It loads the last ok
// probe whatever the stored probe holds, even when that file is missing
// (9.harness-review.5).
func (p *Pool) Start(ctx context.Context) {
	context.AfterFunc(ctx, p.cancel)
	last := p.load(p.path())
	ok := last
	if last == nil || last.State != cdp.ProbeOK {
		ok = p.load(p.okPath())
		if ok != nil && ok.State != cdp.ProbeOK {
			ok = nil
		}
	}
	p.mu.Lock()
	if p.last == nil && p.lastOK == nil {
		p.last, p.lastOK = last, ok
		if ok != nil && ok.GPU {
			p.lastGPU = ok
		}
	}
	p.mu.Unlock()
}

// Ready starts the probe of the hub's start, unless EnvStartProbe is off.
func (p *Pool) Ready() {
	if os.Getenv(EnvStartProbe) == "off" {
		p.o.Logf("browser probe at start held off (%s=off)", EnvStartProbe)
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.startLocked(TriggerStart, observed{})
}

// Check starts a probe unless one runs (Re-check), and answers the state.
func (p *Pool) Check() daemon.BrowsersState {
	counts := p.o.Counts()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.startLocked(TriggerRecheck, observed{})
	return p.stateLocked(counts)
}

// Observe starts a probe when fingerprint, which a lease's browser
// reported, differs from the last probe's, or that probe was inconclusive.
// An empty one, or the same one, starts nothing; so does any while a probe
// runs, and one whose probe was inconclusive less than inconclusiveBackoff
// ago.
func (p *Pool) Observe(fingerprint string) {
	if fingerprint == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.timeouts.n = 0
	if p.last != nil && !p.last.Inconclusive && p.last.Fingerprint == fingerprint {
		return
	}
	if p.inconclusive.fingerprint == fingerprint && p.heldOffLocked() {
		return
	}
	p.startLocked(TriggerFingerprint, observed{fingerprint: fingerprint, version: cdp.FingerprintVersion(fingerprint)})
}

// ObserveVersion starts a probe when version, which a GPU-off lease's
// browser reported, differs from the last probe's browser version, or that
// probe was inconclusive. Such a browser's GPU drivers are never the
// probe's, so they are not compared. An empty one, or the same one, starts
// nothing; so does any while a probe runs, and one whose probe was
// inconclusive less than inconclusiveBackoff ago.
func (p *Pool) ObserveVersion(version string) {
	if version == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.last != nil && !p.last.Inconclusive && cdp.FingerprintVersion(p.last.Fingerprint) == version {
		return
	}
	if p.inconclusive.version == version && p.heldOffLocked() {
		return
	}
	p.startLocked(TriggerFingerprint, observed{version: version})
}

// heldOffLocked reports whether the recorded inconclusive probe ended less
// than inconclusiveBackoff ago.
func (p *Pool) heldOffLocked() bool {
	return p.o.Now().Sub(p.inconclusive.at) < inconclusiveBackoff
}

// State answers at once: the last probe (checking while one runs), the
// supported sets, the counts and the browsers offered.
func (p *Pool) State() daemon.BrowsersState {
	counts := p.o.Counts()
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.stateLocked(counts)
}

// stateLocked is the state with counts, which the caller read before it
// locked: reading config.json can publish its change, which lists the
// pool's devices.
func (p *Pool) stateLocked(counts netshape.Browsers) daemon.BrowsersState {
	st := daemon.BrowsersState{Supported: Supported(p.last), Counts: counts}
	if p.last != nil {
		probe := daemon.BrowserProbe(*p.last)
		probe.GPUBackend = slices.Clone(probe.GPUBackend)
		st.Probe = &probe
	}
	if p.running {
		if st.Probe == nil {
			st.Probe = &daemon.BrowserProbe{}
		}
		st.Probe.State = cdp.ProbeChecking
	}
	for _, s := range Sets {
		if slices.Contains(st.Supported, s.Name) {
			st.Offered += s.Count(counts)
		}
	}
	return st
}

// startLocked starts a probe for trigger, and for what a browser reported
// (none for the start and Re-check), unless one runs or the pool is closed.
func (p *Pool) startLocked(trigger string, o observed) {
	if p.running || p.closed || p.ctx.Err() != nil {
		return
	}
	p.running = true
	p.wg.Add(1)
	go p.run(trigger, o)
}

// conclusive reports whether r says what the computer can do. A probe
// stored before Inconclusive existed that failed on a deadline does not.
func conclusive(r *cdp.ProbeResult) bool {
	return r != nil && !r.Inconclusive &&
		(r.State != cdp.ProbeFailed || !strings.Contains(r.Error, context.DeadlineExceeded.Error()))
}

// sameBinary reports whether both probes ran the same browser, as far as they
// say: what one browser can do is nothing another's timeout leaves standing.
func sameBinary(a, b *cdp.ProbeResult) bool {
	return a.Binary == "" || b.Binary == "" || a.Binary == b.Binary
}

// countLocked counts probe r toward believeTimeouts when no browser asked
// for it, and settles it once it is to be believed: from then on it is a
// conclusive probe like any other, after a restart too.
func (p *Pool) countLocked(r *cdp.ProbeResult, o observed) {
	run := &p.timeouts
	if !r.Inconclusive {
		run.n = 0
		return
	}
	if o != (observed{}) {
		return
	}
	now := p.o.Now()
	if run.n == 0 || now.Sub(run.last) > timeoutsApart {
		run.n, run.since = 0, now
	}
	run.n++
	run.last = now
	if over := now.Sub(run.since); run.n >= believeTimeouts && over >= believeTimeoutsAfter {
		r.Inconclusive = false
		// Without the deadline's own words, which mark an older engine's
		// timeout (conclusive).
		r.Error = fmt.Sprintf("no answer to %d probes in a row over %v: %s", run.n, over.Round(time.Second),
			strings.ReplaceAll(r.Error, context.DeadlineExceeded.Error(), "timed out"))
	}
}

// run is one probe. A cancelled probe is dropped: nothing is stored. An
// inconclusive one is dropped too once a probe has found the same browser: a
// conclusive last probe stays, and any other gives way to the last ok one, as
// does one that found no browser where this one did.
func (p *Pool) run(trigger string, o observed) {
	defer p.wg.Done()
	p.o.Logf("browser probe started (trigger: %s)", trigger)
	r := p.o.Probe(p.ctx, cdp.ProbeOptions{})
	p.mu.Lock()
	p.running = false
	if p.ctx.Err() != nil {
		p.mu.Unlock()
		p.o.Logf("browser probe cancelled (trigger: %s)", trigger)
		return
	}
	p.countLocked(&r, o)
	switch {
	case !r.Inconclusive:
		p.inconclusive = inconclusive{}
	case o != observed{}:
		p.inconclusive = inconclusive{observed: o, at: p.o.Now()}
	}
	before := Supported(p.last)
	var err error
	keep := r.Inconclusive && p.lastOK != nil && sameBinary(&r, p.lastOK)
	if keep {
		if !conclusive(p.last) || r.State == cdp.ProbeOK && p.last.State != cdp.ProbeOK {
			p.last = p.lastOK
			err = p.save(p.path(), *p.last)
		}
	} else {
		err = p.store(&r)
	}
	kept := p.last
	changed := !slices.Equal(before, Supported(p.last))
	notify := p.o.Changed
	p.mu.Unlock()
	if err != nil {
		p.o.Logf("browser probe: cannot store: %v", err)
	}
	if keep {
		p.o.Logf("browser probe inconclusive (trigger: %s): %s; keeping the sets of the probe from %s",
			trigger, r.Error, kept.CheckedAt.Format(time.RFC3339))
	} else {
		p.o.Logf("browser probe ended (trigger: %s): state %s, gpu %t, videoDecode %t, hevc %t%s",
			trigger, r.State, r.GPU, r.VideoDecode, r.HEVC, errorNote(r.Error))
	}
	if changed && notify != nil {
		notify()
	}
}

// store makes r the last probe, and the last ok one when it found a
// browser, in memory and on disk. Call it with mu held.
func (p *Pool) store(r *cdp.ProbeResult) error {
	p.last = r
	err := p.save(p.path(), *r)
	if r.State != cdp.ProbeOK {
		return err
	}
	p.lastOK = r
	if r.GPU {
		p.lastGPU = r
	}
	if okErr := p.save(p.okPath(), *r); err == nil {
		err = okErr
	}
	return err
}

func errorNote(e string) string {
	if e == "" {
		return ""
	}
	return " (" + e + ")"
}

// save writes r to path, mode 0600, replacing it at once.
func (p *Pool) save(path string, r cdp.ProbeResult) error {
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(p.o.Home, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(p.o.Home, ".browser-probe-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err = tmp.Chmod(0o600); err == nil {
		_, err = tmp.Write(append(data, '\n'))
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// Close cancels a running probe and waits for it to return; after it,
// nothing starts a probe.
func (p *Pool) Close() {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	p.cancel()
	p.wg.Wait()
}
