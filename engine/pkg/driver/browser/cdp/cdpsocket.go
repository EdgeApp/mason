package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The browser's CDP connection. go-rod's client makes one call at a time and
// waits for its answer. cdpSocket lies under that client and adds post, which
// queues a call and returns: a tab that answers nothing until it is let run
// gets all its set-up at once, in order (netlog_record.go), and an init script
// reaches every tab without waiting for each (initscript.go).
//
// One goroutine writes the queue, go-rod's messages included, so calls reach
// Chrome in the order they were made. A call is encoded only as it is
// written: the ones that wait share one copy of a script's text.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
)

// postedIDs is below every id post gives a call. They are far above go-rod's,
// which count up from 1, and below those of the DevTools endpoint's calls
// (devtools_tap.go), which pass the same connection.
const postedIDs = 1 << 29

// postingClient is go-rod's CDP client with post beside its Call.
type postingClient interface {
	rod.CDPClient
	// post queues a call and never waits. The answer ends with Chrome's
	// answer, with ctx or with the connection. then, when not nil, is told
	// Chrome's answer before anyone who waits for it, on the goroutine that
	// reads from the browser: it must not wait for the browser.
	post(ctx context.Context, session, method string, params any, then func([]byte, error)) *pendingCall
	// load is what the posted calls weigh.
	load() *callLoad
	// eventsRead is how many events the browser has sent. Every answer before
	// this one has ended its call, but the last event may still be on its way to
	// who reads Event.
	eventsRead() int64
}

// socketClient is the postingClient of a connection.
type socketClient struct {
	*rodcdp.Client
	socket *cdpSocket
}

func newSocketClient(conn rodcdp.WebSocketable) *socketClient {
	s := newCDPSocket(conn)
	return &socketClient{Client: rodcdp.New().Start(s), socket: s}
}

func (c *socketClient) post(ctx context.Context, session, method string, params any, then func([]byte, error)) *pendingCall {
	return c.socket.post(ctx, session, method, params, then)
}

func (c *socketClient) load() *callLoad { return &c.socket.calls }

func (c *socketClient) eventsRead() int64 { return c.socket.events.Load() }

// pendingCall is a posted call. result and err are read once done is closed.
type pendingCall struct {
	method string
	size   int64
	then   func([]byte, error)
	done   chan struct{}
	result []byte
	err    error
}

func newPendingCall(method string, params any, then func([]byte, error)) *pendingCall {
	c := &pendingCall{method: method, then: then, done: make(chan struct{})}
	if p, ok := params.(interface{ size() int }); ok {
		c.size = int64(p.size())
	}
	return c
}

// ended reports whether the call has its answer, or will get none.
func (c *pendingCall) ended() bool {
	select {
	case <-c.done:
		return true
	default:
		return false
	}
}

// failure is why the call failed, or that it has no answer yet.
func (c *pendingCall) failure() error {
	if !c.ended() {
		return fmt.Errorf("%s: %w", c.method, context.DeadlineExceeded)
	}
	return c.err
}

// end is called once. answered says that Chrome's answer ends it.
func (c *pendingCall) end(result []byte, err error, answered bool) {
	if err != nil {
		err = fmt.Errorf("%s: %w", c.method, err)
	}
	c.result, c.err = result, err
	if answered && c.then != nil {
		c.then(result, err)
	}
	c.then = nil // it holds the script, and the call may be kept
	close(c.done)
}

// cdpSocket is the connection go-rod's client uses.
type cdpSocket struct {
	conn  rodcdp.WebSocketable
	calls callLoad
	// events counts those Read returned.
	events atomic.Int64
	gone   chan struct{} // closed when the connection ended; err says why

	mu      sync.Mutex
	more    *sync.Cond // the queue grew, or the connection ended
	queue   []*outgoing
	pending map[int]*postedCall
	lastID  int
	err     error
}

// outgoing is a message to write: go-rod's, or a posted call.
type outgoing struct {
	data    []byte
	written chan error // go-rod's: told once it is written
	posted  *rodcdp.Request
}

type postedCall struct {
	*pendingCall
	forget func() bool // stops watching the call's context
}

func newCDPSocket(conn rodcdp.WebSocketable) *cdpSocket {
	s := &cdpSocket{conn: conn, gone: make(chan struct{}), pending: map[int]*postedCall{}, lastID: postedIDs}
	s.more = sync.NewCond(&s.mu)
	go s.write()
	return s
}

// Send writes one of go-rod's messages, in its turn.
func (s *cdpSocket) Send(data []byte) error {
	m := &outgoing{data: data, written: make(chan error, 1)}
	s.mu.Lock()
	if s.err != nil {
		s.mu.Unlock()
		return s.err
	}
	s.push(m)
	s.mu.Unlock()
	select {
	case err := <-m.written:
		return err
	case <-s.gone:
	}
	select {
	case err := <-m.written:
		return err
	default:
		return s.err
	}
}

// push queues m. mu is held.
func (s *cdpSocket) push(m *outgoing) {
	s.queue = append(s.queue, m)
	s.more.Signal()
}

// post is postingClient's.
func (s *cdpSocket) post(ctx context.Context, session, method string, params any, then func([]byte, error)) *pendingCall {
	c := newPendingCall(method, params, then)
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := errors.Join(s.err, ctx.Err()); err != nil {
		c.end(nil, err, false)
		return c
	}
	s.lastID++
	id := s.lastID
	s.calls.add(c.size)
	s.pending[id] = &postedCall{pendingCall: c, forget: context.AfterFunc(ctx, func() { s.answer(id, nil, ctx.Err(), false) })}
	s.push(&outgoing{posted: &rodcdp.Request{ID: id, SessionID: session, Method: method, Params: params}})
	return c
}

// write writes the queue until the connection ends.
func (s *cdpSocket) write() {
	for {
		m, ok := s.next()
		if !ok {
			return
		}
		data := m.data
		if m.posted != nil {
			var err error
			if data, err = encodeCall(m.posted); err != nil {
				s.answer(m.posted.ID, nil, err, false)
				continue
			}
		}
		err := s.conn.Send(data)
		if m.written != nil {
			m.written <- err
		}
		if err != nil {
			s.end(err)
			return
		}
	}
}

// next waits for the message to write now. A posted call that has ended, as
// its session's do with the session, is passed over.
func (s *cdpSocket) next() (*outgoing, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for {
		for len(s.queue) == 0 && s.err == nil {
			s.more.Wait()
		}
		if s.err != nil {
			return nil, false
		}
		m := s.queue[0]
		s.queue[0] = nil
		s.queue = s.queue[1:]
		if m.posted == nil || s.pending[m.posted.ID] != nil {
			return m, true
		}
	}
}

// encodeCall is the call's JSON, with <, > and & as they are: a script is
// full of them.
func encodeCall(req *rodcdp.Request) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(req); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// Read returns the next message for go-rod: all but the answers to post.
func (s *cdpSocket) Read() ([]byte, error) {
	for {
		msg, err := s.conn.Read()
		if err != nil {
			s.end(err)
			return nil, err
		}
		id := answerID(msg)
		if id <= postedIDs {
			if id == 0 {
				s.events.Add(1)
			}
			return msg, nil
		}
		var res rodcdp.Response
		switch err := json.Unmarshal(msg, &res); {
		case err != nil:
			s.answer(id, nil, err, true)
		case res.Error != nil:
			s.answer(id, nil, res.Error, true)
		default:
			s.answer(id, res.Result, nil, true)
		}
	}
}

// answerID is the id a message starts with, 0 for an event: Chrome writes an
// answer's id first. The rest of the message is not looked at.
func answerID(msg []byte) int {
	rest, ok := bytes.CutPrefix(msg, []byte(`{"id":`))
	if !ok {
		return 0
	}
	n := 0
	for n < len(rest) && rest[n] >= '0' && rest[n] <= '9' {
		n++
	}
	id, err := strconv.Atoi(string(rest[:n]))
	if err != nil {
		return 0
	}
	return id
}

// answer ends a posted call, unless it has ended.
func (s *cdpSocket) answer(id int, result []byte, err error, answered bool) {
	s.mu.Lock()
	c := s.pending[id]
	delete(s.pending, id)
	s.mu.Unlock()
	if c != nil {
		s.finish(c, result, err, answered)
	}
}

func (s *cdpSocket) finish(c *postedCall, result []byte, err error, answered bool) {
	c.forget()
	s.calls.add(-c.size)
	c.end(result, err, answered)
}

// end ends every call with the connection.
func (s *cdpSocket) end(err error) {
	s.mu.Lock()
	if s.err != nil {
		s.mu.Unlock()
		return
	}
	s.err = err
	left := s.pending
	s.pending, s.queue = map[int]*postedCall{}, nil
	s.more.Broadcast()
	close(s.gone)
	s.mu.Unlock()
	for _, c := range left {
		s.finish(c, nil, err, false)
	}
}

// ---- waiting for the answers ----

const (
	// loadPerSecond is what a wait counts on the connection to carry in a
	// second, Chrome's own work on it included.
	loadPerSecond = 16 << 20
	// maxLoadWait is the most a wait grows by.
	maxLoadWait = 30 * time.Second
)

// callLoad is the size of the scripts and bodies in the calls that wait to be
// written or answered, and of the bodies that wait to be posted (fetch.go). They all pass the one connection, so a wait for any call grows
// with the load.
type callLoad struct {
	mu    sync.Mutex
	bytes int64
	waits map[*loadWait]struct{}
}

// loadWait is a wait under way, with the highest load it has seen.
type loadWait struct{ peak int64 }

func (l *callLoad) add(n int64) {
	if n == 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.bytes += n
	for w := range l.waits {
		w.peak = max(w.peak, l.bytes)
	}
}

func (l *callLoad) begin() *loadWait {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.waits == nil {
		l.waits = map[*loadWait]struct{}{}
	}
	w := &loadWait{peak: l.bytes}
	l.waits[w] = struct{}{}
	return w
}

func (l *callLoad) finish(w *loadWait) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.waits, w)
}

// allowance is what w may take beyond its own time.
func (l *callLoad) allowance(w *loadWait) time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	return loadAllowance(w.peak)
}

// now is the allowance of the load there is at this moment.
func (l *callLoad) now() time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	return loadAllowance(l.bytes)
}

func loadAllowance(bytes int64) time.Duration {
	return min(time.Duration(float64(bytes)/loadPerSecond*float64(time.Second)), maxLoadWait)
}

// wait waits until every call has ended, for up to limit and the load's
// allowance, or until ctx ends. It reports whether they all have.
func (l *callLoad) wait(ctx context.Context, limit time.Duration, calls []*pendingCall) bool {
	start := time.Now()
	w := l.begin()
	defer l.finish(w)
	timer := time.NewTimer(limit)
	defer timer.Stop()
	for _, c := range calls {
		for !c.ended() {
			select {
			case <-c.done:
			case <-ctx.Done():
				return false
			case <-timer.C:
				left := limit + l.allowance(w) - time.Since(start)
				if left <= 0 {
					return false
				}
				timer.Reset(left)
			}
		}
	}
	return true
}
