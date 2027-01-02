package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Requests a test holds: holdNetwork, waitForHeldRequest and releaseNetwork.
//
// A hold takes the matching requests of its tab, with its frames and dedicated
// workers, as they pause (fetch.go), and each stays paused until a release, its
// timeout, clearNetworkMocks, or the end of its page, tab or session lets go of
// it. Several of these may post a call for one request, and the first one Chrome
// takes says how the hold ended (attempt). Chrome does not tell of a paused
// request that the page gave up: the network log does (holdWatch).
//
// A hold of count 1 is full while it has a request. Another one that matches may
// be the repeat of a request the page just gave up, which the log is still to
// hear of, so it waits for fullHoldWait.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

const (
	// maxHeld is how many requests a session holds at most, those that wait
	// for a full hold included. Their size is bounded by the log's MaxBytes.
	maxHeld = 1000
	// maxEndedHolds is how many holds that are over are remembered, so an
	// error can say how each ended.
	maxEndedHolds = 100
)

// Tests change these.
var (
	// fullHoldWait is how long a request waits for a hold that is full.
	fullHoldWait = 500 * time.Millisecond
	// closeHoldWait bounds how long Close waits for Chrome to have failed
	// what is held.
	closeHoldWait = 2 * time.Second
)

// Why a hold has a request no more, or takes none, as the errors say it.
const (
	whyNone     = "no request came"
	whyReleased = "an earlier release settled what it held"
	whyTimedOut = "its timeout let the request go"
	whyCleared  = "clearNetworkMocks dropped it"
	whyCanceled = "the page canceled the request"
	whyLeft     = "the page left, and Mason let the request go"
	whyClosed   = "the tab closed, and Mason no longer holds its requests"
	whyCrashed  = "the tab crashed, and Mason no longer holds its requests"
	whyNotArmed = "holdNetwork failed"
	whyReplaced = "a later holdNetwork of that name replaced it"
)

var errHoldsClosed = errors.New("the browser session is closing")

// networkHold is a hold in force, or one that is over, which has no request data.
type networkHold struct {
	name         string
	tab, session string // the tab's target and go-rod's session on it
	url, method  string
	all          bool // it takes every request, not one
	timeout      time.Duration

	held      []*heldRequest // oldest first
	releasing int            // releases of all it has: it takes no request meanwhile
	ended     string         // why it is over, "" while it is in force
	last      string         // why it has no more the request it had last
	passed    int            // requests that went on because of limit
	limit     string
	// replacing says that arm may put another in its place: it takes none.
	replacing bool
	missed    int // requests that went on while it took none
	// older is the hold in force that arm is to replace with this one.
	older *networkHold
}

func (h *networkHold) matches(s *fetchSession, p *pausedRequest) bool {
	return h.tab == s.tab && matchURLPattern(p.Request.URL, h.url) && (h.method == "" || strings.EqualFold(h.method, p.Request.Method))
}

// wants reports whether h is for r, which a preflight is for OPTIONS alone.
func (h *networkHold) wants(r *heldRequest) bool {
	return h.matches(r.s, r.p) && (!r.preflight || strings.EqualFold(h.method, http.MethodOptions))
}

// pauses reports whether h takes no request for now.
func (h *networkHold) pauses() bool { return h.replacing || h.all && h.releasing > 0 }

// note ends an error with the requests that went on though h is for them.
func (h *networkHold) note() (text string) {
	if h.passed > 0 {
		text = fmt.Sprintf("; %s went on without being held: %s", count(h.passed, "matching request"), h.limit)
	}
	if h.missed > 0 {
		text += fmt.Sprintf("; %s went on while a releaseNetwork or holdNetwork of that name ran, which failed", count(h.missed, "matching request"))
	}
	return text
}

// overError is the error of a step that needs h in force.
func (h *networkHold) overError() error {
	return fmt.Errorf("the hold %q is over: %s%s", h.name, h.ended, h.note())
}

// heldRequest is a request that a hold has, or that waits for a full one.
type heldRequest struct {
	s         *fetchSession
	p         *pausedRequest
	mark      *heldMark
	data      core.HeldRequest // never changed
	preflight bool
	size      int
	hold      *networkHold // nil while it waits for one
	timer     *time.Timer
	// over says that the page gave it up, and canceled that it canceled it.
	over, canceled bool
	attempts       []*attempt // those with no answer yet, oldest first
	refused        error      // why Chrome did not take the last one it refused
	state          string     // how its hold ended, once it is settled
}

// attempt is a call, or a mock's refused answer and the call after it, that is
// to end a request's hold in state.
type attempt struct {
	state   string
	late    bool         // it was posted once the page gave the request up
	took    bool         // Chrome took it
	refused error        // why Chrome did not, when the request is still paused
	ended   bool         // one of both, or something else settled the request
	done    *pendingCall // ends just after that, once the log knows
}

// holdBook is the interceptor's part for the holds, under its mutex.
type holdBook struct {
	maxBytes, maxPayload int

	holds []*networkHold // in force, oldest first
	past  []*networkHold // over, oldest first
	// requests are the paused ones that are not settled. waiting are those of
	// them that wait for a full hold, oldest first.
	requests map[*heldRequest]struct{}
	byID     map[string][]*heldRequest // by network id
	waiting  []*heldRequest
	bytes    int

	watch *holdWatch
	news  []func()      // what watch heard, for hearNews
	moved chan struct{} // closed at the next change that a wait may look for

	closing bool
	// closed ends as Close begins, and lost with the browser's connection.
	closed, lost       context.Context
	endWaits, loseThem context.CancelFunc
}

func newHoldBook(l *networkLog) holdBook {
	cfg := NetworkLogConfig{}.withDefaults()
	if l != nil {
		cfg = l.cfg
	}
	b := holdBook{maxBytes: cfg.MaxBytes, maxPayload: cfg.MaxPayloadBytes,
		requests: map[*heldRequest]struct{}{}, byID: map[string][]*heldRequest{}, moved: make(chan struct{})}
	b.closed, b.endWaits = context.WithCancel(context.Background())
	b.lost, b.loseThem = context.WithCancel(context.Background())
	return b
}

// wake has the waits look again. The interceptor's mutex is held.
func (b *holdBook) wake() {
	close(b.moved)
	b.moved = make(chan struct{})
}

// lose notes that the browser's connection ended.
func (b *holdBook) lose() { b.loseThem() }

// ---- taking requests ----

// hold takes a request that paused on s, when a hold is to have it or may be
// soon, and says so.
func (i *interceptor) hold(s *fetchSession, p *pausedRequest, params json.RawMessage) bool {
	i.mu.Lock()
	wanted := (p.nth >= s.heldFrom || i.closing) && slices.ContainsFunc(i.holds, func(h *networkHold) bool { return h.matches(s, p) })
	i.mu.Unlock()
	if !wanted {
		return false
	}
	r := i.newRequest(s, p, params)
	i.mu.Lock()
	defer i.unlock()
	taker, full := i.taker(r)
	p.wanted = slices.ContainsFunc(i.holds, func(h *networkHold) bool { return h.wants(r) })
	switch {
	case taker == nil && len(full) == 0:
		i.miss(r)
		return false
	case i.closing:
		i.keep(r)
		i.abort(r)
		return true
	}
	if limit := i.limit(r); limit != "" {
		if taker != nil {
			full = append(full, taker)
		}
		for _, h := range full {
			h.passed++
			h.limit = limit
		}
		return false
	}
	i.keep(r)
	if taker != nil {
		i.give(taker, r)
		return true
	}
	i.waiting = append(i.waiting, r)
	r.timer = time.AfterFunc(fullHoldWait, func() {
		i.mu.Lock()
		defer i.unlock()
		if r.hold == nil && r.state == "" && !i.closing {
			i.letPass(r)
		}
	})
	return true
}

// newRequest reads what a caller may see of a paused request. Nothing of it
// keeps the event, or a body past the limit.
func (i *interceptor) newRequest(s *fetchSession, p *pausedRequest, params json.RawMessage) *heldRequest {
	var ev struct {
		Request struct {
			Headers     map[string]string `json:"headers"`
			PostData    *string           `json:"postData"`
			HasPostData bool              `json:"hasPostData"`
		} `json:"request"`
	}
	if err := json.Unmarshal(params, &ev); err != nil {
		log.Printf("[browser] a request to %s is held without all of its data: it cannot be read", RedactedURL(p.Request.URL))
	}
	r := &heldRequest{s: s, p: p, mark: newHeldMark(p, ""), preflight: isPreflight(p.Request.Method, ev.Request.Headers),
		data: core.HeldRequest{URL: p.Request.URL, Method: p.Request.Method, Headers: ev.Request.Headers}}
	if r.data.Headers == nil {
		r.data.Headers = map[string]string{}
	}
	r.size = len(r.data.URL)
	for k, v := range r.data.Headers {
		r.size += len(k) + len(v)
	}
	if post := ev.Request.PostData; post != nil {
		text, cut := cutText(*post, i.maxPayload, false)
		r.data.PostData, r.data.PostDataTruncated = &text, cut
		r.size += len(text)
	} else {
		r.data.PostDataTruncated = ev.Request.HasPostData // Chrome left it out
	}
	return r
}

// taker is the oldest hold that can have r now. When there is none, full are
// those that could, had they no request. mu is held.
func (i *interceptor) taker(r *heldRequest) (h *networkHold, full []*networkHold) {
	for _, h := range i.holds {
		switch {
		case !h.wants(r):
		case !h.all && len(h.held) > 0:
			full = append(full, h)
		case h.pauses() && !i.closing:
		default:
			return h, nil
		}
	}
	return nil, full
}

// miss has the holds that take no request for now count r, which goes on. They
// tell of it should they stay in force. mu is held.
func (i *interceptor) miss(r *heldRequest) {
	for _, h := range i.holds {
		if h.pauses() && h.wants(r) {
			h.missed++
		}
	}
}

// limit is the limit that r would pass, "" for none. mu is held.
func (i *interceptor) limit(r *heldRequest) string {
	switch {
	case len(i.requests) >= maxHeld:
		return fmt.Sprintf("a session holds at most %d requests", maxHeld)
	case i.bytes+r.size > i.maxBytes:
		return fmt.Sprintf("a session holds at most %d bytes of requests", i.maxBytes)
	}
	return ""
}

// keep counts r among the requests, and drop takes it out. mu is held.
func (i *interceptor) keep(r *heldRequest) {
	i.requests[r] = struct{}{}
	i.byID[r.mark.id] = append(i.byID[r.mark.id], r)
	i.bytes += r.size
	r.s.requests++
}

func (i *interceptor) drop(r *heldRequest) {
	delete(i.requests, r)
	is := func(other *heldRequest) bool { return other == r }
	if left := slices.DeleteFunc(i.byID[r.mark.id], is); len(left) > 0 {
		i.byID[r.mark.id] = left
	} else {
		delete(i.byID, r.mark.id)
	}
	i.waiting = slices.DeleteFunc(i.waiting, is)
	i.bytes -= r.size
	r.s.requests--
	if r.timer != nil {
		r.timer.Stop()
	}
}

// give has h hold r, until its time is up. mu is held.
func (i *interceptor) give(h *networkHold, r *heldRequest) {
	if r.timer != nil {
		r.timer.Stop()
	}
	i.waiting = slices.DeleteFunc(i.waiting, func(other *heldRequest) bool { return other == r })
	r.hold, r.mark.name = h, h.name
	h.held = append(h.held, r)
	if h.older != nil && h.older.wants(r) {
		h.older.missed++ // it tells of it should it stay in force
	}
	r.timer = time.AfterFunc(max(0, h.timeout-time.Since(r.mark.since)), func() {
		i.mu.Lock()
		defer i.unlock()
		if r.state == "" && !r.over && !i.closing {
			i.letGo(r, holdTimedOut, i.onward(r))
		}
	})
	i.setState(r.mark, holdHeld)
	i.later(func() {
		if over, canceled := i.tellLog(r.mark); over {
			i.mu.Lock()
			defer i.unlock()
			i.givenUp(r, canceled)
		}
	})
	i.wake()
}

// giveWaiting gives the requests that wait to the holds that can have them now,
// and lets those go on for which no full hold is left. mu is held.
func (i *interceptor) giveWaiting() {
	for _, r := range slices.Clone(i.waiting) {
		if h, full := i.taker(r); h != nil {
			i.give(h, r)
		} else if len(full) == 0 {
			i.letPass(r)
		}
	}
}

// letPass sends on a request that no hold had. mu is held.
func (i *interceptor) letPass(r *heldRequest) {
	if !r.over {
		i.miss(r)
	}
	r.state = holdContinued
	i.drop(r)
	i.later(func() { i.pass(r.s, r.p, nil) })
	i.turnOffIdle(r.s.tab)
}

// ---- letting go ----

// letGo has send post the call that is to end r's hold in state. The log shows
// that before Chrome is told, so the outcome's entry has its marks. mu is held.
func (i *interceptor) letGo(r *heldRequest, state string, send func(then func(error))) *attempt {
	a := &attempt{state: state, late: r.over, done: newPendingCall(state, nil, nil)}
	r.attempts = append(r.attempts, a)
	i.show(r)
	i.later(func() { send(func(err error) { i.answered(r, a, err) }) })
	return a
}

// onward sends r on by the rules in force at that moment.
func (i *interceptor) onward(r *heldRequest) func(func(error)) {
	return func(then func(error)) { i.pass(r.s, r.p, then) }
}

// abort fails r as the session ends, in place of an answer that waits for its
// turn or is still to be posted. mu is held.
func (i *interceptor) abort(r *heldRequest) {
	r.p.aborted = true
	i.dropQueued(r.p)
	r.refused = nil
	i.letGo(r, holdFailed, func(then func(error)) { i.fail(r.s, r.p, proto.NetworkErrorReasonAborted, then) })
}

// show has the log show how r's hold ended, or will when Chrome takes the oldest
// call. mu is held.
func (i *interceptor) show(r *heldRequest) {
	state := holdHeld
	switch {
	case r.hold == nil:
		return
	case r.state != "":
		state = r.state
	case len(r.attempts) > 0:
		state = r.attempts[0].state
	}
	if !r.mark.shown.is(state) {
		i.setState(r.mark, state)
		i.later(func() { i.tellLog(r.mark) })
	}
}

// answered is Chrome's answer to a.
func (i *interceptor) answered(r *heldRequest, a *attempt, err error) {
	i.mu.Lock()
	defer i.unlock()
	r.attempts = slices.DeleteFunc(r.attempts, func(other *attempt) bool { return other == a })
	switch {
	case r.state != "": // another call, or the session's end, came first
	case err == nil:
		a.took = true
		i.settle(r, a.state, a.late)
	case errors.Is(err, errHoldsClosed): // Chrome was not asked, and abort's call follows
		i.show(r)
	case errors.Is(err, errInterceptionGone):
		i.settle(r, holdCanceled, r.over)
	case errors.Is(err, rodcdp.ErrSessionNotFound):
		i.sessionGone(r.s)
	case r.over && len(r.attempts) == 0:
		i.settle(r, r.leftAs(), true)
	default:
		a.refused, r.refused = err, err
		i.show(r)
	}
	i.end(a)
}

// leftAs is how the hold of a request ends that the page gave up, unless Chrome
// says that it has it no more.
func (r *heldRequest) leftAs() string {
	if r.canceled {
		return holdCanceled
	}
	return holdContinued
}

// end tells who waits for a that it is over. mu is held.
func (i *interceptor) end(a *attempt) {
	if !a.ended {
		a.ended = true
		i.later(func() { a.done.end(nil, nil, false) })
	}
}

// settle ends r in state, and with it a hold of count 1, unless left says that
// the page gave r up before a call for it came: then the hold takes the next. What
// a hold that ends took since goes on. mu is held.
func (i *interceptor) settle(r *heldRequest, state string, left bool) {
	r.state = state
	i.drop(r)
	i.show(r)
	for _, a := range r.attempts {
		i.end(a)
	}
	r.attempts = nil
	h := r.hold
	if h == nil || i.closing {
		return
	}
	h.held = slices.DeleteFunc(h.held, func(other *heldRequest) bool { return other == r })
	why := whyReleased
	switch state {
	case holdTimedOut:
		why = whyTimedOut
	case holdCanceled:
		why = whyCanceled
	}
	switch {
	case h.ended != "":
	case left:
		if state == holdCanceled && h.last == whyLeft {
			h.last = whyCanceled
		}
	case h.all || state == holdCanceled:
		h.last = why
	default:
		i.letAllGo(h)
		i.endHold(h, why)
	}
	i.giveWaiting()
	i.wake()
	i.turnOffIdle(r.s.tab)
}

// givenUp lets go of a request the page gave up. Chrome may still have it: a
// page in the back/forward cache keeps its fetch, and a beacon outlives its page.
// mu is held.
func (i *interceptor) givenUp(r *heldRequest, canceled bool) {
	if r.state != "" || r.over || i.closing {
		return // at the close it was failed, and must not go out
	}
	r.over, r.canceled, r.p.wanted = true, canceled, false
	if r.hold == nil {
		i.letPass(r)
		return
	}
	r.timer.Stop()
	h := r.hold
	h.held = slices.DeleteFunc(h.held, func(other *heldRequest) bool { return other == r })
	if h.last = whyLeft; canceled {
		h.last = whyCanceled
	}
	i.letGo(r, r.leftAs(), i.onward(r))
	i.giveWaiting()
	i.wake()
}

// letAllGo sends on what h has. mu is held.
func (i *interceptor) letAllGo(h *networkHold) {
	for _, r := range h.held {
		i.letGo(r, holdContinued, i.onward(r))
	}
}

// ---- holds ----

// find is the hold name, in force or over. mu is held.
func (i *interceptor) find(name string) *networkHold {
	for _, holds := range [][]*networkHold{i.holds, i.past} {
		if n := slices.IndexFunc(holds, func(h *networkHold) bool { return h.name == name }); n >= 0 {
			return holds[n]
		}
	}
	return nil
}

// inForce is find's hold, or the error that there is none or it is over. mu is
// held.
func (i *interceptor) inForce(name string) (*networkHold, error) {
	h := i.find(name)
	switch {
	case i.closing:
		return nil, errHoldsClosed
	case h == nil:
		return nil, fmt.Errorf("there is no hold named %q", name)
	case h.ended != "":
		return nil, h.overError()
	}
	return h, nil
}

// arm puts h in force, in place of one of its name that holds nothing. When it
// fails, as it does when h is over by then, that one stays in force; with none, h
// is remembered as over.
func (i *interceptor) arm(ctx context.Context, h *networkHold) error {
	i.log.tellOver(i.watch)
	named := func(other *networkHold) bool { return other != h && other.name == h.name }
	i.mu.Lock()
	old := i.find(h.name)
	switch {
	case i.closing:
		i.unlock()
		return errHoldsClosed
	case old != nil && old.ended == "" && len(old.held) > 0:
		i.unlock()
		return fmt.Errorf("the hold %q has a request now: release it first, or use another name", h.name)
	}
	i.past = slices.DeleteFunc(i.past, named)
	if old != nil && old.ended == "" {
		old.replacing, h.older = true, old
	}
	i.holds = append(i.holds, h)
	frames := i.holdFrames(h.tab)
	i.unlock()
	err := i.enable(ctx, h.session, h.tab, false)
	if err == nil {
		err = awaitFrames(ctx, frames)
	}
	i.mu.Lock()
	defer i.unlock()
	h.older = nil
	if i.closing { // what matches the hold is failed
		return errHoldsClosed
	}
	i.past = slices.DeleteFunc(i.past, named) // old, if it ended meanwhile
	inForce := old != nil && old.ended == ""
	if h.ended != "" {
		err = h.overError()
	}
	if err == nil {
		if inForce {
			i.dropHold(old)
			old.ended = whyReplaced // a release of it may still run
			i.wake()                // the waits that found old
			i.turnOffIdle(old.tab)
		}
		return nil
	}
	i.letAllGo(h)
	switch {
	case inForce:
		old.replacing = false
		i.dropHold(h)
		if h.ended == "" {
			h.ended = whyNotArmed
		}
		i.past = slices.DeleteFunc(i.past, func(other *networkHold) bool { return other == h })
		i.giveWaiting()
		i.turnOffIdle(h.tab)
	case h.ended == "":
		i.endHold(h, whyNotArmed)
	}
	return err
}

// dropHold takes h out of those in force. mu is held.
func (i *interceptor) dropHold(h *networkHold) {
	i.holds = slices.DeleteFunc(i.holds, func(other *networkHold) bool { return other == h })
}

// endHold takes h out of force. Of its requests it keeps nothing. mu is held.
func (i *interceptor) endHold(h *networkHold, why string) {
	i.dropHold(h)
	h.ended, h.url, h.method = why, "", ""
	i.past = append(i.past, h)
	if len(i.past) > maxEndedHolds {
		i.past = slices.Delete(i.past, 0, len(i.past)-maxEndedHolds)
	}
	i.giveWaiting()
	i.wake()
	i.turnOffIdle(h.tab)
}

// holdsIn reports whether a hold is in force in tab. mu is held.
func (i *interceptor) holdsIn(tab string) bool {
	return slices.ContainsFunc(i.holds, func(h *networkHold) bool { return h.tab == tab })
}

// turnOffIdle turns interception off in a tab with no hold left, on each of its
// sessions that has no request and no rule. That comes after the calls put off
// before it. mu is held.
func (i *interceptor) turnOffIdle(tab string) {
	i.later(func() {
		i.mu.Lock()
		defer i.mu.Unlock()
		if i.closing || i.holdsIn(tab) {
			return
		}
		for _, s := range i.sessions {
			if s.tab == tab && s.on && !s.rules && s.requests == 0 {
				i.turn(s, false)
			}
		}
	})
}

// clearHolds ends every hold and lets go of what they have. It answers what ends
// with Chrome's answers. mu is held.
func (i *interceptor) clearHolds() (calls []*pendingCall) {
	for _, h := range slices.Clone(i.holds) {
		for _, r := range h.held {
			calls = append(calls, i.letGo(r, holdCleared, i.onward(r)).done)
		}
		i.endHold(h, whyCleared)
	}
	return calls
}

// sessionGone forgets a session that ended. Chrome takes up its paused requests
// again by itself. mu is held.
func (i *interceptor) sessionGone(s *fetchSession) {
	if i.sessions[s.id] != s {
		return
	}
	delete(i.sessions, s.id)
	s.cancel()
	for _, h := range slices.Clone(i.holds) {
		if h.session == s.id && !i.closing {
			i.endHold(h, whyClosed)
		}
	}
	for r := range i.requests {
		if r.s == s {
			if r.hold != nil && !r.over {
				r.over, r.hold.last = true, whyLeft
			}
			i.settle(r, r.leftAs(), true)
		}
	}
}

// tabGone is the end of a tab that closed or crashed.
func (i *interceptor) tabGone(tab string, why error) {
	i.mu.Lock()
	defer i.unlock()
	ended := whyClosed
	if errors.Is(why, errTabCrashed) {
		ended = whyCrashed
	}
	i.endTab(tab, ended)
}

// endTab ends the holds of a tab that is gone. What they have is sent on, for
// what Chrome still has of it. mu is held.
func (i *interceptor) endTab(tab, ended string) {
	for _, h := range slices.Clone(i.holds) {
		if h.tab == tab && !i.closing {
			i.endHold(h, ended)
			for _, r := range slices.Clone(h.held) {
				i.givenUp(r, false)
			}
		}
	}
}

// ---- frames in a process of their own ----

// frameStarted makes known the session of a frame that is not in its tab's
// process, and turns interception on there when the tab has a hold. The recorder
// calls it before it lets the frame run, so the frame's first request can be held.
// The tab is found by the sessions above: a closed log gives s none.
func (i *interceptor) frameStarted(s *netSession, url string) {
	if i == nil {
		return
	}
	top := s
	for top.parent != nil {
		top = top.parent
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	f := i.addSession(s.id, top.target)
	f.parent, f.top, f.frame = s.parent.id, top.id, s.target
	if url != "" {
		f.frame = RedactedURL(url)
	}
	if i.holdsIn(f.tab) {
		i.turn(f, true)
	}
}

// holdFrames turns interception on in the frames of tab where it is off or was
// refused, and answers the calls that do. mu is held.
func (i *interceptor) holdFrames(tab string) (calls []*pendingCall) {
	for _, s := range i.sessions {
		if s.frame == "" || s.tab != tab {
			continue
		}
		if !s.on || s.refusal() != "" {
			i.turn(s, true)
		}
		calls = append(calls, s.call)
	}
	return calls
}

// awaitFrames waits for the answers to holdFrames' calls. A frame that goes
// meanwhile needs none, and one that refuses is named when a wait runs out. Any
// other end of a call is the connection's.
func awaitFrames(ctx context.Context, calls []*pendingCall) error {
	for _, c := range calls {
		select {
		case <-c.done:
			if refused := (*rodcdp.Error)(nil); c.err != nil && !errors.As(c.err, &refused) && !errors.Is(c.err, context.Canceled) {
				return fmt.Errorf("failed to enable Fetch domain in a frame: %w", c.err)
			}
		case <-ctx.Done():
			return fmt.Errorf("failed to enable Fetch domain in a frame: %w", ctx.Err())
		}
	}
	return nil
}

// refusal is why Chrome did not turn interception on in a frame, "" when it did,
// has not answered, or the frame is gone. The interceptor's mutex is held.
func (s *fetchSession) refusal() string {
	if s.frame == "" || !s.on {
		return ""
	}
	err := s.call.failure()
	if refused := (*rodcdp.Error)(nil); !errors.As(err, &refused) || errors.Is(err, rodcdp.ErrSessionNotFound) {
		return ""
	}
	return whyRefused(err)
}

// refusedFrames ends an error with the frames of tab whose requests cannot be
// held. mu is held.
func (i *interceptor) refusedFrames(tab string) string {
	var frames []string
	for _, s := range i.sessions {
		if why := s.refusal(); why != "" && s.tab == tab {
			frames = append(frames, fmt.Sprintf("%s (%s)", s.frame, why))
		}
	}
	if len(frames) == 0 {
		return ""
	}
	slices.Sort(frames)
	return "; the browser does not let Mason hold the requests of " + count(len(frames), "frame") + ": " + strings.Join(frames, ", ")
}

// ---- what the log hears ----

// holdWatch learns from the log that a request is over and that a tab ended. It
// is told under the log's mutex, so it only notes that, for hearNews.
type holdWatch struct{ i *interceptor }

// tellOver has the log tell w of what comes, until the log ends.
func (l *networkLog) tellOver(w *holdWatch) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.watch(w, l.gone)
}

func (w *holdWatch) recorded(*netRecord, *netEntry) {}
func (w *holdWatch) flight(*netRecord, bool)        {}

func (w *holdWatch) over(rec *netRecord, canceled bool) {
	i := w.i
	i.mu.Lock()
	defer i.mu.Unlock()
	for _, r := range i.byID[rec.id] {
		// Of a redirect that is over, the log does not hear of the next hop.
		if rec.heldHop(r.mark) != nil || r.mark.redirected && !r.mark.heard {
			i.news = append(i.news, func() {
				i.mu.Lock()
				defer i.unlock()
				i.givenUp(r, canceled)
			})
		}
	}
}

func (w *holdWatch) ended(tab *netTab, why error) bool {
	if tab == nil {
		return true
	}
	i := w.i
	i.mu.Lock()
	defer i.mu.Unlock()
	i.news = append(i.news, func() { i.tabGone(tab.id, why) })
	return false
}

// hearNews acts on what the log told. The goroutine that reads from the browser
// calls it after each event, so a request the page gave up is let go before the
// next one pauses.
func (i *interceptor) hearNews() {
	i.mu.Lock()
	news := i.news
	i.news = nil
	i.mu.Unlock()
	for _, act := range news {
		act()
	}
}

// ---- the end of the session ----

// EndHolds implements core.NetworkHolder.
func (d *Driver) EndHolds() { d.fetch.close() }

// close fails what is held, and from then on every request that a hold matches,
// so that none goes out while the session ends and the browser closes. The waits
// end.
func (i *interceptor) close() {
	if i == nil {
		return
	}
	i.mu.Lock()
	defer i.unlock()
	if i.closing {
		return
	}
	i.closing = true
	i.endWaits()
	i.waiting = nil
	for r := range i.requests {
		if r.timer.Stop(); !r.over {
			i.abort(r)
		}
	}
}

// unsafeToClose waits for Chrome to have failed what close failed, and fails the
// mocked requests whose answers still wait. It says why a held request could still
// go out at Browser.close, "" when none can. stuck is the step that is stuck, if
// any.
func (i *interceptor) unsafeToClose(stuck string) string {
	if i == nil {
		return ""
	}
	i.mu.Lock()
	i.failQueued()
	inForce := len(i.holds) > 0
	var held []*heldRequest
	var calls []*pendingCall
	for r := range i.requests {
		held = append(held, r)
		for _, a := range r.attempts {
			calls = append(calls, a.done)
		}
	}
	i.mu.Unlock()
	switch {
	case !inForce && len(held) == 0:
		return ""
	case stuck != "":
		return fmt.Sprintf("there is a hold, and %s is stuck", stuck)
	}
	ctx, cancel := context.WithTimeout(i.lost, closeHoldWait)
	defer cancel()
	i.client.load().wait(ctx, closeHoldWait, calls)
	i.mu.Lock()
	defer i.mu.Unlock()
	held = slices.DeleteFunc(held, func(r *heldRequest) bool { return r.state != "" })
	if len(held) == 0 {
		return ""
	}
	left := count(len(held), "held request")
	refused := slices.IndexFunc(held, func(r *heldRequest) bool { return r.refused != nil })
	switch {
	case i.lost.Err() != nil:
		return fmt.Sprintf("the connection to it ended before it confirmed that %s failed", left)
	case refused >= 0:
		return fmt.Sprintf("it did not fail %s: %s", left, whyRefused(held[refused].refused))
	}
	return fmt.Sprintf("it did not confirm within %s that %s failed", closeHoldWait, left)
}

// ---- the steps ----

// HoldNetwork implements core.NetworkHolder.
func (d *Driver) HoldNetwork(step *flow.HoldNetworkStep) *core.CommandResult {
	return d.watchStep(step, func() *core.CommandResult {
		h := &networkHold{name: step.Name, tab: string(d.page.TargetID), session: string(d.page.SessionID),
			url: step.URL, method: step.Method, all: step.Count == flow.HoldAll, timeout: msDuration(step.EffectiveHoldTimeoutMs())}
		if err := d.fetch.arm(d.page.GetContext(), h); err != nil {
			return errorResult(fmt.Errorf("holdNetwork: %w", err), "")
		}
		what := "the next request"
		if h.all {
			what = "every request"
		}
		return dataResult(fmt.Sprintf("Holding %s to %s as %q", what, RedactedURL(step.URL), step.Name), nil)
	})
}

// WaitForHeldRequest implements core.NetworkHolder. It uses no page, so it does
// not wait for a step that is stuck, and leaves a dialog open.
func (d *Driver) WaitForHeldRequest(step *flow.WaitForHeldRequestStep, limit int) *core.CommandResult {
	if err := d.netlog.whyOff(); err != nil {
		return offResult(step, err)
	}
	found, tab, err := d.fetch.awaitHeld(d.stepContext(), step)
	if err != nil {
		res := errorResult(fmt.Errorf("waitForHeldRequest: %w", err), "")
		if d.keepRunOut(res) {
			res.Evidence = d.captureEvidence(proto.TargetTargetID(tab))
		}
		return res
	}
	if found.PostData != nil && found.Size() > limit {
		found.PostData, found.PostDataTruncated = nil, true
	}
	return dataResult(fmt.Sprintf("Held: %s %s", found.Method, RedactedURL(found.URL)), found)
}

// awaitHeld waits for the request step asks for. tab is the hold's, for the
// evidence of a wait that ran out.
func (i *interceptor) awaitHeld(ctx context.Context, step *flow.WaitForHeldRequestStep) (found *core.HeldRequest, tab string, err error) {
	timeout := time.NewTimer(msDuration(step.EffectiveTimeoutMs()))
	defer timeout.Stop()
	for last := false; ; {
		i.mu.Lock()
		moved := i.moved
		h, err := i.inForce(step.Name)
		if err != nil {
			i.mu.Unlock()
			return nil, tab, err
		}
		tab = h.tab
		var r *heldRequest
		if step.Index < len(h.held) {
			r = h.held[step.Index]
		}
		ranOut := h.ranOut(step, i.refusedFrames(h.tab))
		one := !h.all
		i.mu.Unlock()
		switch {
		case r != nil:
			// The log shows it held by the time the step answers, or knows that
			// the page gave it up.
			if over, canceled := i.tellLog(r.mark); over {
				i.mu.Lock()
				i.givenUp(r, canceled)
				i.unlock()
				continue
			}
			data := r.data
			return &data, tab, nil
		case one && step.Index > 0:
			return nil, tab, fmt.Errorf("the hold %q holds one request at a time, so none has index %d", step.Name, step.Index)
		case last:
			return nil, tab, ranOut
		}
		select {
		case <-moved:
		case <-timeout.C:
			last = true
		case <-ctx.Done():
			return nil, tab, ctx.Err()
		case <-i.closed.Done():
			return nil, tab, errHoldsClosed
		case <-i.lost.Done():
			return nil, tab, errBrowserGone
		}
	}
}

// ranOut is the error of a wait for h whose timeout ran out now, which refused
// ends. The interceptor's mutex is held.
func (h *networkHold) ranOut(step *flow.WaitForHeldRequestStep, refused string) error {
	why := whyNone
	switch {
	case len(h.held) > 0:
		why = fmt.Sprintf("it has %s, and none with index %d", count(len(h.held), "request"), step.Index)
	case h.last != "":
		why = "it has none now: " + h.last
	}
	return ranOutError(fmt.Sprintf("the hold %q had no such request within the timeout of %dms: %s%s", h.name, step.EffectiveTimeoutMs(), why, h.note()+refused))
}

// ReleaseNetwork implements core.NetworkHolder. It uses no page either.
func (d *Driver) ReleaseNetwork(step *flow.ReleaseNetworkStep) *core.CommandResult {
	if err := d.netlog.whyOff(); err != nil {
		return offResult(step, err)
	}
	released, err := d.fetch.release(d.stepContext(), step)
	if err != nil {
		return errorResult(fmt.Errorf("releaseNetwork: %w", err), "")
	}
	return dataResult(fmt.Sprintf("Released %s of %q", count(released, "request"), step.Name), &core.NetworkReleaseResult{Released: released})
}

// release settles what the hold has as step says, and waits once for Chrome's
// answers.
func (i *interceptor) release(ctx context.Context, step *flow.ReleaseNetworkStep) (released int, err error) {
	settle := i.settler(step)
	i.mu.Lock()
	h, err := i.inForce(step.Name)
	if err == nil && len(h.held) == 0 {
		why := h.last
		if why == "" {
			why = whyNone
		}
		err = fmt.Errorf("the hold %q has nothing to release: %s%s", step.Name, why, h.note())
	}
	if err != nil {
		i.mu.Unlock()
		return 0, err
	}
	requests := h.held[:1]
	if step.All() {
		requests = h.held
		h.releasing++
	}
	requests = slices.Clone(requests)
	attempts := make([]*attempt, len(requests))
	calls := make([]*pendingCall, len(requests))
	for n, r := range requests {
		attempts[n] = settle(r)
		calls[n] = attempts[n].done
	}
	i.unlock()

	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	defer context.AfterFunc(i.lost, func() { cancel(errBrowserGone) })()
	defer context.AfterFunc(i.closed, func() { cancel(errHoldsClosed) })()
	i.client.load().wait(ctx, recordCallWait, calls)

	i.mu.Lock()
	defer i.unlock()
	if step.All() {
		h.releasing--
	}
	released, err = i.tally(ctx, step, h, requests, attempts)
	i.giveWaiting() // h takes again, should it stay in force
	return released, err
}

// settler is how step settles a request. All of them share one copy of a body.
func (i *interceptor) settler(step *flow.ReleaseNetworkStep) func(*heldRequest) *attempt {
	switch step.Action {
	case flow.ReleaseFulfill:
		answer := newCannedAnswer(step.Response.Mock())
		return func(r *heldRequest) *attempt {
			return i.letGo(r, holdFulfilled, func(then func(error)) { i.fulfill(r.s, r.p, &answer, then) })
		}
	case flow.ReleaseFail:
		reason := proto.NetworkErrorReason(step.Reason)
		if reason == "" {
			reason = proto.NetworkErrorReasonFailed
		}
		return func(r *heldRequest) *attempt {
			return i.letGo(r, holdFailed, func(then func(error)) { i.fail(r.s, r.p, reason, then) })
		}
	}
	return func(r *heldRequest) *attempt { return i.letGo(r, holdContinued, i.onward(r)) }
}

// tally is what became of the requests a release was to settle. mu is held.
func (i *interceptor) tally(ctx context.Context, step *flow.ReleaseNetworkStep, h *networkHold, requests []*heldRequest, attempts []*attempt) (released int, err error) {
	unanswered, why := 0, ""
	var refused error
	for n, a := range attempts {
		switch r := requests[n]; {
		case a.took:
			released++
		case a.refused != nil && r.state == "" && !r.over:
			refused = a.refused
		case !a.ended:
			unanswered++
		case i.closing:
			why = errHoldsClosed.Error()
		case why != "":
		case h.ended != "":
			why = h.ended
		case r.state == holdCanceled:
			why = whyCanceled
		default:
			why = h.last
		}
	}
	of := fmt.Sprintf("released %d of %s of the hold %q", released, count(len(requests), "request"), step.Name)
	switch {
	case unanswered > 0 && ctx.Err() != nil:
		return 0, fmt.Errorf("%s, and %d got no answer: %w", of, unanswered, context.Cause(ctx))
	case unanswered > 0:
		return 0, fmt.Errorf("%s: the browser has not answered for %d, which stay held until it does or their timeout%s", of, unanswered, h.note())
	case refused != nil:
		return 0, fmt.Errorf("%s: the browser refused the rest, which stay held: %s%s", of, whyRefused(refused), h.note())
	case released == 0:
		return 0, fmt.Errorf("released nothing of the hold %q: %s%s", step.Name, why, h.note())
	}
	if step.All() && h.ended == "" && len(h.held) == 0 {
		h.missed = 0
		i.endHold(h, whyReleased)
	}
	return released, nil
}
