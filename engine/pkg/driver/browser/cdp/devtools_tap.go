package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The tap between go-rod and the browser's CDP connection, through which the
// DevTools endpoint (devtools.go) has sessions of its own. go-rod's events
// have one consumer, the recorder's client, so the endpoint takes its
// messages below go-rod, which sees every other message as Chrome sent it.
//
// Read runs on go-rod's one reading goroutine, so it never waits for a page
// socket: it puts a message on the socket's queue, and the socket's own
// goroutine turns it into the frontend's.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	rodcdp "github.com/go-rod/rod/lib/cdp"
)

const (
	// The ids of the endpoint's calls: above go-rod's, which count up from
	// 1, and pipeReadyID, and within the 32 bits Chrome takes.
	tapFirstID = pipeReadyID + 1
	tapLastID  = 1<<31 - 1

	// maxPageSockets is how many page sockets a browser has at once.
	maxPageSockets = 16
	// pageSocketBudget is what the page sockets of a browser may have
	// queued, all together.
	pageSocketBudget = 128 << 20
)

// detachWait bounds the end of a page socket's session. Tests shorten it.
var detachWait = 5 * time.Second

var (
	errTapClosed   = errors.New("the browser has closed")
	errSocketLimit = errors.New("this browser already has 16 DevTools connections; close one first")
	errNoSession   = errors.New("no such session")
	errSocketEnded = errors.New("the DevTools connection has ended")
)

// devtoolsTap is the CDP transport go-rod gets.
type devtoolsTap struct {
	ws     rodcdp.WebSocketable
	sendMu sync.Mutex
	// active is false while the endpoint has nothing here, and Read then
	// looks at no message.
	active atomic.Bool

	// Set before the first page socket. Read calls both, with mu held.
	// conditionsCleared says that Chrome may have dropped the network
	// conditions, and rootEnded that a page socket's session is over and
	// whether its frontend had changed the viewport.
	conditionsCleared func()
	rootEnded         func(target string, viewport bool)

	gone chan struct{} // closed when the browser's connection ends

	mu       sync.Mutex
	over     bool
	lastID   int
	calls    map[int]*tapCall
	sessions map[string]*tapSession
	sockets  map[*pageSocket]struct{}
	queued   int // bytes, of every socket
	changes  int // counts the viewports frontends set
}

// tapSession is a CDP session of a page socket: its root, or one Chrome
// opened below that for a worker or a cross-site frame.
type tapSession struct {
	id      string
	parent  *tapSession // nil for the root
	socket  *pageSocket
	closing bool // the root's detach is on its way
}

// tapCall is a call of the endpoint's that Chrome has yet to answer.
type tapCall struct {
	session string
	// socket and id are set for a frontend's call: the answer is its.
	socket *pageSocket
	id     *int64
	// clears is set when the call may leave no network conditions.
	clears bool
	// metrics is the viewport the call sets, and unsetsMetrics is set for
	// one that takes it back.
	metrics       json.RawMessage
	unsetsMetrics bool
	// answered runs in Read, with mu held.
	answered func(msg []byte, failed bool)
}

// queuedMessage is one of Chrome's messages on its way to a frontend, whose
// own id an answer goes back under.
type queuedMessage struct {
	msg []byte
	id  *int64
}

// pageSocket is one frontend's connection to a page.
type pageSocket struct {
	target string
	wake   chan struct{} // the queue has a message
	done   chan struct{} // closed when the socket is to end

	// Guarded by the tap's mu.
	root    *tapSession
	queue   []queuedMessage
	bytes   int // queued, with the message being written
	ended   bool
	reason  string
	touched bool // the frontend changed the viewport at some time
	// metrics is the frontend's viewport while it is in force, set as
	// change number metricsAt.
	metrics   json.RawMessage
	metricsAt int

	// overrides is what the frontend set of what Mason may hold too
	// (devtools.go).
	overrides frontendOverrides
}

func newDevtoolsTap(ws rodcdp.WebSocketable) *devtoolsTap {
	return &devtoolsTap{
		ws: ws, gone: make(chan struct{}), lastID: pipeReadyID,
		conditionsCleared: func() {}, rootEnded: func(string, bool) {},
		calls: map[int]*tapCall{}, sessions: map[string]*tapSession{}, sockets: map[*pageSocket]struct{}{},
	}
}

// Send writes one message of go-rod's or the endpoint's.
func (t *devtoolsTap) Send(data []byte) error {
	t.sendMu.Lock()
	defer t.sendMu.Unlock()
	return t.ws.Send(data)
}

// Read returns the next message that is go-rod's.
func (t *devtoolsTap) Read() ([]byte, error) {
	for {
		msg, err := t.ws.Read()
		if err != nil {
			t.close()
			return nil, err
		}
		if !t.active.Load() || !t.take(msg) {
			return msg, nil
		}
	}
}

// close ends every page socket: the browser's connection is over.
func (t *devtoolsTap) close() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.over {
		return
	}
	t.over = true
	close(t.gone)
	for s := range t.sockets {
		t.endLocked(s, errTapClosed.Error())
	}
	clear(t.calls)
	clear(t.sessions)
	t.settleLocked()
}

// settleLocked notes whether Read has to look at messages. mu is held.
func (t *devtoolsTap) settleLocked() {
	t.active.Store(len(t.calls) > 0 || len(t.sessions) > 0 || len(t.sockets) > 0)
}

// take handles msg when it is the endpoint's, and says so.
func (t *devtoolsTap) take(msg []byte) bool {
	h, ok := readHeader(msg)
	if !ok {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	switch {
	case h.id >= tapFirstID:
		t.answerLocked(h, msg)
		return true
	case h.id != 0:
		return false
	case h.session == "":
		if h.method == "Target.detachedFromTarget" {
			t.rootDetachedLocked(msg)
		}
		return false // go-rod's too
	}
	s := t.sessions[h.session]
	if s == nil {
		return false
	}
	if h.method == "Target.attachedToTarget" {
		if id := sessionIn(msg); id != "" && t.sessions[id] == nil {
			t.sessions[id] = &tapSession{id: id, parent: s, socket: s.socket}
		}
	}
	t.queueLocked(s.socket, queuedMessage{msg: msg})
	if h.method == "Target.detachedFromTarget" {
		if child := t.sessions[sessionIn(msg)]; child != nil && child.parent != nil {
			t.dropLocked(child)
			t.conditionsCleared()
		}
	}
	return true
}

// answerLocked hands an answer to the call it is for. One whose caller has
// gone is dropped. mu is held.
func (t *devtoolsTap) answerLocked(h cdpHeader, msg []byte) {
	c := t.calls[h.id]
	if c == nil {
		return
	}
	delete(t.calls, h.id)
	if c.answered != nil {
		c.answered(msg, h.failed)
	}
	if s := c.socket; s != nil {
		switch {
		case h.failed || s.ended:
		case c.metrics != nil:
			t.changes++
			s.metrics, s.metricsAt = c.metrics, t.changes
		case c.unsetsMetrics:
			s.metrics = nil
		}
		t.queueLocked(s, queuedMessage{msg: msg, id: c.id})
	}
	if c.clears {
		t.conditionsCleared()
	}
	t.settleLocked()
}

// rootDetachedLocked ends the page socket whose session Chrome ended itself,
// as when its page closes. mu is held.
func (t *devtoolsTap) rootDetachedLocked(msg []byte) {
	s := t.sessions[sessionIn(msg)]
	if s == nil || s.parent != nil || s.closing {
		return
	}
	t.dropLocked(s)
	t.endLocked(s.socket, "the page has closed")
	t.rootEnded(s.socket.target, s.socket.touched)
	t.settleLocked()
}

// dropLocked forgets s, the sessions below it and their calls. mu is held.
func (t *devtoolsTap) dropLocked(s *tapSession) {
	delete(t.sessions, s.id)
	for id, c := range t.calls {
		if c.session == s.id {
			delete(t.calls, id)
		}
	}
	for _, child := range t.sessions {
		if child.parent == s {
			t.dropLocked(child)
		}
	}
}

// queueLocked puts m on s's queue. When it does not fit the budget, the
// socket with the most queued bytes is ended, until it does. mu is held.
func (t *devtoolsTap) queueLocked(s *pageSocket, m queuedMessage) {
	if s.ended {
		return
	}
	for t.queued+len(m.msg) > pageSocketBudget {
		most := s
		for other := range t.sockets {
			if other.bytes > most.bytes {
				most = other
			}
		}
		t.endLocked(most, "the connection fell too far behind the browser")
		if most == s {
			return
		}
	}
	s.queue = append(s.queue, m)
	s.bytes += len(m.msg)
	t.queued += len(m.msg)
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// queue puts a message of the endpoint's own on s's queue.
func (t *devtoolsTap) queue(s *pageSocket, msg []byte) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.queueLocked(s, queuedMessage{msg: msg})
}

// next takes the next message off s's queue. It counts until written.
func (t *devtoolsTap) next(s *pageSocket) (queuedMessage, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(s.queue) == 0 {
		return queuedMessage{}, false
	}
	m := s.queue[0]
	s.queue[0] = queuedMessage{}
	s.queue = s.queue[1:]
	return m, true
}

func (t *devtoolsTap) written(s *pageSocket, m queuedMessage) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !s.ended { // else its bytes are given back already
		s.bytes -= len(m.msg)
		t.queued -= len(m.msg)
	}
}

// open gives a new page socket on target its place.
func (t *devtoolsTap) open(target string) (*pageSocket, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	switch {
	case t.over:
		return nil, errTapClosed
	case len(t.sockets) >= maxPageSockets:
		return nil, errSocketLimit
	}
	s := &pageSocket{target: target, wake: make(chan struct{}, 1), done: make(chan struct{})}
	t.sockets[s] = struct{}{}
	t.settleLocked()
	return s, nil
}

// end gives back s's place and its queue, and has its connection closed.
func (t *devtoolsTap) end(s *pageSocket, reason string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.endLocked(s, reason)
	t.settleLocked()
}

func (t *devtoolsTap) endLocked(s *pageSocket, reason string) {
	if s.ended {
		return
	}
	s.ended, s.reason, s.metrics = true, reason, nil
	t.queued -= s.bytes
	s.bytes, s.queue = 0, nil
	delete(t.sockets, s)
	close(s.done)
}

// attach opens s's root session. It is registered as Read meets the answer,
// so no event of it is lost. One that comes after s ended is detached.
func (t *devtoolsTap) attach(ctx context.Context, s *pageSocket) error {
	attached := make(chan error, 1)
	err := t.send(&tapCall{answered: func(msg []byte, failed bool) {
		id := sessionIn(msg)
		if failed || id == "" {
			attached <- answerError(msg)
			return
		}
		root := &tapSession{id: id, socket: s}
		s.root = root
		t.sessions[id] = root
		if s.ended {
			go t.detach(s) // Read sends nothing itself
		}
		attached <- nil
	}}, "", "Target.attachToTarget", map[string]any{"targetId": s.target, "flatten": true})
	if err != nil {
		return err
	}
	select {
	case err = <-attached:
		return err
	case <-t.gone:
		return errTapClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

// detach ends s's root session, unless Chrome has. It waits for the answer,
// up to detachWait.
func (t *devtoolsTap) detach(s *pageSocket) {
	t.mu.Lock()
	root := s.root
	if root == nil || t.sessions[root.id] != root || root.closing {
		t.mu.Unlock()
		return
	}
	root.closing = true
	t.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), detachWait)
	defer cancel()
	_ = t.call(ctx, "", "Target.detachFromTarget", map[string]any{"sessionId": root.id})
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.over {
		return
	}
	t.dropLocked(root)
	t.rootEnded(s.target, s.touched)
	t.settleLocked()
}

// call makes a call of the endpoint's own and waits for its answer.
func (t *devtoolsTap) call(ctx context.Context, session, method string, params any) error {
	done := make(chan error, 1)
	c := &tapCall{answered: func(msg []byte, failed bool) {
		if failed {
			done <- answerError(msg)
			return
		}
		done <- nil
	}}
	if err := t.send(c, session, method, params); err != nil {
		return err
	}
	select {
	case err := <-done:
		return err
	case <-t.gone:
		return errTapClosed
	case <-ctx.Done():
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, waiting := range t.calls {
		if waiting == c {
			delete(t.calls, id)
		}
	}
	t.settleLocked()
	return ctx.Err()
}

// send sends c, which Read hands the answer. A frontend's call goes only to
// a session its socket holds.
func (t *devtoolsTap) send(c *tapCall, session, method string, params any) error {
	c.session = session
	t.mu.Lock()
	if err := t.sendableLocked(c); err != nil {
		t.mu.Unlock()
		return err
	}
	for {
		if t.lastID++; t.lastID > tapLastID {
			t.lastID = tapFirstID
		}
		if t.calls[t.lastID] == nil {
			break
		}
	}
	id := t.lastID
	if c.metrics != nil {
		c.socket.touched = true
	}
	t.calls[id] = c
	t.settleLocked()
	t.mu.Unlock()
	data, err := json.Marshal(rodcdp.Request{ID: id, SessionID: session, Method: method, Params: params})
	if err == nil {
		err = t.Send(data)
	}
	if err != nil {
		t.mu.Lock()
		delete(t.calls, id)
		t.settleLocked()
		t.mu.Unlock()
	}
	return err
}

func (t *devtoolsTap) sendableLocked(c *tapCall) error {
	switch {
	case t.over:
		return errTapClosed
	case c.socket == nil:
		return nil
	case c.socket.ended:
		return errSocketEnded
	}
	if s := t.sessions[c.session]; s == nil || s.socket != c.socket {
		return errNoSession
	}
	return nil
}

// on returns the open page sockets on target that have their session.
func (t *devtoolsTap) on(target string) []*pageSocket {
	t.mu.Lock()
	defer t.mu.Unlock()
	var out []*pageSocket
	for s := range t.sockets {
		if s.target == target && s.root != nil {
			out = append(out, s)
		}
	}
	return out
}

// metrics is the viewport a frontend has in force on target, nil when none.
func (t *devtoolsTap) metrics(target string) json.RawMessage {
	t.mu.Lock()
	defer t.mu.Unlock()
	var last *pageSocket
	for s := range t.sockets {
		if s.target == target && s.metrics != nil && (last == nil || s.metricsAt > last.metricsAt) {
			last = s
		}
	}
	if last == nil {
		return nil
	}
	return last.metrics
}

// metricsChange is the number of the last viewport a frontend set.
func (t *devtoolsTap) metricsChange() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.changes
}

// metricsReplaced notes that Mason has set target's viewport over any that a
// frontend set up to change number upTo.
func (t *devtoolsTap) metricsReplaced(target string, upTo int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for s := range t.sockets {
		if s.target == target && s.metricsAt <= upTo {
			s.metrics = nil
		}
	}
}

// ---- messages ----

// cdpHeader is what decides whose a message is.
type cdpHeader struct {
	id      int
	session string
	method  string
	failed  bool // the answer is an error
}

// readHeader reads msg's header without decoding the rest.
func readHeader(msg []byte) (h cdpHeader, ok bool) {
	valid := true
	ok = eachMember(msg, func(key, value []byte) {
		var err error
		switch string(key) {
		case "id":
			err = json.Unmarshal(value, &h.id)
		case "sessionId":
			err = json.Unmarshal(value, &h.session)
		case "method":
			err = json.Unmarshal(value, &h.method)
		case "error":
			h.failed = true
		}
		valid = valid && err == nil
	})
	return h, ok && valid
}

// sessionIn is the sessionId in an event's params or an answer's result.
func sessionIn(msg []byte) string {
	type body struct {
		SessionID string `json:"sessionId"`
	}
	var m struct{ Params, Result body }
	if json.Unmarshal(msg, &m) != nil {
		return ""
	}
	return m.Params.SessionID + m.Result.SessionID
}

// answerError is the error of an answer.
func answerError(msg []byte) error {
	var res rodcdp.Response
	if err := json.Unmarshal(msg, &res); err != nil {
		return err
	}
	if res.Error == nil {
		return errors.New("the browser gave no session")
	}
	return res.Error
}

// forFrontend is m as the frontend of a socket with this root session reads
// it: without that session's id, and an answer under the frontend's own id.
func (m queuedMessage) forFrontend(root string) []byte {
	out := make([]byte, 1, len(m.msg)+20)
	out[0] = '{'
	eachMember(m.msg, func(key, value []byte) {
		switch string(key) {
		case "id":
			if m.id != nil {
				value, _ = json.Marshal(*m.id)
			}
		case "sessionId":
			if string(value) == `"`+root+`"` {
				return
			}
		}
		if len(out) > 1 {
			out = append(out, ',')
		}
		out = append(append(append(append(out, '"'), key...), '"', ':'), value...)
	})
	return append(out, '}')
}

// eachMember calls member with each key, as written between its quotes, and
// raw value of the JSON object msg, in order. It skips over the values, some
// of them many megabytes, and reports false for what is no object.
func eachMember(msg []byte, member func(key, value []byte)) bool {
	i := skipSpace(msg, 0)
	if i >= len(msg) || msg[i] != '{' {
		return false
	}
	for i++; ; {
		i = skipSpace(msg, i)
		if i >= len(msg) {
			return false
		}
		if msg[i] == '}' {
			return true
		}
		if msg[i] == ',' {
			i++
			continue
		}
		end := skipValue(msg, i)
		if msg[i] != '"' || end < 0 {
			return false
		}
		key := msg[i+1 : end-1]
		i = skipSpace(msg, end)
		if i >= len(msg) || msg[i] != ':' {
			return false
		}
		i = skipSpace(msg, i+1)
		if end = skipValue(msg, i); end <= i {
			return false
		}
		member(key, msg[i:end])
		i = end
	}
}

func skipSpace(msg []byte, i int) int {
	for i < len(msg) && (msg[i] == ' ' || msg[i] == '\n' || msg[i] == '\r' || msg[i] == '\t') {
		i++
	}
	return i
}

// skipValue is the index after the value that starts at i, -1 for one that
// does not end.
func skipValue(msg []byte, i int) int {
	depth := 0
	for i < len(msg) {
		switch msg[i] {
		case '"':
			if i = skipString(msg, i); i < 0 {
				return -1
			}
			if depth == 0 {
				return i
			}
			continue
		case '{', '[':
			depth++
		case '}', ']':
			if depth == 0 {
				return i // after a number, true, false or null
			}
			if depth--; depth == 0 {
				return i + 1
			}
		case ',', ' ', '\n', '\r', '\t':
			if depth == 0 {
				return i
			}
		}
		i++
	}
	return -1
}

// skipString is the index after the string whose opening quote is at i.
func skipString(msg []byte, i int) int {
	start := i + 1
	for i = start; ; i++ {
		n := bytes.IndexByte(msg[i:], '"')
		if n < 0 {
			return -1
		}
		i += n
		slashes := 0
		for i-slashes > start && msg[i-slashes-1] == '\\' {
			slashes++
		}
		if slashes%2 == 0 {
			return i + 1
		}
	}
}
