package cdp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"weak"

	rodcdp "github.com/go-rod/rod/lib/cdp"
)

// sessionChrome is the browser's end of a connection. It does a session's calls
// in the order they come, and keeps and numbers init scripts as Chrome does.
type sessionChrome struct {
	out    chan []byte // to the client
	down   chan struct{}
	hangUp func()
	gate   sync.Mutex // held by a test, it blocks a write

	mu       sync.Mutex
	calls    []fakeCall
	sessions map[string]*fakeSession
	// refuse answers a call with an error when it returns one.
	refuse func(c fakeCall) error
	// silent never announces the tabs Target.createTarget opens.
	silent bool
	tabs   int
}

type fakeCall struct {
	ID        int
	SessionID string
	Method    string
	Params    json.RawMessage
}

type fakeSession struct {
	held    bool
	waiting []fakeCall
	scripts map[int]string
	skip    int // added to the next script's number
}

func newSessionChrome(t *testing.T) *sessionChrome {
	f := &sessionChrome{out: make(chan []byte, 1<<16), down: make(chan struct{}), sessions: map[string]*fakeSession{}}
	f.hangUp = sync.OnceFunc(func() { close(f.down) })
	t.Cleanup(f.hangUp)
	return f
}

func (f *sessionChrome) Send(data []byte) error {
	f.gate.Lock()
	defer f.gate.Unlock()
	select {
	case <-f.down:
		return io.ErrClosedPipe
	default:
	}
	var c fakeCall
	if err := json.Unmarshal(data, &c); err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, c)
	if s := f.session(c.SessionID); s.held {
		s.waiting = append(s.waiting, c)
	} else {
		f.do(s, c)
	}
	return nil
}

func (f *sessionChrome) Read() ([]byte, error) {
	select {
	case data := <-f.out:
		return data, nil
	case <-f.down:
		return nil, io.EOF
	}
}

// session is id's state. mu is held.
func (f *sessionChrome) session(id string) *fakeSession {
	if f.sessions[id] == nil {
		f.sessions[id] = &fakeSession{scripts: map[int]string{}}
	}
	return f.sessions[id]
}

// do does a call and answers it. mu is held.
func (f *sessionChrome) do(s *fakeSession, c fakeCall) {
	if f.refuse != nil {
		if err := f.refuse(c); err != nil {
			code, message := -32000, err.Error()
			var own *rodcdp.Error // as Chrome would send it
			if errors.As(err, &own) {
				code, message = own.Code, own.Message
			}
			text, _ := json.Marshal(message)
			f.out <- fmt.Appendf(nil, `{"id":%d,"error":{"code":%d,"message":%s}}`, c.ID, code, text)
			return
		}
	}
	result := `{}`
	switch c.Method {
	case "Page.addScriptToEvaluateOnNewDocument":
		var p struct{ Source string }
		_ = json.Unmarshal(c.Params, &p)
		n := 1
		for other := range s.scripts {
			n = max(n, other+1)
		}
		n, s.skip = n+s.skip, 0
		s.scripts[n] = p.Source
		result = fmt.Sprintf(`{"identifier":"%d"}`, n)
	case "Page.removeScriptToEvaluateOnNewDocument":
		var p struct{ Identifier string }
		_ = json.Unmarshal(c.Params, &p)
		n, _ := strconv.Atoi(p.Identifier)
		delete(s.scripts, n)
	case "Target.createTarget":
		f.tabs++
		result = fmt.Sprintf(`{"targetId":"new%d"}`, f.tabs)
		if !f.silent {
			f.announce("", fmt.Sprint("rec", f.tabs), fmt.Sprint("new", f.tabs), "page")
		}
	case "Target.attachToTarget":
		result = `{"sessionId":"rod"}`
	case "Runtime.evaluate", "Runtime.callFunctionOn":
		result = `{"result":{"type":"object","objectId":"o","value":true}}`
	}
	f.out <- fmt.Appendf(nil, `{"id":%d,"result":%s}`, c.ID, result)
}

// announce tells the client of a new session, as auto-attach does.
func (f *sessionChrome) announce(parent, session, target, kind string) {
	f.out <- fmt.Appendf(nil, `{"method":"Target.attachedToTarget","sessionId":%q,"params":{"sessionId":%q,"waitingForDebugger":true,"targetInfo":{"targetId":%q,"type":%q}}}`,
		parent, session, target, kind)
}

func (f *sessionChrome) end(parent, session string) {
	f.out <- fmt.Appendf(nil, `{"method":"Target.detachedFromTarget","sessionId":%q,"params":{"sessionId":%q}}`, parent, session)
}

// hold keeps a session's calls until release, as a busy page does.
func (f *sessionChrome) hold(session string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.session(session).held = true
}

func (f *sessionChrome) release(session string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s := f.session(session)
	s.held = false
	for _, c := range s.waiting {
		f.do(s, c)
	}
	s.waiting = nil
}

func (f *sessionChrome) refuses(refuse func(c fakeCall) error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.refuse = refuse
}

// has are a session's scripts, in the order they run.
func (f *sessionChrome) has(session string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	s := f.session(session)
	var numbers []int
	for n := range s.scripts {
		numbers = append(numbers, n)
	}
	slices.Sort(numbers)
	var scripts []string
	for _, n := range numbers {
		scripts = append(scripts, s.scripts[n])
	}
	return scripts
}

// methods are the calls a session got, "*" for all sessions, in order.
func (f *sessionChrome) methods(session string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, c := range f.calls {
		if session == "*" || c.SessionID == session {
			out = append(out, c.Method)
		}
	}
	return out
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for start := time.Now(); !ok(); time.Sleep(time.Millisecond) {
		if time.Since(start) > 10*time.Second {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// held is how many posted calls s keeps, and what they weigh.
func (s *cdpSocket) held() (calls int, bytes int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls.mu.Lock()
	defer s.calls.mu.Unlock()
	return len(s.pending), s.calls.bytes
}

// wantNothingHeld waits for the last answers, and wants nothing kept then.
func wantNothingHeld(t *testing.T, s *cdpSocket) {
	t.Helper()
	eventually(t, "every call to end", func() bool {
		n, bytes := s.held()
		return n == 0 && bytes == 0
	})
}

func text(n int) *newDocumentScript { return &newDocumentScript{Source: strings.Repeat("x", n)} }

// Calls from many goroutines reach the browser in the order each made them,
// and every caller gets its own answer. go-rod reads all but post's.
func TestCDPSocketOrder(t *testing.T) {
	f := newSessionChrome(t)
	c := newSocketClient(f)
	events := make(chan string, 1000)
	go func() {
		for e := range c.Event() {
			events <- e.Method
		}
		close(events)
	}()
	var wg sync.WaitGroup
	const goroutines, each = 20, 50
	for g := range goroutines {
		wg.Add(1)
		go func() {
			defer wg.Done()
			session := fmt.Sprint("s", g)
			var posted []*pendingCall
			for n := range each {
				posted = append(posted, c.post(context.Background(), session, fmt.Sprint("post.", n), nil, nil))
				if n%5 == 0 {
					if _, err := c.Call(context.Background(), session, fmt.Sprint("call.", n), nil); err != nil {
						t.Error(err)
					}
				}
			}
			for _, p := range posted {
				<-p.done
				if string(p.result) != `{}` || p.err != nil {
					t.Errorf("%s: %s, %v", p.method, p.result, p.err)
				}
			}
		}()
		f.out <- []byte(`{"method":"Some.event","params":{}}`)
	}
	wg.Wait()
	for g := range goroutines {
		var want []string
		for n := range each {
			want = append(want, fmt.Sprint("post.", n))
			if n%5 == 0 {
				want = append(want, fmt.Sprint("call.", n))
			}
		}
		if got := f.methods(fmt.Sprint("s", g)); !slices.Equal(got, want) {
			t.Fatalf("session %d got %v", g, got)
		}
	}
	wantNothingHeld(t, c.socket)
	eventually(t, "the events", func() bool { return len(events) == goroutines })
}

// Read passes on what is not an answer to post: go-rod's answers, events, and
// an id below post's.
func TestCDPSocketReadPassesOn(t *testing.T) {
	f := newSessionChrome(t)
	s := newCDPSocket(f)
	for _, m := range []string{`{"id":7,"result":{}}`, fmt.Sprintf(`{"id":%d}`, postedIDs), `{"method":"A.b","params":{"id":2000000000}}`, `{"id":99999999999999999999}`, `{"id":"x"}`} {
		f.out <- fmt.Appendf(nil, `{"id":%d,"result":{}}`, postedIDs+99) // nobody's any more
		f.out <- []byte(m)
		if got, err := s.Read(); err != nil || string(got) != m {
			t.Errorf("read %s, %v; want %s", got, err, m)
		}
	}
}

// The callback has Chrome's answer before whoever waits, and a call that got
// none tells it nothing.
func TestCDPSocketAnswers(t *testing.T) {
	f := newSessionChrome(t)
	c := newSocketClient(f)
	f.refuses(func(c fakeCall) error {
		if c.Method == "bad" {
			return errors.New("refused")
		}
		return nil
	})
	told := false
	p := c.post(context.Background(), "s", "bad", nil, func(_ []byte, err error) { told = err != nil })
	<-p.done
	var refused *rodcdp.Error
	if !told || !errors.As(p.err, &refused) || refused.Message != "refused" || !strings.HasPrefix(p.err.Error(), "bad: ") {
		t.Errorf("a refused call: told %v, %v", told, p.err)
	}
	p = c.post(context.Background(), "s", "unencodable", make(chan int), nil)
	<-p.done
	if p.err == nil {
		t.Error("a call that cannot be encoded was answered")
	}
	// What a script holds is not escaped, and arrives as it was.
	source := "a < b && c > d // \u2028 \U0001F600"
	<-c.post(context.Background(), "s", "Page.addScriptToEvaluateOnNewDocument", &newDocumentScript{Source: source}, nil).done
	if got := f.has("s"); len(got) != 1 || got[0] != source {
		t.Errorf("the script arrived as %q", got)
	}
	if data, _ := encodeCall(&rodcdp.Request{Params: &newDocumentScript{Source: "<&>"}}); !strings.Contains(string(data), `"<&>"`) || data[len(data)-1] != '}' {
		t.Errorf("encoded as %q", data)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	p = c.post(ctx, "s", "late", nil, func([]byte, error) { t.Error("a call never made was answered") })
	if !p.ended() || !errors.Is(p.err, context.Canceled) {
		t.Errorf("a call of a session that ended: %v", p.err)
	}
	wantNothingHeld(t, c.socket)
}

// The DevTools endpoint's calls (devtools_tap.go) and the posted ones share the
// connection, and each caller gets the answers to its own.
func TestCDPSocketBesideTheDevtoolsTap(t *testing.T) {
	f := newSessionChrome(t)
	f.refuses(func(c fakeCall) error {
		if c.SessionID == "frontend" {
			return errors.New("refused")
		}
		return nil
	})
	client := newTappedClient(f)
	const calls = 200
	refused := make(chan error, calls)
	var posted []*pendingCall
	for range calls {
		go func() { refused <- client.tap.call(t.Context(), "frontend", "Page.enable", nil) }()
		posted = append(posted, client.post(t.Context(), "tab", "Page.enable", nil, nil))
	}
	if !client.load().wait(t.Context(), 10*time.Second, posted) {
		t.Fatal("a posted call has no answer")
	}
	for _, c := range posted {
		if c.err != nil {
			t.Fatalf("a posted call got another's answer: %v", c.err)
		}
	}
	for range calls {
		if err := <-refused; err == nil || !strings.Contains(err.Error(), "refused") {
			t.Fatalf("the endpoint's call = %v, want its refusal", err)
		}
	}
}

// The end of a session ends its calls at once, those written and those not,
// and the ones not yet written never are.
func TestCDPSocketSessionEnds(t *testing.T) {
	f := newSessionChrome(t)
	c := newSocketClient(f)
	f.hold("s")
	ctx, cancel := context.WithCancel(context.Background())
	never := func([]byte, error) { t.Error("told of an answer") }
	written := c.post(ctx, "s", "written", text(1000), never)
	eventually(t, "the first call", func() bool { return len(f.methods("s")) == 1 })
	f.gate.Lock()
	blocked := c.post(context.Background(), "t", "blocked", nil, nil)
	eventually(t, "the blocked write", func() bool { c.socket.mu.Lock(); defer c.socket.mu.Unlock(); return len(c.socket.queue) == 0 })
	queued := c.post(ctx, "s", "queued", text(1000), never)
	after := c.post(context.Background(), "t", "after", nil, nil)
	if n, bytes := c.socket.held(); n != 4 || bytes != 2000 {
		t.Errorf("%d calls of %d bytes", n, bytes)
	}
	cancel()
	for _, p := range []*pendingCall{written, queued} {
		select {
		case <-p.done:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s goes on after its session", p.method)
		}
		if !errors.Is(p.err, context.Canceled) {
			t.Errorf("%s: %v", p.method, p.err)
		}
	}
	f.gate.Unlock()
	<-blocked.done
	<-after.done
	if got := f.methods("*"); !slices.Equal(got, []string{"written", "blocked", "after"}) {
		t.Errorf("written: %v", got)
	}
	wantNothingHeld(t, c.socket)
}

// 3.review-perf.1: a call that has ended, however it did, holds nothing its
// then holds. A session keeps the calls it opened with.
func TestCDPSocketEndedCallLetsGo(t *testing.T) {
	f := newSessionChrome(t)
	c := newSocketClient(f)
	f.hold("s")
	ctx, cancel := context.WithCancel(context.Background())
	post := func(ctx context.Context, session string) (*pendingCall, weak.Pointer[newDocumentScript]) {
		script := text(1000)
		return c.post(ctx, session, "post", script, func([]byte, error) { _ = script.size() }), weak.Make(script)
	}
	answered, first := post(context.Background(), "t")
	given, second := post(ctx, "s")
	cut, third := post(context.Background(), "s")
	<-answered.done
	cancel()
	<-given.done
	f.hangUp()
	<-cut.done
	for what, held := range map[string]weak.Pointer[newDocumentScript]{"answered": first, "given up": second, "cut off": third} {
		eventually(t, what+": the script to go", func() bool { runtime.GC(); return held.Value() == nil })
	}
	runtime.KeepAlive([]*pendingCall{answered, given, cut})
}

// While a write blocks, post returns and events are read.
func TestCDPSocketBlockedWrite(t *testing.T) {
	f := newSessionChrome(t)
	c := newSocketClient(f)
	f.gate.Lock()
	sent := make(chan error, 1)
	go func() { _, err := c.Call(context.Background(), "", "rod", nil); sent <- err }()
	var posted []*pendingCall
	for range 100 {
		posted = append(posted, c.post(context.Background(), "s", "post", text(10), nil))
	}
	for n := range 10 {
		f.out <- fmt.Appendf(nil, `{"method":"Event.%d","params":{}}`, n)
		if e := <-c.Event(); e.Method != fmt.Sprint("Event.", n) {
			t.Fatalf("event %d is %s", n, e.Method)
		}
	}
	select {
	case err := <-sent:
		t.Errorf("go-rod's call returned before it was written: %v", err)
	default:
	}
	f.gate.Unlock()
	if err := <-sent; err != nil {
		t.Error(err)
	}
	if !c.load().wait(context.Background(), 5*time.Second, posted) {
		t.Error("the posted calls were not answered")
	}
}

// The end of the connection ends every call, and no later one waits.
func TestCDPSocketConnectionEnds(t *testing.T) {
	for how, blocked := range map[string]bool{"read": false, "write": true} {
		f := newSessionChrome(t)
		s := newCDPSocket(f)
		f.hold("s")
		if blocked {
			f.gate.Lock()
		}
		var posted []*pendingCall
		for range 10 {
			posted = append(posted, s.post(context.Background(), "s", "post", text(10), func([]byte, error) { t.Error("told of an answer") }))
		}
		sent := make(chan error, 1)
		if blocked {
			go func() { sent <- s.Send([]byte(`{"id":1}`)) }()
			eventually(t, "go-rod's message", func() bool { s.mu.Lock(); defer s.mu.Unlock(); return len(s.queue) >= 10 })
			f.hangUp()
			f.gate.Unlock() // the write fails
			if err := <-sent; !errors.Is(err, io.ErrClosedPipe) {
				t.Errorf("%s: go-rod's message: %v", how, err)
			}
		} else {
			f.hangUp()
			if _, err := s.Read(); !errors.Is(err, io.EOF) {
				t.Errorf("%s: read: %v", how, err)
			}
		}
		for _, p := range posted {
			<-p.done
			if p.err == nil {
				t.Errorf("%s: a call was answered", how)
			}
		}
		if err := s.Send([]byte(`{"id":2}`)); err == nil {
			t.Errorf("%s: a message was sent after the end", how)
		}
		if p := s.post(context.Background(), "s", "late", nil, nil); !p.ended() || p.err == nil {
			t.Errorf("%s: a call after the end: %v", how, p.err)
		}
		wantNothingHeld(t, s)
	}
}

func TestLoadAllowance(t *testing.T) {
	for bytes, want := range map[int64]time.Duration{
		0: 0, 4 << 20: 250 * time.Millisecond, 16 << 20: time.Second, 320 << 20: 20 * time.Second,
		480 << 20: maxLoadWait, 10 << 30: maxLoadWait,
	} {
		if got := loadAllowance(bytes); got != want {
			t.Errorf("%d bytes: %s, want %s", bytes, got, want)
		}
	}
}

// A wait grows with the highest load it sees, one that comes later included.
func TestCallLoadWait(t *testing.T) {
	open := []*pendingCall{newPendingCall("never", nil, nil)}
	took := func(l *callLoad, ctx context.Context, during func()) time.Duration {
		t.Helper()
		start := time.Now()
		go during()
		if l.wait(ctx, 100*time.Millisecond, open) {
			t.Error("the wait says the call has ended")
		}
		return time.Since(start)
	}
	within := func(what string, got, least, most time.Duration) {
		t.Helper()
		if got < least || got > most {
			t.Errorf("%s: waited %s, want %s to %s", what, got, least, most)
		}
	}
	var l callLoad
	within("no load", took(&l, context.Background(), func() {}), 100*time.Millisecond, 400*time.Millisecond)
	within("a load that comes and goes", took(&l, context.Background(), func() {
		time.Sleep(20 * time.Millisecond)
		l.add(8 << 20)
		l.add(-8 << 20)
	}), 600*time.Millisecond, 1100*time.Millisecond)
	l.add(1 << 30)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	within("a wait that is ended", took(&l, ctx, func() {}), 200*time.Millisecond, time.Second)
	if len(l.waits) != 0 {
		t.Errorf("%d waits are kept", len(l.waits))
	}
}
