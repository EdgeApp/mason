package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The interception of a browser's requests: mockNetwork, blockNetwork and the
// holds (hold.go).
//
// Interception is on per tab, and every request is answered on the CDP session
// it paused on, whatever tab is current: go-rod's on the tab, or the network
// recorder's on a frame in a process of its own, where the holds alone act. The
// goroutine that reads from the browser hands each pause to the interceptor in
// arrival order, and go-rod does not see it. That goroutine must not wait for
// the browser, so the interceptor only posts calls. A hold comes first, then a
// block, then a mock, and then the network.
//
// All calls share one connection, first in, first out, so the answers that carry
// a body take turns (answerQueue): a step's own calls wait behind few of them.

import (
	"container/list"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// errInterceptionGone is Chrome's answer about a request that is no longer
// paused: the page canceled it, or another call answered it.
var errInterceptionGone = &rodcdp.Error{Code: -32602, Message: "Invalid InterceptionId."}

// maxAnswerBytes is what the answers with a body weigh at most that are posted
// and that Chrome has not answered. One that weighs more goes alone. Chrome takes
// some 40 MB a second, and a step makes dozens of calls, each behind what is
// posted. With less, answers of 1 MB take no less time in all than one by one.
const maxAnswerBytes = 2 << 20

// networkMock answers the requests that match it.
type networkMock struct {
	pattern string
	method  string // empty for all methods
	answer  cannedAnswer
}

func (m *networkMock) matches(url, method string) bool {
	return matchURLPattern(url, m.pattern) && (m.method == "" || strings.EqualFold(m.method, method))
}

// networkBlock fails the requests that match one of its patterns.
type networkBlock struct{ patterns []string }

func (b *networkBlock) matches(url string) bool {
	return slices.ContainsFunc(b.patterns, func(p string) bool { return matchURLPattern(url, p) })
}

// cannedAnswer is an answer Mason gives in the server's place. All the calls
// that give it share its one copy of the body.
type cannedAnswer struct {
	status  int
	phrase  string
	headers []*proto.FetchHeaderEntry
	body    []byte
}

func newCannedAnswer(r flow.MockResponseSpec) cannedAnswer {
	a := cannedAnswer{status: r.Status, body: []byte(r.Body)}
	if a.status == 0 {
		a.status = http.StatusOK
	}
	// Chrome knows no phrase for some statuses, and refuses those without one.
	if a.phrase = http.StatusText(a.status); a.phrase == "" {
		a.phrase = fmt.Sprintf("Status %d", a.status)
	}
	for k, v := range r.Headers {
		a.headers = append(a.headers, &proto.FetchHeaderEntry{Name: k, Value: v})
	}
	return a
}

// to is the call that gives the answer to the paused request id.
func (a *cannedAnswer) to(id proto.FetchRequestID) *fulfillRequest {
	return &fulfillRequest{proto.FetchFulfillRequest{
		RequestID: id, ResponseCode: a.status, ResponsePhrase: a.phrase, ResponseHeaders: a.headers, Body: a.body,
	}}
}

// fulfillRequest is Fetch.fulfillRequest's parameters. They are encoded only as
// the call is written (cdpsocket.go).
type fulfillRequest struct{ proto.FetchFulfillRequest }

// size is what the body takes on the connection (callLoad).
func (p *fulfillRequest) size() int { return base64.StdEncoding.EncodedLen(len(p.Body)) }

// pausedRequest is the part of Fetch.requestPaused that is used. Nothing keeps
// the event, which can hold a large body.
type pausedRequest struct {
	ID         proto.FetchRequestID `json:"requestId"`
	NetworkID  string               `json:"networkId"`
	Redirected string               `json:"redirectedRequestId"`
	Request    struct {
		URL    string `json:"url"`
		Method string `json:"method"`
	} `json:"request"`
	// nth is the number of its event (eventsRead).
	nth int64
	// wanted says that a hold is for it, and the page has not given it up. aborted
	// says that the session's end fails it, whatever was to answer it before. Both
	// are under the interceptor's mutex.
	wanted, aborted bool
}

// maxSettledMarks bounds the marks of settled requests that the log has not
// heard of. The newest stay.
const maxSettledMarks = 1000

// queuedAnswer is an answer with a body that waits for its turn.
type queuedAnswer struct {
	s      *fetchSession
	p      *pausedRequest
	params *fulfillRequest
	then   func(error)
}

func (q *queuedAnswer) size() int64 { return int64(q.params.size()) }

// answerQueue bounds the bodies on the connection. It is under the interceptor's
// mutex.
type answerQueue struct {
	queued []*queuedAnswer // oldest first
	posted int64           // what the posted ones weigh that have not ended
	last   bool            // the browser closes next, so none may wait
}

// heldMark is what the network log is to show of a request that a hold has or
// had. The interceptor keeps it until the log has heard of the request, and the
// log from then on. Only the fields above shown never change.
type heldMark struct {
	id, url    string // the log's request id
	redirected bool   // a redirect led to the request
	name       string // the hold's
	since      time.Time

	shown *netHold // under the interceptor's mutex, which shows it first
	// heard says that the log has the mark. It is set under both mutexes, so
	// either one is enough to read it.
	heard   bool
	settled *list.Element // in interceptor.settled: settled, and not heard
}

func newHeldMark(p *pausedRequest, name string) *heldMark {
	return &heldMark{id: p.NetworkID, url: p.Request.URL, redirected: p.Redirected != "", name: name, since: time.Now()}
}

// fetchSession is a CDP session on which requests may pause: a tab's, known from
// the first time interception is turned on there, or a frame's (frameStarted).
type fetchSession struct {
	id  string
	tab string // the tab's target
	// frame is what errors call the frame, "" on a tab's own session, parent the
	// session above it, and top the recorder's on the tab.
	frame, parent, top string
	// ctx ends when Chrome says that the session has, and with the
	// interceptor's: its calls get no answer then.
	ctx    context.Context
	cancel context.CancelFunc
	// rules says whether the mocks and blocks act here.
	rules bool
	// on says whether Chrome was last asked to turn interception on or off, in
	// call, which is nil while it never was.
	on   bool
	call *pendingCall
	// heldFrom is the first event whose pause a hold may have. Chrome sends on
	// what is paused as interception goes off, so after that it is the first one
	// past the answer to the next Fetch.enable, and until then there is none.
	heldFrom int64
	// requests is how many of interceptor.requests paused here.
	requests int
}

// interceptor answers the paused requests of a browser. A nil one has nothing
// to clear, close or stop.
type interceptor struct {
	client postingClient
	log    *networkLog
	// ctx is the calls' own, and outlasts the steps and the recorder: a call
	// whose context ends is dropped unsent, and its request would stay paused.
	ctx    context.Context
	cancel context.CancelFunc

	// mu is never held while a CDP call is waited for, nor across a call of the
	// log's, which takes mu under its own. What needs the log or posts an answer
	// is put off until unlock.
	mu       sync.Mutex
	putOff   []func()
	mocks    []*networkMock
	blocks   []*networkBlock
	sessions map[string]*fetchSession
	// unheard are the marks whose requests the log has not heard of, by request
	// id, in the order of the pauses: a redirect's hops share one id. settled
	// are those of them whose hold has ended, oldest first.
	unheard map[string][]*heldMark
	settled *list.List // of *heldMark

	answerQueue
	holdBook // hold.go
}

// startInterceptor has client's reader hand its pauses to a new interceptor.
func startInterceptor(client *recordingClient, l *networkLog) *interceptor {
	i := &interceptor{client: client.postingClient, log: l, sessions: map[string]*fetchSession{},
		unheard: map[string][]*heldMark{}, settled: list.New(), holdBook: newHoldBook(l)}
	i.watch = &holdWatch{i}
	i.ctx, i.cancel = context.WithCancel(context.Background())
	l.holdsFrom(i)
	client.fetch.Store(i)
	return i
}

// stop ends the calls that have no answer. The browser must be gone.
func (i *interceptor) stop() {
	if i != nil {
		i.cancel()
		i.endWaits()
		i.loseThem()
	}
}

// later puts do off until mu is free. mu is held.
func (i *interceptor) later(do func()) { i.putOff = append(i.putOff, do) }

// unlock frees mu, and then does what was put off, in order.
func (i *interceptor) unlock() {
	do := i.putOff
	i.putOff = nil
	i.mu.Unlock()
	for _, f := range do {
		f()
	}
}

// take handles e, the nth event, when it is a pause on a session of the
// interceptor's, and says so. It looks at the end of a session too, which is
// others' to see as well.
func (i *interceptor) take(e *rodcdp.Event, nth int64) bool {
	switch e.Method {
	case "Fetch.requestPaused":
		i.mu.Lock()
		s := i.sessions[e.SessionID]
		i.mu.Unlock()
		if s == nil {
			return false
		}
		p := pausedRequest{nth: nth}
		if err := json.Unmarshal(e.Params, &p); err != nil {
			log.Printf("[browser] %s: %v", e.Method, err)
			return true
		}
		if !i.hold(s, &p, e.Params) {
			i.pass(s, &p, nil)
		}
		return true
	case "Target.detachedFromTarget":
		var ev cdpTargetEvent
		if json.Unmarshal(e.Params, &ev) == nil {
			i.ended(ev.SessionID)
		}
	}
	return false
}

// ended forgets a session Chrome has ended and the frames' under it, and ends
// the calls on them that wait for an answer.
func (i *interceptor) ended(session string) {
	i.mu.Lock()
	defer i.unlock()
	i.endSessions(session)
}

// endSessions is ended, with mu held. A tab's end is known here before the calls
// on its frames end, for a holdNetwork that waits for those.
func (i *interceptor) endSessions(session string) {
	if s := i.sessions[session]; s != nil {
		i.sessionGone(s)
	}
	for _, s := range i.sessions {
		if s.frame != "" && s.top == session {
			i.endTab(s.tab, whyClosed)
		}
	}
	for _, s := range i.sessions {
		if s.frame != "" && s.parent == session {
			i.endSessions(s.id)
		}
	}
}

// rule is the block or the mock that p meets on s, a block before any mock and
// the older mock first.
func (i *interceptor) rule(s *fetchSession, p *pausedRequest) (blocked bool, mock *networkMock) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if !s.rules || p.aborted || p.wanted && i.closing {
		return false, nil
	}
	url, method := p.Request.URL, p.Request.Method
	if slices.ContainsFunc(i.blocks, func(b *networkBlock) bool { return b.matches(url) }) {
		return true, nil
	}
	if n := slices.IndexFunc(i.mocks, func(m *networkMock) bool { return m.matches(url, method) }); n >= 0 {
		return false, i.mocks[n]
	}
	return false, nil
}

// pass answers a request that paused on s by the rules in force: it is blocked,
// mocked, or goes to its server. then, when not nil, is told Chrome's answer to
// the last call that takes.
func (i *interceptor) pass(s *fetchSession, p *pausedRequest, then func(error)) {
	blocked, mock := i.rule(s, p)
	switch {
	case blocked:
		i.mark(p, false, true)
		i.fail(s, p, proto.NetworkErrorReasonBlockedByClient, then)
	case mock != nil:
		i.mark(p, true, false)
		i.fulfill(s, p, &mock.answer, func(err error) {
			if err != nil && !goneRequest(err) && !errors.Is(err, errHoldsClosed) {
				i.mockRefused(p, err)
				i.resume(s, p, then)
			} else if then != nil {
				then(err)
			}
		})
	default:
		i.resume(s, p, then)
	}
}

// goneRequest reports whether err is Chrome's answer that it no longer has the
// request, or the session it paused on.
func goneRequest(err error) bool {
	return errors.Is(err, errInterceptionGone) || errors.Is(err, rodcdp.ErrSessionNotFound)
}

// The three ways to answer a paused request. then is told Chrome's answer. Chrome
// gets the answers to one request in the order they were given. Once the session
// ends, a request that a hold is for is only failed (tooLate).

func (i *interceptor) resume(s *fetchSession, p *pausedRequest, then func(error)) {
	i.mu.Lock()
	defer i.unlock()
	if i.tooLate(s, p, then) {
		return
	}
	i.postQueued(p)
	i.answer(s, "Fetch.continueRequest", proto.FetchContinueRequest{RequestID: p.ID}, then)
}

func (i *interceptor) fail(s *fetchSession, p *pausedRequest, reason proto.NetworkErrorReason, then func(error)) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.postQueued(p)
	i.postFail(s, p, reason, then)
}

func (i *interceptor) fulfill(s *fetchSession, p *pausedRequest, a *cannedAnswer, then func(error)) {
	i.mu.Lock()
	defer i.unlock()
	if i.tooLate(s, p, then) {
		return
	}
	q := &queuedAnswer{s: s, p: p, params: a.to(p.ID), then: then}
	switch {
	case q.size() == 0:
		i.postQueued(p)
		i.postAnswer(q)
	case len(i.queued) == 0 && i.hasRoom(q):
		i.postAnswer(q)
	case i.last:
		i.postFail(s, p, proto.NetworkErrorReasonAborted, then)
	default:
		i.queued = append(i.queued, q)
		i.client.load().add(q.size()) // the waits for it count what is ahead of it
	}
}

// tooLate reports whether p must not get its answer, because the session's end
// came between the decision to give it and now. Nothing is posted when that fails
// p by itself, and then is told errHoldsClosed. Any other request that a hold is
// for is failed here. mu is held until the answer is posted.
func (i *interceptor) tooLate(s *fetchSession, p *pausedRequest, then func(error)) bool {
	switch {
	case p.aborted:
		if then != nil {
			i.later(func() { then(errHoldsClosed) })
		}
	case p.wanted && i.closing:
		i.dropQueued(p)
		i.postFail(s, p, proto.NetworkErrorReasonAborted, then)
	default:
		return false
	}
	return true
}

// answer posts an answer, and returns its call. mu is held.
func (i *interceptor) answer(s *fetchSession, method string, params any, then func(error)) *pendingCall {
	var told func([]byte, error)
	if then != nil {
		told = func(_ []byte, err error) { then(err) }
	}
	return i.client.post(s.ctx, s.id, method, params, told)
}

func (i *interceptor) postFail(s *fetchSession, p *pausedRequest, reason proto.NetworkErrorReason, then func(error)) {
	i.answer(s, "Fetch.failRequest", proto.FetchFailRequest{RequestID: p.ID, ErrorReason: reason}, then)
}

// hasRoom reports whether q can be posted now. mu is held.
func (i *interceptor) hasRoom(q *queuedAnswer) bool {
	return i.posted == 0 || i.posted+q.size() <= maxAnswerBytes
}

// postAnswer posts q. However its call ends, by Chrome's answer, with its session
// or with the connection, the next in the queue then has its turn. mu is held.
func (i *interceptor) postAnswer(q *queuedAnswer) {
	size := q.size()
	i.posted += size
	c := i.answer(q.s, "Fetch.fulfillRequest", q.params, q.then)
	if size == 0 {
		return
	}
	go func() {
		<-c.done
		i.mu.Lock()
		defer i.mu.Unlock()
		i.posted -= size
		for len(i.queued) > 0 && i.hasRoom(i.queued[0]) {
			i.postAnswer(i.unqueue(0))
		}
	}()
}

// unqueue takes the nth answer out of the queue. mu is held.
func (i *interceptor) unqueue(n int) *queuedAnswer {
	q := i.queued[n]
	i.queued = slices.Delete(i.queued, n, n+1)
	i.client.load().add(-q.size())
	return q
}

// postQueued posts the answers to p that wait, before their turn. mu is held.
func (i *interceptor) postQueued(p *pausedRequest) {
	for _, q := range i.dropQueued(p) {
		i.postAnswer(q)
	}
}

// dropQueued takes the answers to p out of the queue. mu is held.
func (i *interceptor) dropQueued(p *pausedRequest) (dropped []*queuedAnswer) {
	for n := 0; n < len(i.queued); {
		if i.queued[n].p == p {
			dropped = append(dropped, i.unqueue(n))
		} else {
			n++
		}
	}
	return dropped
}

// failQueued fails what still waits for its answer, and lets none wait from then
// on: Browser.close would send such a request to its server. mu is held.
func (i *interceptor) failQueued() {
	i.last = true
	for len(i.queued) > 0 {
		q := i.unqueue(0)
		i.postFail(q.s, q.p, proto.NetworkErrorReasonAborted, q.then)
	}
}

func (i *interceptor) mark(p *pausedRequest, mocked, blocked bool) {
	i.log.mark(p.NetworkID, p.Request.URL, p.Redirected != "", mocked, blocked)
}

// setState puts m in state, which tellLog then has the log show. mu is held.
func (i *interceptor) setState(m *heldMark, state string) {
	m.shown = &netHold{Name: m.name, State: state}
	if state != holdHeld {
		ms := time.Since(m.since).Milliseconds()
		m.shown.HeldMs = &ms
	}
	i.awaitLog(m)
}

// tellLog has the log show m's state. It says whether the request is already
// over, and whether the page canceled it. Of two calls at once the log shows the
// later state, because it asks for it. mu must be free.
func (i *interceptor) tellLog(m *heldMark) (over, canceled bool) {
	over, canceled = i.log.holdChanged(m)
	// Only now is it known whether m still waits for the log.
	i.mu.Lock()
	defer i.mu.Unlock()
	for i.settled.Len() > maxSettledMarks {
		i.dropMark(i.settled.Front().Value.(*heldMark))
	}
	return over, canceled
}

// awaitLog keeps m until the log hears of its request. One without a network id
// it never does. mu is held.
func (i *interceptor) awaitLog(m *heldMark) {
	if m.heard || m.id == "" {
		return
	}
	if !slices.Contains(i.unheard[m.id], m) {
		i.unheard[m.id] = append(i.unheard[m.id], m)
	}
	held := m.shown.is(holdHeld)
	switch {
	case !held && m.settled == nil:
		m.settled = i.settled.PushBack(m)
	case held && m.settled != nil: // the browser refused the release
		i.settled.Remove(m.settled)
		m.settled = nil
	}
}

// dropMark takes m out of those that wait for the log. mu is held.
func (i *interceptor) dropMark(m *heldMark) {
	left := slices.DeleteFunc(i.unheard[m.id], func(other *heldMark) bool { return other == m })
	if i.unheard[m.id] = left; len(left) == 0 {
		delete(i.unheard, m.id)
	}
	if m.settled != nil {
		i.settled.Remove(m.settled)
		m.settled = nil
	}
}

// unheardMark is the mark of the request id to url, which the log has just heard
// of, nil when no hold had it. The log calls it, and hear, under its own mutex.
func (i *interceptor) unheardMark(id, url string, redirected bool) *heldMark {
	if i == nil {
		return nil
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	for _, m := range i.unheard[id] {
		if m.url == url && (!m.redirected || redirected) {
			return m
		}
	}
	return nil
}

// hear gives the log m, and answers its state.
func (i *interceptor) hear(m *heldMark) *netHold {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.dropMark(m)
	m.heard = true
	return m.shown
}

// mockRefused notes that Chrome did not take the mock of a request, for a header
// it does not allow, say: the request is still paused, and goes to its server.
func (i *interceptor) mockRefused(p *pausedRequest, err error) {
	log.Printf("[browser] the browser refused the answer of a mock for %s, so the request goes to its server: %s",
		RedactedURL(p.Request.URL), whyRefused(err))
	i.mark(p, false, false)
}

// whyRefused is why Chrome refused an answer, without what its message names after
// a colon: a header, or the value of one.
func whyRefused(err error) string {
	var refused *rodcdp.Error
	if !errors.As(err, &refused) {
		return "no reason given"
	}
	why, _, _ := strings.Cut(refused.Message, ":")
	return why
}

// mock puts m in force, in tab, whose session it is, and in those where the
// rules act already.
func (i *interceptor) mock(ctx context.Context, session, tab string, m *networkMock) error {
	i.mu.Lock()
	i.mocks = append(i.mocks, m)
	i.mu.Unlock()
	err := i.enable(ctx, session, tab, true)
	if err != nil {
		i.mu.Lock()
		i.mocks = slices.DeleteFunc(i.mocks, func(other *networkMock) bool { return other == m })
		i.mu.Unlock()
	}
	return err
}

// block puts b in force, as mock does.
func (i *interceptor) block(ctx context.Context, session, tab string, b *networkBlock) error {
	i.mu.Lock()
	i.blocks = append(i.blocks, b)
	i.mu.Unlock()
	err := i.enable(ctx, session, tab, true)
	if err != nil {
		i.mu.Lock()
		i.blocks = slices.DeleteFunc(i.blocks, func(other *networkBlock) bool { return other == b })
		i.mu.Unlock()
	}
	return err
}

// addSession makes a session known. mu is held.
func (i *interceptor) addSession(id, tab string) *fetchSession {
	s := &fetchSession{id: id, tab: tab}
	s.ctx, s.cancel = context.WithCancel(i.ctx)
	i.sessions[id] = s
	return s
}

// enable turns interception on in session, tab's, unless it is on. rules says
// that the mocks and blocks act there from now on. The session is known before
// Chrome is asked, so the first pause finds it.
func (i *interceptor) enable(ctx context.Context, session, tab string, rules bool) error {
	i.mu.Lock()
	s := i.sessions[session]
	if s == nil {
		s = i.addSession(session, tab)
	}
	had := s.rules
	s.rules = had || rules
	if !s.on {
		i.turn(s, true)
	}
	c := s.call
	i.mu.Unlock()
	var err error
	select {
	case <-c.done:
		err = c.err
	case <-ctx.Done():
		err = ctx.Err()
	}
	if err == nil {
		return nil
	}
	i.mu.Lock()
	s.rules = had
	if s.call == c {
		s.on = false // the next step asks again
	}
	i.mu.Unlock()
	if errors.Is(err, rodcdp.ErrSessionNotFound) {
		i.ended(session) // its end came before it was known here
	}
	return fmt.Errorf("failed to enable Fetch domain: %w", err)
}

// turn asks Chrome to turn interception on or off in s. It is posted under mu,
// so Chrome is asked in the order of the changes. mu is held.
func (i *interceptor) turn(s *fetchSession, on bool) {
	s.on = on
	if !on {
		s.heldFrom = math.MaxInt64
		s.call = i.client.post(s.ctx, s.id, "Fetch.disable", proto.FetchDisable{}, nil)
		return
	}
	var c *pendingCall
	c = i.client.post(s.ctx, s.id, "Fetch.enable", proto.FetchEnable{}, func(_ []byte, err error) {
		i.mu.Lock()
		defer i.mu.Unlock()
		if err == nil && s.call == c && s.heldFrom == math.MaxInt64 {
			s.heldFrom = i.client.eventsRead() + 1
		}
	})
	s.call = c
}

// clear lets go of what is held, drops every hold, mock and block, and turns
// interception off in every tab. Once the session ends it does nothing.
func (i *interceptor) clear(ctx context.Context) {
	if i == nil {
		return
	}
	i.mu.Lock()
	if i.closing {
		i.unlock()
		return
	}
	i.mocks, i.blocks = nil, nil
	calls := i.clearHolds()
	i.unlock()
	i.mu.Lock()
	if i.closing { // what the close fails may still be paused
		i.mu.Unlock()
		return
	}
	// Once interception is off, Chrome sends what is still paused to its server.
	for len(i.queued) > 0 {
		i.postAnswer(i.unqueue(0))
	}
	var sessions []*fetchSession
	for _, s := range i.sessions {
		s.rules = false
		was := s.on
		if was {
			i.turn(s, false)
		}
		if was || s.call != nil && !s.call.ended() {
			sessions = append(sessions, s)
			calls = append(calls, s.call)
		}
	}
	i.mu.Unlock()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(i.lost, cancel)()
	i.client.load().wait(ctx, recordCallWait, calls)
	for n, c := range calls[len(calls)-len(sessions):] {
		if err := c.failure(); err != nil && sessions[n].ctx.Err() == nil {
			log.Printf("[browser] clearNetworkMocks: failed to disable Fetch: %v", err)
		}
	}
}
