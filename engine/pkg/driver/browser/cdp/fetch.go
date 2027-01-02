package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The interception of a browser's requests: mockNetwork and blockNetwork.
//
// Interception is on per tab, and every request is answered on the CDP session
// it paused on, whatever tab is current. The goroutine that reads from the
// browser hands each pause to the interceptor in arrival order, and go-rod does
// not see it. That goroutine must not wait for the browser, so the interceptor
// only posts calls.

import (
	"container/list"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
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
}

// maxSettledMarks bounds the marks of settled requests that the log has not
// heard of. The newest stay.
const maxSettledMarks = 1000

// heldMark is what the network log is to show of a request that a hold has or
// had. The interceptor keeps it until the log has heard of the request, and the
// log from then on. Only the fields above shown never change.
type heldMark struct {
	id, url    string // the log's request id
	redirected bool   // a redirect led to the request
	name       string // the hold's
	since      time.Time

	shown *netHold // under the interceptor's mutex
	// heard says that the log has the mark. It is set under both mutexes, so
	// either one is enough to read it.
	heard   bool
	settled *list.Element // in interceptor.settled: settled, and not heard
}

func newHeldMark(p *pausedRequest, name string) *heldMark {
	return &heldMark{id: p.NetworkID, url: p.Request.URL, redirected: p.Redirected != "", name: name, since: time.Now()}
}

// fetchSession is a tab's CDP session on which interception was turned on.
type fetchSession struct {
	id string
	// ctx ends when Chrome says that the session has, and with the
	// interceptor's: its calls get no answer then.
	ctx    context.Context
	cancel context.CancelFunc
	// rules says whether the mocks and blocks act here.
	rules bool
}

// interceptor answers the paused requests of a browser. Its methods accept a
// nil one, which has nothing to clear or stop.
type interceptor struct {
	client postingClient
	log    *networkLog
	// ctx is the calls' own, and outlasts the steps and the recorder: a call
	// whose context ends is dropped unsent, and its request would stay paused.
	ctx    context.Context
	cancel context.CancelFunc

	// mu is never held across a CDP call, nor across one of the log's, which
	// takes mu under its own.
	mu       sync.Mutex
	mocks    []*networkMock
	blocks   []*networkBlock
	sessions map[string]*fetchSession
	// unheard are the marks whose requests the log has not heard of, by request
	// id, in the order of the pauses: a redirect's hops share one id. settled
	// are those of them whose hold has ended, oldest first.
	unheard map[string][]*heldMark
	settled *list.List // of *heldMark
}

// startInterceptor has client's reader hand its pauses to a new interceptor.
func startInterceptor(client *recordingClient, l *networkLog) *interceptor {
	i := &interceptor{client: client.postingClient, log: l, sessions: map[string]*fetchSession{},
		unheard: map[string][]*heldMark{}, settled: list.New()}
	i.ctx, i.cancel = context.WithCancel(context.Background())
	l.holdsFrom(i)
	client.fetch.Store(i)
	return i
}

// stop ends the calls that have no answer. The browser must be gone.
func (i *interceptor) stop() {
	if i != nil {
		i.cancel()
	}
}

// take handles e when it is a pause on a session of the interceptor's, and says
// so. It looks at the end of a session too, which is others' to see as well.
func (i *interceptor) take(e *rodcdp.Event) bool {
	switch e.Method {
	case "Fetch.requestPaused":
		i.mu.Lock()
		s := i.sessions[e.SessionID]
		i.mu.Unlock()
		if s == nil {
			return false
		}
		var p pausedRequest
		if err := json.Unmarshal(e.Params, &p); err != nil {
			log.Printf("[browser] %s: %v", e.Method, err)
			return true
		}
		i.paused(s, &p)
		return true
	case "Target.detachedFromTarget":
		var ev cdpTargetEvent
		if json.Unmarshal(e.Params, &ev) == nil {
			i.ended(ev.SessionID)
		}
	}
	return false
}

// ended forgets a session Chrome has ended, and ends the calls on it that wait
// for an answer.
func (i *interceptor) ended(session string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if s := i.sessions[session]; s != nil {
		delete(i.sessions, session)
		s.cancel()
	}
}

// rule is the block or the mock that p meets on s, a block before any mock and
// the older mock first.
func (i *interceptor) rule(s *fetchSession, p *pausedRequest) (blocked bool, mock *networkMock) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if !s.rules {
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

// paused answers a request that paused on s by the rules in force.
func (i *interceptor) paused(s *fetchSession, p *pausedRequest) {
	blocked, mock := i.rule(s, p)
	switch {
	case blocked:
		i.mark(p, false, true)
		i.client.post(s.ctx, s.id, "Fetch.failRequest", proto.FetchFailRequest{
			RequestID: p.ID, ErrorReason: proto.NetworkErrorReasonBlockedByClient,
		}, nil)
	case mock != nil:
		i.mark(p, true, false)
		i.client.post(s.ctx, s.id, "Fetch.fulfillRequest", mock.answer.to(p.ID), func(_ []byte, err error) {
			if err != nil {
				i.mockRefused(s, p, err)
			}
		})
	default:
		i.resume(s, p)
	}
}

func (i *interceptor) mark(p *pausedRequest, mocked, blocked bool) {
	i.log.mark(p.NetworkID, p.Request.URL, p.Redirected != "", mocked, blocked)
}

// setHold puts m in state and has the log show it. It says whether the request
// is already over. Of two calls at once the log shows the later state, because
// it asks for it.
func (i *interceptor) setHold(m *heldMark, state string) (over bool) {
	i.mu.Lock()
	m.shown = &netHold{Name: m.name, State: state}
	if state != holdHeld {
		ms := time.Since(m.since).Milliseconds()
		m.shown.HeldMs = &ms
	}
	i.awaitLog(m)
	i.mu.Unlock()
	over = i.log.holdChanged(m)
	// Only now is it known whether m still waits for the log.
	i.mu.Lock()
	defer i.mu.Unlock()
	for i.settled.Len() > maxSettledMarks {
		i.dropMark(i.settled.Front().Value.(*heldMark))
	}
	return over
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

// resume sends the request to its server.
func (i *interceptor) resume(s *fetchSession, p *pausedRequest) {
	i.client.post(s.ctx, s.id, "Fetch.continueRequest", proto.FetchContinueRequest{RequestID: p.ID}, nil)
}

// mockRefused sends on a request whose mock Chrome did not take, a header it
// does not allow for one: it is still paused. One that is gone needs nothing.
func (i *interceptor) mockRefused(s *fetchSession, p *pausedRequest, err error) {
	if errors.Is(err, errInterceptionGone) || errors.Is(err, rodcdp.ErrSessionNotFound) {
		return
	}
	// Chrome's message names the header it refuses after a colon.
	why := "no reason given"
	var refusal *rodcdp.Error
	if errors.As(err, &refusal) {
		why, _, _ = strings.Cut(refusal.Message, ":")
	}
	log.Printf("[browser] the browser refused the answer of a mock for %s, so the request goes to its server: %s",
		RedactedURL(p.Request.URL), why)
	i.mark(p, false, false)
	i.resume(s, p)
}

// mock puts m in force, in the tab of session and in those where the rules act
// already.
func (i *interceptor) mock(ctx context.Context, session string, m *networkMock) error {
	i.mu.Lock()
	i.mocks = append(i.mocks, m)
	i.mu.Unlock()
	err := i.enable(ctx, session)
	if err != nil {
		i.mu.Lock()
		i.mocks = slices.DeleteFunc(i.mocks, func(other *networkMock) bool { return other == m })
		i.mu.Unlock()
	}
	return err
}

// block puts b in force, as mock does.
func (i *interceptor) block(ctx context.Context, session string, b *networkBlock) error {
	i.mu.Lock()
	i.blocks = append(i.blocks, b)
	i.mu.Unlock()
	err := i.enable(ctx, session)
	if err != nil {
		i.mu.Lock()
		i.blocks = slices.DeleteFunc(i.blocks, func(other *networkBlock) bool { return other == b })
		i.mu.Unlock()
	}
	return err
}

// enable has the rules act on session, a tab's. The session is known before
// Chrome is asked, so the first pause finds it.
func (i *interceptor) enable(ctx context.Context, session string) error {
	i.mu.Lock()
	s := i.sessions[session]
	if s == nil {
		s = &fetchSession{id: session}
		s.ctx, s.cancel = context.WithCancel(i.ctx)
		i.sessions[session] = s
	}
	on := s.rules
	s.rules = true
	i.mu.Unlock()
	if on {
		return nil
	}
	c := i.client.post(s.ctx, session, "Fetch.enable", proto.FetchEnable{}, nil)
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
	s.rules = false // the next mock or block asks again
	i.mu.Unlock()
	if errors.Is(err, rodcdp.ErrSessionNotFound) {
		i.ended(session) // its end came before it was known here
	}
	return fmt.Errorf("failed to enable Fetch domain: %w", err)
}

// clear drops every rule and turns interception off in every tab. Chrome sends
// on what is still paused.
func (i *interceptor) clear(ctx context.Context) {
	if i == nil {
		return
	}
	var sessions []*fetchSession
	i.mu.Lock()
	i.mocks, i.blocks = nil, nil
	for _, s := range i.sessions {
		if s.rules {
			s.rules = false
			sessions = append(sessions, s)
		}
	}
	i.mu.Unlock()
	calls := make([]*pendingCall, len(sessions))
	for n, s := range sessions {
		calls[n] = i.client.post(s.ctx, s.id, "Fetch.disable", proto.FetchDisable{}, nil)
	}
	i.client.load().wait(ctx, recordCallWait, calls)
	for n, s := range sessions {
		if err := calls[n].failure(); err != nil && s.ctx.Err() == nil {
			log.Printf("[browser] clearNetworkMocks: failed to disable Fetch: %v", err)
		}
	}
}
