package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Init scripts: scripts the browser runs in each new document before the
// document's own (Config.InitScripts, addInitScript, removeInitScript).
//
// Chrome keeps such a script per CDP session (Page.addScriptToEvaluateOnNew-
// Document). They go to the network recorder's sessions (netlog_record.go),
// which Chrome opens on every tab and separate-process frame and holds before
// its first script, so a tab the page opens itself is covered like the first.
//
// Chrome numbers a session's scripts, each one more than the highest it has,
// and runs a session's calls in the order they came. Only this file adds
// scripts on those sessions, so it knows a script's number as it posts it, and
// can post the removal right behind: also to a page too busy to answer, which
// then runs both before its next document.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/utils"
)

// initScriptWait is how long addInitScript and removeInitScript wait for the
// tabs to answer when the step names no timeout.
const initScriptWait = 5 * time.Second

// initScript is one of the session's scripts. params, with its text as Chrome
// gets it, is shared by every call that adds it.
type initScript struct {
	name      string
	allFrames bool
	bytes     int // of the caller's text
	params    *newDocumentScript
}

// newDocumentScript is Page.addScriptToEvaluateOnNewDocument's parameters.
type newDocumentScript struct {
	Source string `json:"source"`
}

func (p *newDocumentScript) size() int { return len(p.Source) }

func newInitScript(s core.InitScript) *initScript {
	source := s.Source
	if !s.AllFrames {
		// Chrome runs a tab's script in the tab's same-process frames too.
		// The line break ends a last line that is a comment.
		source = "if (window === window.top) {" + source + "\n}"
	}
	return &initScript{name: s.Name, allFrames: s.AllFrames, bytes: len(s.Source), params: &newDocumentScript{Source: source}}
}

func (s *initScript) String() string {
	if s.name == "" {
		return "an init script"
	}
	return fmt.Sprintf("init script %q", s.name)
}

// initScripts are the session's scripts, in the order they run, and what each
// tab and frame has of them. mu guards both, so a tab that opens while a
// script is added gets it exactly once. It is held while calls are posted,
// never while one is written or answered.
type initScripts struct {
	client postingClient

	mu       sync.Mutex
	list     []*initScript
	sessions map[string]*scriptSession // by target
	opened   chan struct{}             // closed, and replaced, when a session opens
}

// scriptSession is a recorded tab or separate-process frame.
type scriptSession struct {
	*netSession
	scripts []*installedScript
	setUp   []*pendingCall // the adds it opened with
	// settled closes when the wait for the set-up is over, answered or not.
	settled chan struct{}
}

// installedScript is a script posted to one session, and its number there.
type installedScript struct {
	*initScript
	number  int
	removed bool // its removal is posted, or Chrome refused it
}

func newInitScripts(client postingClient, scripts []core.InitScript) *initScripts {
	i := &initScripts{client: client, sessions: map[string]*scriptSession{}, opened: make(chan struct{})}
	for _, s := range scripts {
		i.list = append(i.list, newInitScript(s))
	}
	return i
}

func (i *initScripts) empty() bool {
	i.mu.Lock()
	defer i.mu.Unlock()
	return len(i.list) == 0
}

// open posts the scripts to a new session. It does not wait.
func (i *initScripts) open(s *netSession) *scriptSession {
	i.mu.Lock()
	defer i.mu.Unlock()
	ss := &scriptSession{netSession: s, settled: make(chan struct{})}
	for _, script := range i.list {
		if c := i.install(ss, script); c != nil {
			ss.setUp = append(ss.setUp, c)
		}
	}
	i.sessions[s.target] = ss
	close(i.opened)
	i.opened = make(chan struct{})
	return ss
}

// close forgets a session that ended, and its numbers with it.
func (i *initScripts) close(s *netSession) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if ss := i.sessions[s.target]; ss != nil && ss.netSession == s {
		delete(i.sessions, s.target)
	}
}

// install posts script to ss, or nothing when it does not run there. mu is
// held.
func (i *initScripts) install(ss *scriptSession, script *initScript) *pendingCall {
	if ss.kind != sourcePage && !script.allFrames {
		return nil
	}
	in := &installedScript{initScript: script, number: 1}
	for _, other := range ss.scripts {
		in.number = max(in.number, other.number+1)
	}
	ss.scripts = append(ss.scripts, in)
	return i.client.post(ss.ctx, ss.id, "Page.addScriptToEvaluateOnNewDocument", script.params, func(result []byte, err error) {
		i.answered(ss, in, result, err)
	})
}

// uninstall posts script's removal from ss, or nothing when it is not there.
// mu is held.
func (i *initScripts) uninstall(ss *scriptSession, script *initScript) *pendingCall {
	n := slices.IndexFunc(ss.scripts, func(in *installedScript) bool { return in.initScript == script })
	if n < 0 {
		return nil
	}
	in := ss.scripts[n]
	ss.scripts = slices.Delete(ss.scripts, n, n+1)
	in.removed = true
	in.initScript = &initScript{name: in.name} // its add may wait for an answer, and needs no text
	return i.postRemoval(ss, in.number)
}

func (i *initScripts) postRemoval(ss *scriptSession, number int) *pendingCall {
	return i.client.post(ss.ctx, ss.id, "Page.removeScriptToEvaluateOnNewDocument",
		map[string]string{"identifier": strconv.Itoa(number)}, nil)
}

// answered is told Chrome's answer to an add.
func (i *initScripts) answered(ss *scriptSession, in *installedScript, result []byte, err error) {
	if isTargetCrashed(err) {
		return // Chrome keeps the call for the document that comes next
	}
	if isSessionOver(err) {
		return // the event that says so is on its way, and close follows it
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if err != nil {
		log.Printf("[browser] a %s refused %s: %v", ss.kind, in, err)
		// It took no number.
		in.removed = true
		ss.scripts = slices.DeleteFunc(ss.scripts, func(other *installedScript) bool { return other == in })
		return
	}
	var got struct {
		Identifier string `json:"identifier"`
	}
	_ = json.Unmarshal(result, &got)
	number, err := strconv.Atoi(got.Identifier)
	if err != nil || number == in.number {
		return
	}
	log.Printf("[browser] %s is number %d in a %s, not %d as expected", in, number, ss.kind, in.number)
	in.number = number
	if in.removed {
		i.postRemoval(ss, number)
	}
}

// isTargetCrashed reports Chrome's answer to a call for a page or frame whose
// process is gone.
func isTargetCrashed(err error) bool {
	var e *rodcdp.Error
	return errors.As(err, &e) && e.Message == "Target crashed"
}

// isSessionOver reports Chrome's answer to a call for a session that has
// ended.
func isSessionOver(err error) bool { return errors.Is(err, rodcdp.ErrSessionNotFound) }

// sessionChange is what a step posted to one session.
type sessionChange struct {
	*scriptSession
	add, remove *pendingCall // either may be nil
}

func (c *sessionChange) calls() []*pendingCall {
	return slices.DeleteFunc([]*pendingCall{c.add, c.remove}, func(p *pendingCall) bool { return p == nil })
}

// over reports a session that ended: nothing is left to answer. Chrome's
// answer can say so before the recorder has handled the event that does.
func (c *sessionChange) over() bool {
	return c.ctx.Err() != nil || slices.ContainsFunc(c.calls(), func(p *pendingCall) bool { return p.ended() && isSessionOver(p.err) })
}

// answered reports whether Chrome has done all of c.
func (c *sessionChange) answered() bool {
	return !slices.ContainsFunc(c.calls(), func(p *pendingCall) bool { return !p.ended() || isTargetCrashed(p.err) })
}

// swap puts add at the end of the list, takes drop off it (either may be
// nil), and posts both to every session, target's first. The removal follows
// the add at once, so that no document has both. mu is held.
func (i *initScripts) swap(target string, add, drop *initScript) []*sessionChange {
	i.list = slices.DeleteFunc(i.list, func(s *initScript) bool { return s == drop })
	if add != nil {
		i.list = append(i.list, add)
	}
	var changes []*sessionChange
	post := func(ss *scriptSession) {
		c := &sessionChange{scriptSession: ss}
		if add != nil {
			c.add = i.install(ss, add)
		}
		if drop != nil {
			c.remove = i.uninstall(ss, drop)
		}
		if c.add != nil || c.remove != nil {
			changes = append(changes, c)
		}
	}
	if own := i.sessions[target]; own != nil {
		post(own)
	}
	for t, ss := range i.sessions {
		if t != target {
			post(ss)
		}
	}
	return changes
}

// named is the script of that name, nil when there is none. mu is held.
func (i *initScripts) named(name string) *initScript {
	if name == "" {
		return nil
	}
	if n := slices.IndexFunc(i.list, func(s *initScript) bool { return s.name == name }); n >= 0 {
		return i.list[n]
	}
	return nil
}

// add posts script to every session, in place of old, the one of its name.
func (i *initScripts) add(target string, script *initScript) (changes []*sessionChange, old *initScript, err error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.sessions[target] == nil {
		return nil, nil, errOwnTabClosed
	}
	old = i.named(script.name)
	count, bytes := 1, script.bytes
	for _, s := range i.list {
		if s != old {
			count, bytes = count+1, bytes+s.bytes
		}
	}
	if err := core.CheckInitScriptTotal(count, bytes); err != nil {
		return nil, nil, err
	}
	return i.swap(target, script, old), old, nil
}

// withdraw takes back an add that failed. old, when there was one, is added
// again.
func (i *initScripts) withdraw(target string, script, old *initScript) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.swap(target, old, script)
}

func (i *initScripts) remove(target, name string) ([]*sessionChange, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	script := i.named(name)
	if script == nil {
		return nil, i.unknown(name)
	}
	return i.swap(target, nil, script), nil
}

// unknown names the scripts there are. mu is held.
func (i *initScripts) unknown(name string) error {
	var names []string
	for _, s := range i.list {
		if s.name != "" {
			names = append(names, strconv.Quote(s.name))
		}
	}
	if len(names) == 0 {
		return fmt.Errorf("no init script is named %q; none has a name", name)
	}
	return fmt.Errorf("no init script is named %q; there are %s", name, strings.Join(names, ", "))
}

// wait waits for the sessions to answer.
func (i *initScripts) wait(ctx context.Context, limit time.Duration, changes []*sessionChange) {
	var calls []*pendingCall
	for _, c := range changes {
		calls = append(calls, c.calls()...)
	}
	i.client.load().wait(ctx, limit, calls)
}

// session waits for target's tab to be announced.
func (i *initScripts) session(ctx context.Context, target string) (*scriptSession, error) {
	ctx, cancel := context.WithTimeout(ctx, recordCallWait)
	defer cancel()
	for {
		i.mu.Lock()
		ss, opened := i.sessions[target], i.opened
		i.mu.Unlock()
		if ss != nil {
			return ss, nil
		}
		select {
		case <-opened:
		case <-ctx.Done():
			return nil, fmt.Errorf("the browser did not announce the tab: %w", ctx.Err())
		}
	}
}

// ready waits until the new tab target has its init scripts. It returns at
// once when the session has none.
func (r *networkRecorder) ready(target string) error {
	if r == nil || r.scripts.empty() {
		return nil
	}
	if err := r.log.whyOff(); err != nil {
		return offInitScripts(err)
	}
	ss, err := r.scripts.session(r.ctx, target)
	if err != nil {
		return fmt.Errorf("the init scripts: %w", err)
	}
	select {
	case <-ss.settled:
	case <-ss.ctx.Done():
	}
	if ss.ctx.Err() != nil {
		return fmt.Errorf("the init scripts: %w", errTabClosed)
	}
	for _, c := range ss.setUp {
		if err := c.failure(); isSessionOver(err) {
			return fmt.Errorf("the init scripts: %w", errTabClosed)
		} else if err != nil {
			return fmt.Errorf("the init scripts were not installed: %w", err)
		}
	}
	return nil
}

// hasInitScripts reports whether a new tab gets any.
func (r *networkRecorder) hasInitScripts() bool { return r != nil && !r.scripts.empty() }

// withTime is page for calls that take up to limit, with the allowance of the
// init scripts that go before them on the connection: a wait that ran out only
// for those would report an element that is there as gone. Only an answer is
// waited for that long: past limit nothing is asked again (go-rod's Search and
// Element ask until they find something).
func (d *Driver) withTime(page *rod.Page, limit time.Duration) *rod.Page {
	end := time.Now().Add(limit)
	return page.Timeout(limit + d.recorder.allowance()).Sleeper(func() utils.Sleeper {
		pause := rod.DefaultSleeper()
		return func(ctx context.Context) error {
			ctx, cancel := context.WithDeadline(ctx, end)
			defer cancel()
			return pause(ctx)
		}
	})
}

func offInitScripts(err error) error {
	return fmt.Errorf("the browser runs no init scripts: it could not be told to hold new tabs: %w", err)
}

var (
	errOwnTabClosed  = errors.New("the current tab is closed: make another one current first (switchTab)")
	errOwnTabCrashed = fmt.Errorf("%w: open a page in it first (openLink), or close it (closeTab)", errTabCrashed)
)

// AddInitScript implements core.InitScripter.
func (d *Driver) AddInitScript(step *flow.AddInitScriptStep, script core.InitScript) *core.CommandResult {
	return d.watch(step, func() *core.CommandResult {
		defer d.beginStep(step)()
		message, err := d.addInitScript(step.TimeoutMs, script)
		if err != nil {
			return errorResult(fmt.Errorf("addInitScript: %w", err), "")
		}
		return successResult(message, nil)
	})
}

// RemoveInitScript implements core.InitScripter.
func (d *Driver) RemoveInitScript(step *flow.RemoveInitScriptStep) *core.CommandResult {
	return d.watch(step, func() *core.CommandResult {
		defer d.beginStep(step)()
		message, err := d.removeInitScript(step.TimeoutMs, step.Name)
		if err != nil {
			return errorResult(fmt.Errorf("removeInitScript: %w", err), "")
		}
		return successResult(message, nil)
	})
}

// initScriptLimit is how long a step waits, without the load's allowance.
func initScriptLimit(timeoutMs int) time.Duration {
	return msDuration(orDefault(timeoutMs, int(initScriptWait/time.Millisecond)))
}

func (d *Driver) addInitScript(timeoutMs int, s core.InitScript) (string, error) {
	if err := core.CheckInitScript(s); err != nil {
		return "", err
	}
	if err := d.netlog.whyOff(); err != nil {
		return "", offInitScripts(err)
	}
	watch := d.netlog.crashes(d.page.TargetID)
	if watch.crashed {
		return "", errOwnTabCrashed
	}
	scripts, target, script := d.recorder.scripts, string(d.page.TargetID), newInitScript(s)
	changes, old, err := scripts.add(target, script)
	if err != nil {
		return "", err
	}
	ctx, cancel := watch.until(d.stepContext())
	defer cancel()
	limit := initScriptLimit(timeoutMs)
	scripts.wait(ctx, limit, changes)
	if browserGone(changes) {
		return "", errBrowserGone
	}
	if err := addFailure(target, changes); err != nil {
		scripts.withdraw(target, script, old)
		switch {
		case watch.again():
			err = errOwnTabCrashed
		case d.stepContext().Err() != nil:
			err = d.stepContext().Err()
		}
		if old != nil {
			return "", fmt.Errorf("%w; the script it was to replace stays, and runs after the others from now on", err)
		}
		return "", err
	}
	what := "Added "
	if old != nil {
		what = "Replaced "
	}
	return what + script.String() + unanswered(changes), nil
}

// browserGone reports whether the connection, not Chrome, ended a call of a
// session that has not ended.
func browserGone(changes []*sessionChange) bool {
	return slices.ContainsFunc(changes, func(c *sessionChange) bool {
		return !c.over() && slices.ContainsFunc(c.calls(), func(p *pendingCall) bool {
			var answer *rodcdp.Error
			return p.ended() && p.err != nil && !errors.As(p.err, &answer)
		})
	})
}

// addFailure is why an add failed: Chrome refused it on some session, or the
// current tab, target, has not taken it.
func addFailure(target string, changes []*sessionChange) error {
	for _, c := range changes {
		own := c.target == target
		switch {
		case c.over():
			if own {
				return errOwnTabClosed
			}
		case c.add == nil:
		case !c.add.ended():
			if own {
				return fmt.Errorf("the page did not answer: %w", c.add.failure())
			}
		case isTargetCrashed(c.add.err):
			if own {
				return errOwnTabCrashed
			}
		case c.add.err != nil:
			return fmt.Errorf("the browser refused the script: %w", c.add.err)
		}
	}
	return nil
}

func (d *Driver) removeInitScript(timeoutMs int, name string) (string, error) {
	scripts := d.recorder.scripts
	changes, err := scripts.remove(string(d.page.TargetID), name)
	if err != nil {
		return "", err
	}
	scripts.wait(d.stepContext(), initScriptLimit(timeoutMs), changes)
	if browserGone(changes) {
		return "", errBrowserGone
	}
	return fmt.Sprintf("Removed init script %q", name) + unanswered(changes), nil
}

// unanswered says how many tabs and frames have not answered, when any has
// not: Chrome keeps the calls and runs them before the next document there.
func unanswered(changes []*sessionChange) string {
	n := 0
	for _, c := range changes {
		if !c.over() && !c.answered() {
			n++
		}
	}
	if n == 0 {
		return ""
	}
	return fmt.Sprintf("; tabs and frames that have not answered (busy or crashed), and follow from their next document: %d", n)
}
