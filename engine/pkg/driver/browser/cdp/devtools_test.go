package cdp

// maestro-d: the DevTools endpoint (devtools.go) and its tap
// (devtools_tap.go) over a fake CDP connection.

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// sentCall is a call that reached the fake browser.
type sentCall struct {
	ID        int             `json:"id"`
	SessionID string          `json:"sessionId"`
	Method    string          `json:"method"`
	Params    json.RawMessage `json:"params"`
}

func (c sentCall) String() string { return c.SessionID + " " + c.Method + " " + string(c.Params) }

// fakeChrome is the browser's end of a CDP connection: the transport under
// the tap. It answers each call as it arrives, unless told to hold it.
type fakeChrome struct {
	mu       sync.Mutex
	more     *sync.Cond
	out      [][]byte
	closed   bool
	calls    []sentCall
	attached int
	pages    []string
	answer   map[string]string // results, by method
	refuse   map[string]string // error messages, by method
	hold     map[string]bool   // by method, or session and method
	held     []sentCall
	inSend   int
	mixed    bool // two Sends at once
	// The pages' viewports (viewport_test.go), the page of each session, and
	// the sessions, not the driver's, with metrics of their own.
	views  map[string]*fakeView
	target map[string]string
	sized  map[string]bool
	// refuseOnce is why a page's viewport refused the call being answered.
	refuseOnce string
}

func newFakeChrome(pages ...string) *fakeChrome {
	c := &fakeChrome{pages: pages, answer: map[string]string{}, refuse: map[string]string{}, hold: map[string]bool{},
		views: map[string]*fakeView{}, target: map[string]string{}, sized: map[string]bool{}}
	for _, p := range pages {
		c.views[p] = &fakeView{win: windowOf}
	}
	c.more = sync.NewCond(&c.mu)
	return c
}

func (c *fakeChrome) Read() ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for len(c.out) == 0 && !c.closed {
		c.more.Wait()
	}
	if len(c.out) == 0 {
		return nil, io.EOF
	}
	msg := c.out[0]
	c.out = c.out[1:]
	return msg, nil
}

func (c *fakeChrome) Send(data []byte) error {
	c.mu.Lock()
	c.inSend++
	c.mixed = c.mixed || c.inSend > 1
	closed := c.closed
	c.mu.Unlock()
	defer c.set(func() { c.inSend-- })
	if closed {
		return io.ErrClosedPipe
	}
	var call sentCall
	if err := json.Unmarshal(data, &call); err != nil {
		panic(err)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls = append(c.calls, call)
	if c.hold[call.Method] || c.hold[call.SessionID+" "+call.Method] {
		c.held = append(c.held, call)
		return nil
	}
	c.reply(call)
	return nil
}

// windowOf is the size of the pages' window, which has no frame.
var windowOf = pageSize{1200, 900}

// view answers a call about a page's size, with ok false for any other. The
// first session on a page is the driver's. mu is held.
func (c *fakeChrome) view(call sentCall) (result string, ok bool) {
	session := call.SessionID
	if call.Method == "Target.detachFromTarget" || call.Method == "Browser.getWindowForTarget" {
		var p struct{ SessionID, TargetID string }
		_ = json.Unmarshal(call.Params, &p)
		if session = p.SessionID; p.TargetID != "" {
			return c.ask(c.views[p.TargetID], call)
		}
	}
	page := c.target[session]
	v := c.views[page]
	if v == nil {
		return "", false
	}
	driver := true
	for other, on := range c.target {
		driver = driver && (on != page || len(other) > len(session) || len(other) == len(session) && other >= session)
	}
	if driver {
		if call.Method == "Runtime.evaluate" && !strings.Contains(string(call.Params), `"contextId":7`) {
			return "", false // not a read of its size
		}
		switch call.Method {
		case "Runtime.evaluate", "Page.createIsolatedWorld", "Page.getLayoutMetrics", "Input.synthesizeTapGesture",
			"Emulation.setVisibleSize", methodMetrics, methodClearMetrics:
			return c.ask(v, call)
		}
		return "", false
	}
	switch call.Method {
	case methodMetrics:
		var m fakeMetrics
		_ = json.Unmarshal(call.Params, &m)
		v.other(&m)
		c.sized[session] = true
	case methodClearMetrics, "Target.detachFromTarget":
		if c.sized[session] {
			v.other(nil)
		}
		delete(c.sized, session)
	}
	return "", false
}

// ask gives the driver's call to v. mu is held.
func (c *fakeChrome) ask(v *fakeView, call sentCall) (string, bool) {
	var params any = call.Params
	if len(call.Params) == 0 {
		params = map[string]any{}
	}
	data, err := v.Call(context.Background(), "", call.Method, params)
	if err != nil {
		c.refuseOnce = err.Error()
	}
	return string(data), true
}

// reply answers call. mu is held.
func (c *fakeChrome) reply(call sentCall) {
	result := `{}`
	c.refuseOnce = ""
	session := ""
	switch call.Method {
	case "Target.attachToTarget":
		c.attached++
		result = fmt.Sprintf(`{"sessionId":"S%d"}`, c.attached)
		var p struct{ TargetID string }
		_ = json.Unmarshal(call.Params, &p)
		c.target[fmt.Sprintf("S%d", c.attached)] = p.TargetID
	case "Target.getTargets":
		infos := []string{`{"targetId":"W","type":"service_worker","title":"","url":""}`}
		for _, p := range c.pages {
			infos = append(infos, fmt.Sprintf(`{"targetId":%q,"type":"page","title":"Page <%s>","url":"https://example.com/?a=1&b=%s"}`, p, p, p))
		}
		result = `{"targetInfos":[` + strings.Join(infos, ",") + `]}`
	case "Browser.getVersion":
		result = `{"protocolVersion":"1.3","product":"HeadlessChrome/158.0.0.0","revision":"r","userAgent":"u","jsVersion":"j"}`
	case "Runtime.evaluate", "Runtime.callFunctionOn":
		result = `{"result":{"type":"object","objectId":"o","value":[390,844,3]}}`
	}
	if r, ok := c.view(call); ok {
		result = r
	}
	if r := c.answer[call.Method]; r != "" {
		result = r
	}
	if call.SessionID != "" {
		session = fmt.Sprintf(`,"sessionId":%q`, call.SessionID)
	}
	body := `"result":` + result
	if why := cmp.Or(c.refuse[call.Method], c.refuseOnce); why != "" {
		body = fmt.Sprintf(`"error":{"code":-32000,"message":%q}`, why)
	}
	c.out = append(c.out, fmt.Appendf(nil, `{"id":%d,%s%s}`, call.ID, body, session))
	c.more.Signal()
}

func (c *fakeChrome) set(f func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	f()
}

// release answers the held calls, and holds no more.
func (c *fakeChrome) release() {
	c.set(func() {
		clear(c.hold)
		for _, call := range c.held {
			c.reply(call)
		}
		c.held = nil
	})
}

func (c *fakeChrome) emit(session, method, params string) {
	if session != "" {
		session = fmt.Sprintf(`,"sessionId":%q`, session)
	}
	msg := fmt.Appendf(nil, `{"method":%q,"params":%s%s}`, method, params, session)
	c.set(func() { c.out = append(c.out, msg); c.more.Signal() })
}

func (c *fakeChrome) hangUp() { c.set(func() { c.closed = true; c.more.Broadcast() }) }

// sent are the calls of these methods, or all, as strings.
func (c *fakeChrome) sent(methods ...string) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []string
	for _, call := range c.calls {
		if len(methods) == 0 || slices.Contains(methods, call.Method) {
			out = append(out, call.String())
		}
	}
	return out
}

func (c *fakeChrome) forget() { c.set(func() { c.calls = nil }) }

// devtoolsRig is a driver on a fake browser with its endpoint served.
type devtoolsRig struct {
	t      *testing.T
	chrome *fakeChrome
	d      *Driver
	srv    *httptest.Server
}

func newDevtoolsRig(t *testing.T, pages ...string) *devtoolsRig {
	t.Helper()
	chrome := newFakeChrome(pages...)
	client := newTappedClient(chrome)
	ctx, cancel := context.WithCancel(context.Background())
	d := &Driver{netlog: newNetworkLog(NetworkLogConfig{}), stopCh: make(chan struct{}), tabLabels: map[string]*rod.Page{},
		viewportW: 1024, viewportH: 768, own: viewport{W: 1024, H: 768}}
	d.devtools = newDevtoolsEndpoint(d, client.tap)
	d.recorder = startRecorder(client, d.netlog, nil, d.reapplyNetworkConditions)
	d.browser = rod.New().Context(ctx).NoDefaultDevice().Client(client)
	if err := d.browser.Connect(); err != nil {
		t.Fatal(err)
	}
	var serving sync.WaitGroup
	g := &devtoolsRig{t: t, chrome: chrome, d: d, srv: httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serving.Add(1)
		defer serving.Done()
		d.DevToolsHandler().ServeHTTP(w, r)
	}))}
	t.Cleanup(func() {
		chrome.hangUp()
		d.recorder.stop()
		g.srv.Close()
		serving.Wait() // Close leaves the WebSockets, which read limits that tests shorten
		cancel()
	})
	d.page = g.tab(pages[0])
	return g
}

// serve has h answer the rig's frontends from now on, over connections that
// tests can hold.
func (g *devtoolsRig) serve(h http.Handler, conns *heldConns) {
	srv := httptest.NewUnstartedServer(h)
	conns.Listener = srv.Listener
	srv.Listener = conns
	srv.Start()
	g.srv.Close()
	g.srv = srv
}

// heldConns accepts connections whose writes, from when hold is set on, reach
// the frontend and return only when it is closed. closing is called before one
// is closed.
type heldConns struct {
	net.Listener
	hold    atomic.Pointer[chan struct{}]
	closing func()
}

func (l *heldConns) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	return heldConn{c, l}, err
}

type heldConn struct {
	net.Conn
	l *heldConns
}

func (c heldConn) Write(b []byte) (int, error) {
	hold := c.l.hold.Load() // before the frontend has b and goes on
	n, err := c.Conn.Write(b)
	if hold != nil {
		<-*hold
	}
	return n, err
}

func (c heldConn) Close() error {
	if c.l.closing != nil {
		c.l.closing()
	}
	return c.Conn.Close()
}

// onlySocket is the one page socket there is.
func (g *devtoolsRig) onlySocket() *pageSocket {
	g.t.Helper()
	tap := g.d.devtools.tap
	tap.mu.Lock()
	defer tap.mu.Unlock()
	if len(tap.sockets) != 1 {
		g.t.Fatalf("%d page sockets", len(tap.sockets))
	}
	var s *pageSocket
	for s = range tap.sockets {
	}
	return s
}

// shorten sets a limit for one test. For one that the rig's own goroutines read
// it comes before the rig, so that they have ended when the limit is put back.
func shorten(t *testing.T, limit *time.Duration, to time.Duration) {
	t.Helper()
	was := *limit
	*limit = to
	t.Cleanup(func() { *limit = was })
}

// tab is the driver's page on target.
func (g *devtoolsRig) tab(target string) *rod.Page {
	g.t.Helper()
	p, err := g.d.browser.PageFromTarget(proto.TargetTargetID(target))
	if err != nil {
		g.t.Fatal(err)
	}
	return p
}

// frontend is a DevTools client on a page.
type frontend struct {
	t    *testing.T
	conn *websocket.Conn
	id   string // the session Chrome gave it
}

func (g *devtoolsRig) dial(target string, header http.Header) (*websocket.Conn, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, res, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(g.srv.URL, "http")+pagePath+target, &websocket.DialOptions{HTTPHeader: header})
	status := 0
	if res != nil {
		status = res.StatusCode
	}
	return conn, status, err
}

func (g *devtoolsRig) open(target string) *frontend {
	g.t.Helper()
	conn, _, err := g.dial(target, nil)
	if err != nil {
		g.t.Fatal(err)
	}
	conn.SetReadLimit(-1)
	g.t.Cleanup(func() { _ = conn.CloseNow() })
	g.chrome.mu.Lock()
	defer g.chrome.mu.Unlock()
	return &frontend{t: g.t, conn: conn, id: fmt.Sprintf("S%d", g.chrome.attached)}
}

func (f *frontend) send(msg string) {
	f.t.Helper()
	if err := f.conn.Write(context.Background(), websocket.MessageText, []byte(msg)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *frontend) read() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, data, err := f.conn.Read(ctx)
	return string(data), err
}

func (f *frontend) want(want string) {
	f.t.Helper()
	got, err := f.read()
	if err != nil || got != want {
		f.t.Fatalf("the frontend read %.300s (%v), want %.300s", got, err, want)
	}
}

// ended waits for the socket's end and returns the reason.
func (f *frontend) ended() string {
	f.t.Helper()
	for {
		if _, err := f.read(); err != nil {
			var closed websocket.CloseError
			if errors.As(err, &closed) {
				return closed.Reason
			}
			if errors.Is(err, context.DeadlineExceeded) {
				f.t.Fatal("the socket did not end")
			}
			return err.Error()
		}
	}
}

func (g *devtoolsRig) awaitSent(want int, methods ...string) []string {
	g.t.Helper()
	waitFor(g.t, func() bool { return len(g.chrome.sent(methods...)) >= want })
	return g.chrome.sent(methods...)
}

func (g *devtoolsRig) idle() {
	g.t.Helper()
	waitFor(g.t, func() bool { return !g.d.devtools.tap.active.Load() })
}

func equal(t *testing.T, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("got\n  %s\nwant\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

// ---- the tap (U11) ----

func TestDevtoolsReadHeader(t *testing.T) {
	for msg, want := range map[string]cdpHeader{
		`{"id":7,"result":{"sessionId":"no","id":9},"sessionId":"A"}`:                          {id: 7, session: "A"},
		`{"method":"X.y","params":{"a":[1,{"b":"}\"]\\"}],"c":"\\\\"},"sessionId":"B"}`:        {session: "B", method: "X.y"},
		` { "id" : 1 , "error" : { "code" : -1 } } `:                                           {id: 1, failed: true},
		`{"a":true,"b":null,"c":-1.5e3,"d":[],"e":{},"method":"m"}`:                            {method: "m"},
		`{"params":{"sessionId":"inner","method":"inner"},"method":"Target.attachedToTarget"}`: {method: "Target.attachedToTarget"},
		"{\n\t\"id\":3,\r\n \"sessionId\":\"\\u0041\"}":                                        {id: 3, session: "A"},
		`{}`: {},
	} {
		if got, ok := readHeader([]byte(msg)); !ok || got != want {
			t.Errorf("%s: %+v %v, want %+v", msg, got, ok, want)
		}
	}
	for _, msg := range []string{``, `[]`, `{`, `{"id"`, `{"id":`, `{"id":1`, `{"id" 1}`, `{1:2}`, `{"a":"x`, `{"a":"x\"}`, `{"a":[1}`, `{"id":"x"}`, `{"a":}`, `{"a":[`} {
		if h, ok := readHeader([]byte(msg)); ok {
			t.Errorf("%q was read as %+v", msg, h)
		}
	}
}

// With no page socket every message reaches go-rod as it came, in order;
// with one, only the endpoint's are taken out.
func TestDevtoolsTapTakesOnlyItsOwn(t *testing.T) {
	c := newFakeChrome("T1")
	tap := newDevtoolsTap(c)
	push := func(msgs ...string) {
		c.set(func() {
			for _, m := range msgs {
				c.out = append(c.out, []byte(m))
			}
		})
	}
	expect := func(msgs ...string) {
		t.Helper()
		for _, want := range msgs {
			if got, err := tap.Read(); err != nil || string(got) != want {
				t.Fatalf("read %s (%v), want %s", got, err, want)
			}
		}
	}
	plain := []string{`{"id":1,"result":{}}`, `not json`, `{"method":"A.b","params":{},"sessionId":"S1"}`, `{"id":1073741825,"result":{}}`}
	push(plain...)
	expect(plain...)

	s, err := tap.open("T1")
	if err != nil {
		t.Fatal(err)
	}
	attached := make(chan error, 1)
	c.set(func() { c.hold["Target.attachToTarget"] = true })
	go func() { attached <- tap.attach(context.Background(), s) }()
	waitFor(t, func() bool { return len(c.sent()) == 1 })
	id := c.calls[0].ID
	if id <= pipeReadyID || id > tapLastID {
		t.Errorf("the endpoint's id is %d", id)
	}
	push(`{"method":"Target.attachedToTarget","params":{"sessionId":"S1"}}`,
		fmt.Sprintf(`{"id":%d,"result":{"sessionId":"S1"}}`, id),
		`{"method":"Page.first","params":{},"sessionId":"S1"}`, // right behind the answer
		`{"method":"Page.other","params":{},"sessionId":"S2"}`,
		fmt.Sprintf(`{"id":%d,"result":{}}`, id+1), // nobody's
		`junk`, `{"id":2,"result":{},"sessionId":"S1"}`)
	expect(`{"method":"Target.attachedToTarget","params":{"sessionId":"S1"}}`,
		`{"method":"Page.other","params":{},"sessionId":"S2"}`, `junk`, `{"id":2,"result":{},"sessionId":"S1"}`)
	if err := <-attached; err != nil {
		t.Fatal(err)
	}
	m, ok := tap.next(s)
	if !ok || string(m.forFrontend("S1")) != `{"method":"Page.first","params":{}}` {
		t.Errorf("the socket got %s", m.msg)
	}
	if _, ok := tap.next(s); ok {
		t.Error("the socket got more than its own")
	}
	c.hangUp()
	if _, err := tap.Read(); !errors.Is(err, io.EOF) {
		t.Errorf("the end: %v", err)
	}
	tap.close() // twice is once
	if _, err := tap.open("T1"); !errors.Is(err, errTapClosed) {
		t.Errorf("open after the end: %v", err)
	}
	if err := tap.call(context.Background(), "", "x", nil); !errors.Is(err, errTapClosed) {
		t.Errorf("a call after the end: %v", err)
	}
}

// The endpoint's ids stay in their range and pass over one still in use.
func TestDevtoolsTapIDsWrap(t *testing.T) {
	c := newFakeChrome("T1")
	tap := newDevtoolsTap(c)
	tap.calls[tapFirstID] = &tapCall{}
	tap.lastID = tapLastID - 1
	for range 2 {
		if err := tap.send(&tapCall{}, "", "x", nil); err != nil {
			t.Fatal(err)
		}
	}
	if a, b := c.calls[0].ID, c.calls[1].ID; a != tapLastID || b != tapFirstID+1 {
		t.Errorf("ids %d, %d", a, b)
	}
	if err := tap.send(&tapCall{}, "", "x", func() {}); err == nil {
		t.Error("params that are no JSON were sent")
	}
}

// Stalled sockets share one budget: the one holding the most goes first, one
// that drains stays, and Read never waits.
func TestDevtoolsTapBudget(t *testing.T) {
	c := newFakeChrome("T1")
	tap := newDevtoolsTap(c)
	socket := func(session string) *pageSocket {
		s, err := tap.open("T1")
		if err != nil {
			t.Fatal(err)
		}
		s.root = &tapSession{id: session, socket: s}
		tap.sessions[session] = s.root
		return s
	}
	small, big, drains := socket("small"), socket("big"), socket("drains")
	event := func(session string, mb int) []byte {
		return fmt.Appendf(nil, `{"method":"H.chunk","params":{"chunk":"%s"},"sessionId":%q}`, bytes.Repeat([]byte("x"), mb<<20), session)
	}
	chunks := map[string][]byte{"small": event("small", 1), "big": event("big", 3), "drains": event("drains", 4)}
	feed := func(session string) {
		t.Helper()
		start := time.Now()
		if !tap.take(chunks[session]) {
			t.Fatal("not the endpoint's")
		}
		if took := time.Since(start); took > 2*time.Second {
			t.Errorf("take waited %s", took)
		}
		if tap.queued > pageSocketBudget {
			t.Fatalf("%d bytes are queued", tap.queued)
		}
	}
	for range 30 {
		feed("small")
		feed("big")
		feed("drains")
		m, _ := tap.next(drains)
		tap.written(drains, m)
	}
	if small.ended || big.ended || drains.ended {
		t.Fatal("a socket ended within the budget")
	}
	first, _ := tap.next(big) // being written still counts
	for !big.ended {
		if small.ended || drains.ended {
			t.Fatal("another socket than the largest ended")
		}
		feed("small")
	}
	tap.written(big, first)
	if tap.queued != small.bytes || drains.bytes != 0 || big.bytes != 0 {
		t.Errorf("%d queued, small %d, drains %d, big %d", tap.queued, small.bytes, drains.bytes, big.bytes)
	}
	feed("big") // its session is still ending
	// One message over the whole budget ends its own socket.
	huge := event("drains", 129)
	tap.take(huge)
	if !drains.ended || !small.ended || tap.queued != 0 {
		t.Errorf("after a message over the budget: drains %v, small %v, %d queued", drains.ended, small.ended, tap.queued)
	}
}

// With 16 sockets open and 64 MiB of events on their way, a call of go-rod's
// is answered in time and no socket ends. Sends never mix.
func TestDevtoolsTapUnderLoad(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	var fs []*frontend
	for range maxPageSockets {
		fs = append(fs, g.open("T1"))
	}
	params := `{"chunk":"` + strings.Repeat("x", 1<<20) + `"}`
	for i := range 64 {
		g.chrome.emit(fs[i%len(fs)].id, "H.chunk", params)
	}
	start := time.Now()
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := (proto.BrowserGetVersion{}).Call(g.d.browser); err != nil {
				t.Error(err)
			}
		}()
	}
	for _, f := range fs {
		f.send(`{"id":1,"method":"A.b"}`)
	}
	wg.Wait()
	if took := time.Since(start); took > recordCallWait {
		t.Errorf("go-rod's call took %s", took)
	}
	for i, f := range fs {
		for range 4 {
			if msg, err := f.read(); err != nil || len(msg) < 1<<20 {
				t.Fatalf("socket %d: %d bytes (%v)", i, len(msg), err)
			}
		}
		f.want(`{"id":1,"result":{}}`)
	}
	g.chrome.set(func() {
		if g.chrome.mixed {
			t.Error("two Sends ran at once")
		}
	})
}

// ---- the endpoint (U12, U15) ----

func (g *devtoolsRig) get(path, host string) (int, string) {
	g.t.Helper()
	req, err := http.NewRequest(http.MethodGet, g.srv.URL+path, nil)
	if err != nil {
		g.t.Fatal(err)
	}
	if host != "" {
		req.Host = host
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		g.t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, strings.TrimSpace(string(body))
}

func TestDevtoolsJSON(t *testing.T) {
	g := newDevtoolsRig(t, "T1", "T2")
	status, body := g.get("/json/version", "")
	var version map[string]string
	if err := json.Unmarshal([]byte(body), &version); status != 200 || err != nil || len(version) != 2 ||
		version["Browser"] != "HeadlessChrome/158.0.0.0" || version["Protocol-Version"] != "1.3" {
		t.Errorf("version: %d %s", status, body)
	}
	for _, path := range []string{"/json/list", "/json"} {
		for _, host := range []string{"127.0.0.1:4711", "[::1]:9", "localhost:1", "LOCALHOST", "127.0.0.1", "[::1]"} {
			status, body := g.get(path, host)
			var list []map[string]string
			if err := json.Unmarshal([]byte(body), &list); status != 200 || err != nil || len(list) != 2 {
				t.Fatalf("%s: %d %s", path, status, body)
			}
			want := map[string]string{"id": "T1", "type": "page", "title": "Page <T1>", "url": "https://example.com/?a=1&b=T1",
				"webSocketDebuggerUrl": "ws://" + host + "/devtools/page/T1",
				"devtoolsFrontendUrl":  "devtools://devtools/bundled/inspector.html?ws=" + host + "/devtools/page/T1"}
			if fmt.Sprint(list[0]) != fmt.Sprint(want) {
				t.Errorf("%v\nwant %v", list[0], want)
			}
			if strings.Contains(body, "/devtools/browser") {
				t.Errorf("a browser-level address: %s", body)
			}
		}
	}
	g.chrome.set(func() { g.chrome.refuse["Target.getTargets"] = "no"; g.chrome.refuse["Browser.getVersion"] = "no" })
	for _, path := range []string{"/json/version", "/json/list"} {
		if status, body := g.get(path, ""); status != http.StatusBadGateway {
			t.Errorf("%s from a browser that refuses: %d %s", path, status, body)
		}
	}
	if _, status, _ := g.dial("T1", nil); status != http.StatusBadGateway {
		t.Errorf("a page of a browser that refuses: %d", status)
	}
}

func TestDevtoolsRefusals(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	for _, path := range []string{"/devtools/browser/x", "/devtools/browser", "/", "/json/new", "/json/protocol", "/devtools/inspector.html"} {
		if status, body := g.get(path, ""); status != 404 || body != "browser-level DevTools is not served through Mason; connect to a page from /json/list" {
			t.Errorf("%s: %d %s", path, status, body)
		}
	}
	for _, host := range []string{"evil.example", "evil.example:80", "127.0.0.1.evil.example", "localhost.evil.example"} {
		for _, path := range []string{"/json/list", "/json/version", "/devtools/page/T1"} {
			if status, _ := g.get(path, host); status != 403 {
				t.Errorf("Host %s on %s: %d", host, path, status)
			}
		}
	}
	if status, _ := g.get("/devtools/page/T1", ""); status != http.StatusUpgradeRequired {
		t.Errorf("a page without a WebSocket: %d", status)
	}
	for _, target := range []string{"nope", "W", ""} {
		if _, status, _ := g.dial(target, nil); status != 404 {
			t.Errorf("target %q: %d", target, status)
		}
	}
	for origin, want := range map[string]int{"http://evil.example": 403, "https://evil.example": 403, "null": 403, "devtools://devtools": 101} {
		conn, status, _ := g.dial("T1", http.Header{"Origin": {origin}})
		if status != want {
			t.Errorf("Origin %s: %d, want %d", origin, status, want)
		}
		if conn != nil {
			_ = conn.CloseNow()
		}
	}
	g.idle()
	g.chrome.set(func() { g.chrome.refuse["Target.attachToTarget"] = "no" })
	if _, status, _ := g.dial("T1", nil); status != http.StatusBadGateway {
		t.Errorf("a page Chrome refuses: %d", status)
	}
	g.idle()
	g.chrome.set(func() { clear(g.chrome.refuse) })
	var fs []*frontend
	for range maxPageSockets {
		fs = append(fs, g.open("T1"))
	}
	if _, status, _ := g.dial("T1", nil); status != 503 {
		t.Errorf("socket 17: %d", status)
	}
	_ = fs[0].conn.Close(websocket.StatusNormalClosure, "")
	waitFor(t, func() bool {
		conn, _, err := g.dial("T1", nil)
		if err == nil {
			_ = conn.CloseNow()
		}
		return err == nil
	})
}

// ---- page sockets (U13, U14, U15) ----

func TestDevtoolsPageSockets(t *testing.T) {
	g := newDevtoolsRig(t, "T1", "T2")
	driver := string(g.d.page.SessionID)
	a, b := g.open("T1"), g.open("T2")
	g.chrome.forget()
	for _, f := range []*frontend{a, b} {
		f.send(`{"id":1,"method":"DOM.enable"}`)
		f.want(`{"id":1,"result":{}}`)
	}
	equal(t, g.chrome.sent("DOM.enable"), a.id+" DOM.enable ", b.id+" DOM.enable ")
	g.chrome.set(func() { g.chrome.refuse["DOM.bad"] = "no <node>" })
	a.send(`{"id":2,"method":"DOM.bad","params":{"x":"<é>"}}`)
	a.want(`{"id":2,"error":{"code":-32000,"message":"no <node>"}}`)

	// Its own events only, without the root session's id.
	g.chrome.emit(driver, "DOM.drivers", `{}`)
	g.chrome.emit(b.id, "DOM.bs", `{"n":[1,2]}`)
	g.chrome.emit(a.id, "DOM.as", `{"s":"`+a.id+`"}`)
	a.want(`{"method":"DOM.as","params":{"s":"` + a.id + `"}}`)
	b.want(`{"method":"DOM.bs","params":{"n":[1,2]}}`)

	// Over 32 KiB, both ways.
	long := strings.Repeat("y", 100<<10)
	g.chrome.set(func() { g.chrome.answer["Runtime.long"] = `{"v":"` + long + `"}` })
	a.send(`{"id":3,"method":"Runtime.long","params":{"e":"` + long + `"}}`)
	a.want(`{"id":3,"result":{"v":"` + long + `"}}`)
	if sent := g.chrome.sent("Runtime.long"); len(sent) != 1 || !strings.Contains(sent[0], long) {
		t.Error("the long call did not reach Chrome whole")
	}

	// What is no call is answered, and the socket goes on.
	a.send(`nonsense`)
	a.want(`{"error":{"code":-32600,"message":"a message needs an integer id and a method"}}`)
	a.send(`{"id":4}`)
	a.want(`{"error":{"code":-32600,"message":"a message needs an integer id and a method"},"id":4}`)

	// Closing detaches, once.
	_ = a.conn.Close(websocket.StatusNormalClosure, "")
	g.awaitSent(1, "Target.detachFromTarget")
	equal(t, g.chrome.sent("Target.detachFromTarget"), ` Target.detachFromTarget {"sessionId":"`+a.id+`"}`)
	b.send(`{"id":5,"method":"DOM.enable"}`)
	b.want(`{"id":5,"result":{}}`)
	g.chrome.hangUp()
	if why := b.ended(); why != errTapClosed.Error() {
		t.Errorf("the browser closed: %q", why)
	}
	g.idle()
}

// A frontend is told why its socket ends also while its last message is being
// written.
func TestDevtoolsEndsDuringAWrite(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	conns := &heldConns{}
	g.serve(g.srv.Config.Handler, conns)
	f := g.open("T1")
	s := g.onlySocket()
	hold := make(chan struct{})
	release := sync.OnceFunc(func() { close(hold) })
	defer release()
	conns.hold.Store(&hold)
	f.send(`{"id":1,"method":"DOM.enable"}`)
	f.want(`{"id":1,"result":{}}`)
	g.chrome.hangUp()
	select {
	case <-s.done:
	case <-time.After(5 * time.Second):
		t.Error("the socket goes on")
	}
	time.Sleep(50 * time.Millisecond) // by when a write that is cut off would be
	release()
	if why := f.ended(); why != errTapClosed.Error() {
		t.Errorf("the socket ended with %q", why)
	}
}

// One that does not read its last message is cut off, and its page's session
// does not wait for that.
func TestDevtoolsEndsDuringAnUnreadWrite(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	h, served := g.srv.Config.Handler, make(chan struct{})
	var detached atomic.Int64
	detached.Store(-1)
	g.serve(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(served)
		h.ServeHTTP(w, r)
	}), &heldConns{closing: func() {
		detached.CompareAndSwap(-1, int64(len(g.chrome.sent("Target.detachFromTarget"))))
	}})
	f := g.open("T1")
	s := g.onlySocket()
	tap := g.d.devtools.tap
	g.chrome.emit(f.id, "H.chunk", `{"chunk":"`+strings.Repeat("x", 64<<20)+`"}`)
	waitFor(t, func() bool {
		tap.mu.Lock()
		defer tap.mu.Unlock()
		return s.bytes > 64<<20 && len(s.queue) == 0
	})
	tap.end(s, "over")
	select {
	case <-served:
	case <-time.After(10 * time.Second):
		t.Fatal("the write goes on")
	}
	if n := detached.Load(); n != 1 {
		t.Errorf("%d detaches sent by when the write was cut off, want 1", n)
	}
}

// A page that closes while its browser stays open ends its own sockets only.
func TestDevtoolsPageCloses(t *testing.T) {
	g := newDevtoolsRig(t, "T1", "T2")
	a, b := g.open("T1"), g.open("T2")
	events := g.d.browser.Event()
	seen := make(chan struct{})
	go func() {
		for m := range events {
			e := proto.TargetDetachedFromTarget{}
			if m.Load(&e) && string(e.SessionID) == a.id {
				close(seen)
				return
			}
		}
	}()
	g.chrome.emit("", "Target.detachedFromTarget", fmt.Sprintf(`{"sessionId":%q}`, a.id))
	if why := a.ended(); why != "the page has closed" {
		t.Errorf("the socket ended with %q", why)
	}
	select {
	case <-seen:
	case <-time.After(5 * time.Second):
		t.Error("go-rod did not see the event")
	}
	if sent := g.chrome.sent("Target.detachFromTarget"); len(sent) != 0 {
		t.Errorf("a detach was sent: %s", sent)
	}
	tap := g.d.devtools.tap
	tap.mu.Lock()
	if len(tap.sockets) != 1 || len(tap.sessions) != 1 || tap.queued != 0 {
		t.Errorf("%d sockets, %d sessions, %d bytes left", len(tap.sockets), len(tap.sessions), tap.queued)
	}
	tap.mu.Unlock()
	b.send(`{"id":1,"method":"A.b"}`)
	b.want(`{"id":1,"result":{}}`)
}

func TestDevtoolsChildSessions(t *testing.T) {
	g := newDevtoolsRig(t, "T1", "T2")
	f, other := g.open("T1"), g.open("T2")
	attach := func(parent, child, shown string) {
		t.Helper()
		params := fmt.Sprintf(`{"sessionId":%q,"waitingForDebugger":true}`, child)
		g.chrome.emit(parent, "Target.attachedToTarget", params)
		f.want(fmt.Sprintf(`{"method":"Target.attachedToTarget","params":%s%s}`, params, shown))
	}
	call := func(from *frontend, id int, session, want string) {
		t.Helper()
		from.send(fmt.Sprintf(`{"id":%d,"method":"Runtime.run","sessionId":%q}`, id, session))
		from.want(want)
	}
	attach(f.id, "C1", "")
	attach("C1", "C2", `,"sessionId":"C1"`)
	g.chrome.emit("C2", "Worker.event", `{}`)
	f.want(`{"method":"Worker.event","params":{},"sessionId":"C2"}`)
	call(f, 1, "C1", `{"id":1,"result":{},"sessionId":"C1"}`)
	call(f, 2, "C2", `{"id":2,"result":{},"sessionId":"C2"}`)
	equal(t, g.chrome.sent("Runtime.run"), "C1 Runtime.run ", "C2 Runtime.run ")

	gone := func(id int, s string) string {
		return fmt.Sprintf(`{"error":{"code":-32001,"message":"Session with given id not found."},"id":%d,"sessionId":%q}`, id, s)
	}
	call(other, 1, "C1", gone(1, "C1"))
	call(f, 3, string(g.d.page.SessionID), gone(3, string(g.d.page.SessionID)))
	// A child's end takes the grandchild with it.
	g.chrome.emit(f.id, "Target.detachedFromTarget", `{"sessionId":"C1"}`)
	f.want(`{"method":"Target.detachedFromTarget","params":{"sessionId":"C1"}}`)
	call(f, 4, "C1", gone(4, "C1"))
	call(f, 5, "C2", gone(5, "C2"))
	if n := len(g.chrome.sent("Runtime.run")); n != 2 {
		t.Errorf("%d calls reached Chrome, want 2", n)
	}
}

// A frontend's calls for the download behaviour are answered here, on its page
// and on the sessions below it, and those inside a message to one too.
func TestDevtoolsRefusesDownloadBehavior(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	f := g.open("T1")
	g.chrome.emit(f.id, "Target.attachedToTarget", `{"sessionId":"C1","targetInfo":{}}`)
	if _, err := f.read(); err != nil {
		t.Fatal(err)
	}
	g.chrome.forget()
	const why = `"error":{"code":-32000,"message":"` + noDownloadBehavior + `"},"id":1`
	for _, method := range []string{"Browser.setDownloadBehavior", "Page.setDownloadBehavior"} {
		f.send(fmt.Sprintf(`{"id":1,"method":%q,"params":{"behavior":"allow"}}`, method))
		f.want("{" + why + "}")
		f.send(fmt.Sprintf(`{"id":1,"method":%q,"params":{"behavior":"allow"},"sessionId":"C1"}`, method))
		f.want("{" + why + `,"sessionId":"C1"}`)
		inner := fmt.Sprintf(`{"id":5,"method":%q}`, method)
		f.send(fmt.Sprintf(`{"id":1,"method":"Target.sendMessageToTarget","params":{"message":%q}}`, inner))
		f.want("{" + why + "}")
	}
	equal(t, g.chrome.sent())
	f.send(`{"id":1,"method":"Target.sendMessageToTarget","params":{"message":"{\"id\":5,\"method\":\"Page.enable\"}"}}`)
	f.want(`{"id":1,"result":{}}`)
}

// An attach that Chrome answers after its frontend gave up is taken back,
// and a detach it never answers is given up.
func TestDevtoolsLateAnswers(t *testing.T) {
	shorten(t, &detachWait, 500*time.Millisecond)
	g := newDevtoolsRig(t, "T1")
	tap := g.d.devtools.tap
	g.chrome.set(func() { g.chrome.hold["Target.attachToTarget"] = true })
	s, err := tap.open("T1")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := tap.attach(ctx, s); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	tap.end(s, "")
	tap.detach(s) // nothing to detach yet
	if len(g.chrome.sent("Target.detachFromTarget")) != 0 {
		t.Error("detached before the attach was answered")
	}
	g.chrome.release()
	g.awaitSent(1, "Target.detachFromTarget")
	g.idle()

	f := g.open("T1")
	g.chrome.set(func() { g.chrome.hold["Target.detachFromTarget"] = true })
	start := time.Now()
	_ = f.conn.Close(websocket.StatusNormalClosure, "")
	waitForLong(t, detachWait+5*time.Second, func() bool { return !tap.active.Load() })
	if took := time.Since(start); took < detachWait {
		t.Errorf("the session was forgotten after %s", took)
	}
}

func waitForLong(t *testing.T, limit time.Duration, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(limit); !cond(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("not in time")
		}
	}
}

// ---- the network conditions (U21) ----

func TestDevtoolsClearsConditions(t *testing.T) {
	for _, c := range []struct {
		method, params string
		want           bool
	}{
		{"Network.disable", ``, true},
		{"Network.enable", ``, false},
		{"Network.overrideNetworkState", `{"offline":false,"latency":0,"downloadThroughput":-1,"uploadThroughput":-1}`, true},
		{"Network.overrideNetworkState", `{"offline":true,"latency":0,"downloadThroughput":0,"uploadThroughput":0}`, false},
		{"Network.emulateNetworkConditions", `{"offline":false,"latency":0,"downloadThroughput":0,"uploadThroughput":0}`, true},
		{"Network.emulateNetworkConditions", `{"latency":10}`, false},
		{"Network.emulateNetworkConditions", `{"downloadThroughput":10}`, false},
		{"Network.emulateNetworkConditions", `{"uploadThroughput":10}`, false},
		{"Network.emulateNetworkConditions", `[]`, false},
		{"Network.emulateNetworkConditionsByRule", `{"matchedNetworkConditions":[]}`, true},
		{"Network.emulateNetworkConditionsByRule", `{"offline":true,"matchedNetworkConditions":[]}`, false},
		{"Network.emulateNetworkConditionsByRule", `{"matchedNetworkConditions":[{"latency":0},{"urlPattern":"*","latency":5}]}`, false},
	} {
		if got := clearsConditions(c.method, json.RawMessage(c.params)); got != c.want {
			t.Errorf("%s %s: %v", c.method, c.params, got)
		}
	}
}

func TestDevtoolsKeepsNetworkConditions(t *testing.T) {
	const method = "Network.emulateNetworkConditions"
	shorten(t, &detachWait, 500*time.Millisecond)
	g := newDevtoolsRig(t, "T1")
	driver := string(g.d.page.SessionID)
	own := func() (n int) {
		for _, c := range g.chrome.sent(method) {
			if strings.HasPrefix(c, driver+" ") {
				n++
			}
		}
		return n
	}
	settled := func() { // whatever was asked for has run
		t.Helper()
		time.Sleep(50 * time.Millisecond)
		waitFor(t, func() bool { return len(g.d.recorder.conditions) == 0 })
		g.d.emulationMu.Lock()
		defer g.d.emulationMu.Unlock()
	}
	calls := []string{
		`{"id":1,"method":"Network.disable"}`,
		`{"id":2,"method":"Network.overrideNetworkState","params":{"offline":false,"latency":0,"downloadThroughput":0,"uploadThroughput":0}}`,
		`{"id":3,"method":"Network.emulateNetworkConditions","params":{"offline":false,"latency":0,"downloadThroughput":-1,"uploadThroughput":-1}}`,
		`{"id":4,"method":"Network.emulateNetworkConditionsByRule","params":{"matchedNetworkConditions":[]}}`,
	}
	f := g.open("T1")
	for _, call := range calls {
		f.send(call)
		if _, err := f.read(); err != nil {
			t.Fatal(err)
		}
	}
	settled()
	if n := own(); n != 0 {
		t.Fatalf("%d calls with no conditions in force", n)
	}

	ok(t, g.d.setNetworkConditions(&flow.SetNetworkConditionsStep{Offline: true}))
	count := own()
	again := func(what string, act func()) {
		t.Helper()
		act()
		waitFor(t, func() bool { return own() > count })
		settled()
		if n := own(); n != count+1 {
			t.Errorf("%s: applied %d times, want once", what, n-count)
		}
		count = own()
	}
	for _, call := range calls {
		// Only once Chrome has answered.
		g.chrome.set(func() { g.chrome.hold[f.id+" "+strings.Split(call, `"`)[5]] = true })
		f.send(call)
		waitFor(t, func() bool { g.chrome.mu.Lock(); defer g.chrome.mu.Unlock(); return len(g.chrome.held) == 1 })
		settled()
		if n := own(); n != count {
			t.Errorf("%s: applied before the answer", call)
		}
		again(call, g.chrome.release)
		if _, err := f.read(); err != nil {
			t.Fatal(err)
		}
	}
	f.send(`{"id":9,"method":"Network.emulateNetworkConditions","params":{"offline":false,"latency":100,"downloadThroughput":0,"uploadThroughput":0}}`)
	f.want(`{"id":9,"result":{}}`)
	settled()
	if n := own(); n != count {
		t.Error("applied over the frontend's throttling")
	}

	g.chrome.emit(f.id, "Target.attachedToTarget", `{"sessionId":"C1"}`)
	again("the end of a child", func() { g.chrome.emit(f.id, "Target.detachedFromTarget", `{"sessionId":"C1"}`) })
	again("the end of the socket", func() { _ = f.conn.Close(websocket.StatusNormalClosure, "") })
	g.idle()

	// Together they are served once: here behind a pass that waits.
	f = g.open("T1")
	g.d.emulationMu.Lock()
	for range 5 {
		f.send(calls[0])
		if _, err := f.read(); err != nil {
			t.Fatal(err)
		}
	}
	g.d.emulationMu.Unlock()
	waitFor(t, func() bool { return own() > count })
	settled()
	if n := own() - count; n > 2 {
		t.Errorf("5 calls together were served %d times", n)
	}
	count = own()

	g.chrome.set(func() { g.chrome.hold["Target.detachFromTarget"] = true })
	_ = f.conn.Close(websocket.StatusNormalClosure, "")
	waitForLong(t, detachWait+5*time.Second, func() bool { return own() == count+1 })
}

// ---- device emulation and focus (U23) ----

const insets59 = `{"insets":{"bottom":34,"left":0,"right":0,"top":59}}`

const masonsMedia = `setEmulatedMedia {"media":"print","features":[{"name":"prefers-reduced-motion","value":"reduce"}]}`

func held() flow.DeviceEmulation {
	return flow.DeviceEmulation{Media: "print", MediaFeatures: map[string]string{flow.FeatureReducedMotion: "reduce"},
		SafeAreaInsets: &flow.SafeAreaInsets{Top: 59, Bottom: 34}}
}

// from are the calls on session of these methods, without its id.
func (g *devtoolsRig) from(session string, methods ...string) []string {
	var out []string
	for _, c := range g.chrome.sent(methods...) {
		if rest, ok := strings.CutPrefix(c, session+" "); ok {
			out = append(out, strings.TrimPrefix(rest, "Emulation."))
		}
	}
	return out
}

func TestDevtoolsKeepsMediaAndInsets(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	f := g.open("T1")
	methods := []string{methodMedia, methodInsets}
	sent := func(want ...string) {
		t.Helper()
		waitFor(t, func() bool { return len(g.from(f.id, methods...)) >= len(want) })
		equal(t, g.from(f.id, methods...), want...)
		g.chrome.forget()
	}
	call := func(method, params string) {
		t.Helper()
		f.send(fmt.Sprintf(`{"id":1,"method":%q,"params":%s}`, method, params))
		f.want(`{"id":1,"result":{}}`)
	}
	const empty = `{"features":[{"name":"prefers-reduced-motion","value":""}],"media":""}`
	// Nothing held: unchanged, and nothing else.
	call(methodMedia, empty)
	call(methodInsets, `{"insets":{}}`)
	sent("setEmulatedMedia "+empty, `setSafeAreaInsetsOverride {"insets":{}}`)

	// A change by Mason reaches the open socket.
	ok(t, g.d.SetDeviceEmulation(held(), ""))
	sent("setSafeAreaInsetsOverride "+insets59, masonsMedia)

	call(methodMedia, empty)
	call(methodInsets, `{"insets":{}}`)
	call(methodInsets, `{}`)
	sent(masonsMedia, "setSafeAreaInsetsOverride "+insets59, "setSafeAreaInsetsOverride "+insets59)

	// The frontend's own values win, and Mason's fill the rest.
	call(methodMedia, `{"media":"","features":[{"name":"prefers-reduced-motion","value":"no-preference"},{"name":"color-gamut","value":"p3"}]}`)
	call(methodMedia, `{"media":"screen","features":[{"name":"color-gamut","value":"p3"}]}`)
	call(methodInsets, `{"insets":{"top":1}}`)
	sent(`setEmulatedMedia {"media":"print","features":[{"name":"prefers-reduced-motion","value":"no-preference"},{"name":"color-gamut","value":"p3"}]}`,
		`setEmulatedMedia {"media":"screen","features":[{"name":"color-gamut","value":"p3"},{"name":"prefers-reduced-motion","value":"reduce"}]}`,
		`setSafeAreaInsetsOverride {"insets":{"top":1}}`)
	// What Chrome refuses it is left to refuse.
	call(methodMedia, `{"features":7}`)
	sent(`setEmulatedMedia {"features":7}`)
	ok(t, g.d.Execute(darkStep(true)))
	sent(`setEmulatedMedia {"media":"screen","features":[{"name":"color-gamut","value":"p3"},{"name":"prefers-reduced-motion","value":"reduce"},{"name":"prefers-color-scheme","value":"dark"}]}`)
	ok(t, g.d.ResetDeviceEmulation(nil))
	sent(`setSafeAreaInsetsOverride {"insets":{"top":1}}`, `setEmulatedMedia {"media":"screen","features":[{"name":"color-gamut","value":"p3"}]}`)

	// A new socket starts with what Mason holds.
	ok(t, g.d.SetDeviceEmulation(held(), ""))
	g.chrome.forget()
	f = g.open("T1")
	sent(masonsMedia, "setSafeAreaInsetsOverride "+insets59)
	// Its end sends all of it again.
	want := g.d.DeviceEmulation()
	want.Touch, want.Timezone, want.Locale = &flow.TouchEmulation{Enabled: true, MaxTouchPoints: 5}, "Asia/Tokyo", "de-DE"
	g.chrome.set(func() {
		g.chrome.answer["Runtime.callFunctionOn"] = `{"result":{"type":"string","value":"en-US,en"}}`
	})
	ok(t, g.d.SetDeviceEmulation(want, ""))
	g.chrome.forget()
	_ = f.conn.Close(websocket.StatusNormalClosure, "")
	resent := func() []string {
		out := g.from(string(g.d.page.SessionID))
		slices.Sort(out)
		return out
	}
	waitFor(t, func() bool { return len(resent()) >= 6 })
	equal(t, resent(), masonsMedia, "setLocaleOverride "+`{"locale":"de-DE"}`, "setSafeAreaInsetsOverride "+insets59, `setTimezoneOverride {"timezoneId":"Asia/Tokyo"}`,
		`setTouchEmulationEnabled {"enabled":true,"maxTouchPoints":5}`, `setUserAgentOverride {"userAgent":"","acceptLanguage":"de-DE,de"}`)
}

// A frontend that turns its touch screen off gets Mason's, and one of its own
// stays through a change by Mason.
func TestDevtoolsKeepsTouch(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	f := g.open("T1")
	sent := func(want ...string) {
		t.Helper()
		waitFor(t, func() bool { return len(g.from(f.id, methodTouch)) >= len(want) })
		equal(t, g.from(f.id, methodTouch), want...)
		g.chrome.forget()
	}
	call := func(params string) {
		t.Helper()
		f.send(fmt.Sprintf(`{"id":1,"method":%q,"params":%s}`, methodTouch, params))
		f.want(`{"id":1,"result":{}}`)
	}
	touch := func(points int) {
		t.Helper()
		ok(t, g.d.SetDeviceEmulation(flow.DeviceEmulation{Touch: &flow.TouchEmulation{Enabled: points > 0, MaxTouchPoints: points}}, ""))
	}
	const off, own = `{"enabled":false}`, `{"enabled":true,"maxTouchPoints":1}`
	masons := func(points int) string {
		return fmt.Sprintf(`setTouchEmulationEnabled {"enabled":true,"maxTouchPoints":%d}`, points)
	}
	touch(4) // the frontend has made no call: nothing to keep right
	equal(t, g.from(f.id, methodTouch))
	call(own)
	call(off)
	sent("setTouchEmulationEnabled "+own, masons(4))
	touch(5)
	sent(masons(5))
	call(own)
	touch(3)
	sent("setTouchEmulationEnabled "+own, "setTouchEmulationEnabled "+own)
	call(off)
	ok(t, g.d.ResetDeviceEmulation(nil))
	sent(masons(3), "setTouchEmulationEnabled "+off)
	call(off)
	call(`{"enabled":7}`) // Chrome refuses it
	sent("setTouchEmulationEnabled "+off, `setTouchEmulationEnabled {"enabled":7}`)
}

// One of two frontends on a tab closes: what the other set is sent again, with
// Mason's for the rest and after it, and nothing for one that set nothing.
func TestDevtoolsKeepsTheOtherFrontendsValues(t *testing.T) {
	const touch, insets = `{"enabled":true,"maxTouchPoints":1}`, `{"insets":{"top":1}}`
	for name, c := range map[string]struct {
		holds bool
		media string
	}{
		"nothing of Mason's": {false, `{"media":"screen","features":[]}`},
		"beside Mason's":     {true, `{"media":"screen","features":[{"name":"prefers-reduced-motion","value":"reduce"}]}`},
	} {
		t.Run(name, func(t *testing.T) {
			g := newDevtoolsRig(t, "T1")
			if c.holds {
				ok(t, g.d.SetDeviceEmulation(held(), ""))
			}
			first, other, idle := g.open("T1"), g.open("T1"), g.open("T1")
			for _, call := range [][2]string{{methodMedia, `{"media":"screen"}`}, {methodInsets, insets}, {methodTouch, touch}} {
				other.send(fmt.Sprintf(`{"id":1,"method":%q,"params":%s}`, call[0], call[1]))
				other.want(`{"id":1,"result":{}}`)
			}
			idle.send(fmt.Sprintf(`{"id":1,"method":%q,"params":{"media":"","features":[{"name":"color-gamut","value":""}]}}`, methodMedia))
			idle.want(`{"id":1,"result":{}}`)
			g.chrome.forget()
			_ = first.conn.Close(websocket.StatusNormalClosure, "")
			waitFor(t, func() bool { return len(g.from(other.id)) >= 3 })
			time.Sleep(50 * time.Millisecond)
			equal(t, g.from(other.id), "setEmulatedMedia "+c.media, "setSafeAreaInsetsOverride "+insets, "setTouchEmulationEnabled "+touch)
			equal(t, g.from(idle.id))
			sent := g.chrome.sent(methodMedia, methodInsets)
			if last := len(sent) - 2; !strings.HasPrefix(sent[last], other.id+" ") || !strings.HasPrefix(sent[last+1], other.id+" ") {
				t.Errorf("the frontend's are not the last sent: %s", sent)
			}
		})
	}
}

func TestDevtoolsKeepsFocus(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	f := g.open("T1")
	off := func(want string) {
		t.Helper()
		f.send(`{"id":1,"method":"Emulation.setFocusEmulationEnabled","params":{"enabled":false}}`)
		f.want(`{"id":1,"result":{}}`)
		equal(t, g.from(f.id, methodFocus), "setFocusEmulationEnabled "+want)
		g.chrome.forget()
	}
	grant := grantStep("https://example.com", "clipboard-read")
	off(`{"enabled":false}`)
	g.chrome.set(func() { g.chrome.refuse[methodFocus] = "no" })
	if r := g.d.Execute(grant); r.Success {
		t.Error("a grant without focus succeeded")
	}
	g.chrome.set(func() { clear(g.chrome.refuse) })
	g.chrome.forget()
	off(`{"enabled":false}`)

	ok(t, g.d.Execute(grant))
	const on = `setFocusEmulationEnabled {"enabled":true}`
	g.awaitSent(2, methodFocus)
	equal(t, g.from(f.id, methodFocus), on)
	g.chrome.forget()
	off(`{"enabled":true}`)
	f.send(`{"id":2,"method":"Emulation.setFocusEmulationEnabled","params":{"enabled":true}}`)
	f.want(`{"id":2,"result":{}}`)
	g.chrome.forget()

	f2 := g.open("T1")
	g.awaitSent(1, methodFocus)
	equal(t, g.from(f2.id, methodFocus), on)
	g.chrome.forget()
	_ = f2.conn.Close(websocket.StatusNormalClosure, "")
	g.awaitSent(1, methodFocus)
	equal(t, g.from(string(g.d.page.SessionID)), on)
}

const (
	phoneMetrics = `{"width":390,"height":844,"deviceScaleFactor":3,"mobile":true,"screenWidth":390,"screenHeight":844}`
	setPhone     = `{"id":1,"method":"Emulation.setDeviceMetricsOverride","params":` + phoneMetrics + `}`
	masonsSize   = `setDeviceMetricsOverride {"width":1024,"height":768,"deviceScaleFactor":0,"mobile":false}`
	clearSize    = "clearDeviceMetricsOverride "
)

func (g *devtoolsRig) viewports() []string {
	out := g.from(string(g.d.page.SessionID), methodMetrics, methodClearMetrics)
	for i, c := range out {
		if strings.HasPrefix(c, clearSize) { // go-rod sends {}, the tap no params
			out[i] = clearSize
		}
	}
	return out
}

// size gives the current tab the session's own viewport, as New does.
func (g *devtoolsRig) size() {
	g.t.Helper()
	if err := g.d.sizeNewTab(g.d.page); err != nil {
		g.t.Fatal(err)
	}
}

// phone puts a frontend's viewport in force.
func (f *frontend) phone() {
	f.t.Helper()
	f.send(setPhone)
	f.want(`{"id":1,"result":{}}`)
}

// closed closes a frontend and waits for want metrics calls of the driver's
// since, and for no more.
func (g *devtoolsRig) closed(f *frontend, want ...string) {
	g.t.Helper()
	g.chrome.forget()
	_ = f.conn.Close(websocket.StatusNormalClosure, "")
	g.idle()
	waitFor(g.t, func() bool { return len(g.viewports()) >= len(want) })
	time.Sleep(50 * time.Millisecond)
	equal(g.t, g.viewports(), want...)
}

// at checks the size a page has.
func (g *devtoolsRig) at(target string, w, h int) {
	g.t.Helper()
	v := g.chrome.views[target]
	v.with(func() {
		got := v.view()
		if v.force != nil {
			got = pageSize{v.force.W, v.force.H}
		}
		if got != (pageSize{w, h}) {
			g.t.Errorf("%s is at %v, want %dx%d", target, got, w, h)
		}
	})
}

// A tab that did not answer a clear holds nothing for a new frontend: Chrome
// clears it once it is free.
func TestDevtoolsUnansweredTabHoldsNothing(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	ok(t, g.d.SetDeviceEmulation(held(), ""))
	g.d.emulation.mu.Lock()
	g.d.emulation.tabs["T1"].unanswered = true
	g.d.emulation.mu.Unlock()
	f := g.open("T1")
	f.send(`{"id":1,"method":"Emulation.setEmulatedMedia","params":{"media":""}}`)
	f.want(`{"id":1,"result":{}}`)
	equal(t, g.from(f.id, methodMedia, methodInsets), `setEmulatedMedia {"media":""}`)
}

// The viewport is sent again only when the frontend changed it, also on a
// tab that holds nothing else, and it is the one Mason chose last.
func TestDevtoolsKeepsViewport(t *testing.T) {
	g := newDevtoolsRig(t, "T1", "T2")
	g.size()
	f := g.open("T1")
	f.send(`{"id":1,"method":"Emulation.clearDeviceMetricsOverride"}`)
	f.want(`{"id":1,"result":{}}`)
	g.closed(f)

	f = g.open("T1")
	f.phone()
	g.closed(f, clearSize, masonsSize)
	g.at("T1", 1024, 768)

	f = g.open("T1")
	f.phone()
	ok(t, g.d.Execute(&flow.SetOrientationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetOrientation}, Orientation: "PORTRAIT"}))
	if m := g.d.devtools.metrics("T1"); m != "" {
		t.Errorf("the frontend's viewport is still in force: %s", m)
	}
	g.closed(f, clearSize, `setDeviceMetricsOverride {"width":768,"height":1024,"deviceScaleFactor":0,"mobile":false}`)

	// A popup, which Mason chose no viewport for.
	g.d.page = g.tab("T2")
	f = g.open("T2")
	f.phone()
	g.closed(f)
	// One whose viewport Mason adopted from the frontend only loses it.
	f = g.open("T2")
	f.phone()
	if !g.d.follow(g.d.page, viewportReadWait) {
		t.Fatal("not followed")
	}
	g.closed(f, clearSize)
	g.at("T2", windowOf.w, windowOf.h)
}

// One of two frontends on a tab closes: the other's viewport, which Chrome may
// drop with it, is there again, and Mason's once that one has gone too.
func TestDevtoolsKeepsTheOtherFrontendsViewport(t *testing.T) {
	const otherMetrics = `{"width":414,"height":896,"deviceScaleFactor":2,"mobile":true,"screenWidth":414,"screenHeight":896}`
	const sentOther = "setDeviceMetricsOverride " + otherMetrics
	g := newDevtoolsRig(t, "T1", "T2")
	g.size()
	for _, target := range []string{"T1", "T2"} { // T2 is a popup, with no viewport of Mason's
		if target != string(g.d.page.TargetID) {
			g.d.page = g.tab(target)
		}
		first, other := g.open(target), g.open(target)
		first.phone()
		other.send(`{"id":1,"method":"Emulation.setDeviceMetricsOverride","params":` + otherMetrics + `}`)
		other.want(`{"id":1,"result":{}}`)
		if !g.d.follow(g.d.page, viewportReadWait) {
			t.Fatal("not followed")
		}
		g.chrome.forget()
		_ = first.conn.Close(websocket.StatusNormalClosure, "")
		waitFor(t, func() bool { return len(g.viewports()) >= 2 })
		equal(t, g.viewports(), clearSize, sentOther)
		if m := g.d.devtools.metrics(proto.TargetTargetID(target)); m != otherMetrics {
			t.Errorf("%s: the other frontend's viewport is %q", target, m)
		}
		if !g.d.follow(g.d.page, viewportReadWait) {
			t.Fatal("not followed")
		}
		if w, h := g.d.view(); w != 414 || h != 896 {
			t.Errorf("%s: the driver works at %dx%d", target, w, h)
		}
		if target == "T1" {
			g.closed(other, clearSize, masonsSize)
		} else {
			g.closed(other, clearSize)
		}
	}
}

// Mason's setViewport and a frontend's viewport on one tab: the last one set
// has the page, and Mason's is there once the frontend has gone.
func TestDevtoolsBesideSetViewport(t *testing.T) {
	const small = `setDeviceMetricsOverride {"width":600,"height":500,"deviceScaleFactor":2,"mobile":true}`
	const phoneSent = "setDeviceMetricsOverride " + phoneMetrics
	g := newDevtoolsRig(t, "T1")
	g.size()
	view := func(w, h int) {
		t.Helper()
		if !g.d.follow(g.d.page, viewportReadWait) {
			t.Error("not followed")
		}
		if gotW, gotH := g.d.view(); gotW != w || gotH != h {
			t.Errorf("the driver works at %dx%d, want %dx%d", gotW, gotH, w, h)
		}
		g.at("T1", w, h)
	}

	// Set before a frontend attaches, which leaves it alone.
	ok(t, g.d.Execute(setViewportStep(600, 500, 2, true)))
	f := g.open("T1")
	g.chrome.forget()
	view(600, 500)
	g.closed(f)
	view(600, 500)

	// The frontend has one of its own: Mason works at it, as the frontend
	// sent it, and sends it once.
	f = g.open("T1")
	f.phone()
	g.chrome.forget()
	view(390, 844)
	view(390, 844)
	equal(t, g.viewports(), phoneSent)
	g.closed(f, clearSize, small)
	view(600, 500)
	equal(t, g.viewports(), clearSize, small)

	// Set while the frontend's is in force, and then the frontend's again.
	f = g.open("T1")
	f.phone()
	ok(t, g.d.Execute(setViewportStep(700, 400, 1, false)))
	if m := g.d.devtools.metrics("T1"); m != "" {
		t.Errorf("the frontend's viewport is still in force: %s", m)
	}
	view(700, 400)
	f.phone()
	view(390, 844)
	g.closed(f, clearSize, `setDeviceMetricsOverride {"width":700,"height":400,"deviceScaleFactor":1,"mobile":false}`)
	view(700, 400)

	// The frontend takes its own back and stays: the next step finds Mason's.
	f = g.open("T1")
	f.phone()
	view(390, 844)
	f.send(`{"id":2,"method":"Emulation.clearDeviceMetricsOverride"}`)
	f.want(`{"id":2,"result":{}}`)
	view(700, 400)

	// Another client's size over the frontend's is the one adopted.
	f.phone()
	g.chrome.views["T1"].other(&fakeMetrics{W: 500, H: 450})
	view(500, 450)
}

// A setViewport the page does not take leaves the frontend's viewport in force:
// the next follow gives it back, and Mason goes on working at it.
func TestDevtoolsKeepsViewportWhenSetViewportFails(t *testing.T) {
	for name, c := range map[string]struct{ followed, late bool }{
		"not taken":                          {true, false},
		"taken once it had failed":           {true, true},
		"never followed, and taken too late": {false, true},
	} {
		t.Run(name, func(t *testing.T) {
			g := newDevtoolsRig(t, "T1")
			g.size()
			f := g.open("T1")
			f.phone()
			if c.followed && !g.d.follow(g.d.page, viewportReadWait) {
				t.Fatal("not followed")
			}
			v := g.chrome.views["T1"]
			v.with(func() { v.stubborn = true })
			shorten(t, &viewportReadWait, 300*time.Millisecond)
			if err := g.d.setOwn(viewport{W: 700, H: 400, Ratio: 1}, viewportReadWait); err == nil {
				t.Fatal("the resize succeeded")
			}
			viewportReadWait = 5 * time.Second
			v.with(func() {
				v.stubborn = false
				if c.late {
					v.hold(v.last)
				}
			})
			g.chrome.forget()
			for range 2 {
				if !g.d.follow(g.d.page, viewportReadWait) {
					t.Fatal("not followed")
				}
				if w, h := g.d.view(); w != 390 || h != 844 {
					t.Errorf("the driver works at %dx%d", w, h)
				}
				g.at("T1", 390, 844)
			}
			for _, call := range g.viewports() {
				if call != "setDeviceMetricsOverride "+phoneMetrics {
					t.Errorf("sent %s", call)
				}
			}
			if m := g.d.devtools.metrics("T1"); m != phoneMetrics {
				t.Errorf("the frontend's viewport on record is %q", m)
			}
			g.closed(f, clearSize, masonsSize)
		})
	}
}

// A viewport a frontend sets while the page is still taking Mason's stays on
// record.
func TestDevtoolsViewportSetDuringSetViewport(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	g.size()
	f := g.open("T1")
	f.phone()
	replaced := g.d.devtools.replacesMetrics("T1")
	f.phone()
	replaced()
	if m := g.d.devtools.metrics("T1"); m != phoneMetrics {
		t.Errorf("the frontend's viewport on record is %q", m)
	}
	g.d.devtools.replacesMetrics("T1")()
	if m := g.d.devtools.metrics("T1"); m != "" {
		t.Errorf("the frontend's viewport is still in force: %s", m)
	}
}

// A screenshot puts back the frontend's viewport while it is in force, as
// the frontend sent it, and Mason's once it is not.
func TestDevtoolsScreenshotKeepsViewport(t *testing.T) {
	const (
		phoneWhole = `setDeviceMetricsOverride {"width":390,"height":3000,"deviceScaleFactor":3,"mobile":true,"screenWidth":390,"screenHeight":844,"dontSetVisibleSize":true}`
		phoneBack  = "setDeviceMetricsOverride " + phoneMetrics
		tabletBack = `setDeviceMetricsOverride {"width":820,"height":1180,"deviceScaleFactor":2,"mobile":true}`
	)
	takeBack := func(g *devtoolsRig, f *frontend) {
		f.send(`{"id":2,"method":"Emulation.clearDeviceMetricsOverride"}`)
		f.want(`{"id":2,"result":{}}`)
	}
	closeIt := func(g *devtoolsRig, f *frontend) {
		_ = f.conn.Close(websocket.StatusNormalClosure, "")
		g.idle()
	}
	for name, c := range map[string]struct {
		popup  bool
		win    pageSize                          // the window's, when not windowOf
		during func(g *devtoolsRig, f *frontend) // while the capture runs
		want   []string
		w, h   int
	}{
		"in force":          {want: []string{phoneBack, phoneWhole, phoneBack}, w: 390, h: 844},
		"in force, a popup": {popup: true, want: []string{phoneBack, phoneWhole, phoneBack}, w: 390, h: 844},
		// The capture puts Mason's back, and so does the resend, which waited.
		"closed meanwhile":              {during: closeIt, want: []string{phoneBack, phoneWhole, clearSize, masonsSize, clearSize, masonsSize}, w: 1024, h: 768},
		"closed meanwhile, a popup":     {popup: true, during: closeIt, want: []string{phoneBack, phoneWhole, clearSize}, w: windowOf.w, h: windowOf.h},
		"taken back meanwhile":          {during: takeBack, want: []string{phoneBack, phoneWhole, clearSize, masonsSize}, w: 1024, h: 768},
		"taken back meanwhile, a popup": {popup: true, during: takeBack, want: []string{phoneBack, phoneWhole, clearSize}, w: windowOf.w, h: windowOf.h},
		// The browser's view tells nothing in a window as wide as the page.
		"taken back meanwhile, unseen": {win: pageSize{390, 3100}, during: takeBack, want: []string{
			phoneBack, strings.Replace(phoneWhole, `,"dontSetVisibleSize":true`, "", 1), clearSize, masonsSize}, w: 1024, h: 768},
		"another meanwhile": {during: func(g *devtoolsRig, f *frontend) {
			f.send(`{"id":2,"method":"Emulation.setDeviceMetricsOverride","params":{"width":820,"height":1180,"deviceScaleFactor":2,"mobile":true}}`)
			f.want(`{"id":2,"result":{}}`)
		}, want: []string{phoneBack, phoneWhole, tabletBack}, w: 820, h: 1180},
	} {
		t.Run(name, func(t *testing.T) {
			g := newDevtoolsRig(t, "T1")
			g.chrome.views["T1"].contentH = 3000
			if c.win != (pageSize{}) {
				g.chrome.views["T1"].win = c.win
			}
			if !c.popup {
				g.size()
			}
			f := g.open("T1")
			f.phone()
			g.chrome.forget()
			if err := g.d.withContentLayout(g.d.page, func() error {
				if c.during != nil {
					c.during(g, f)
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			waitFor(t, func() bool { return len(g.viewports()) >= len(c.want) })
			equal(t, g.viewports(), c.want...)
			g.at("T1", c.w, c.h)
		})
	}
	if m := layoutOf("7"); m != (proto.EmulationSetDeviceMetricsOverride{}) {
		t.Errorf("no metrics: %+v", m)
	}
}

// What the tab holds beside its viewport does not wait for a capture that is
// under way when the frontend closes.
func TestDevtoolsResendBesideCapture(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	g.chrome.views["T1"].contentH = 3000
	g.size()
	ok(t, g.d.SetDeviceEmulation(held(), ""))
	f := g.open("T1")
	f.phone()
	if err := g.d.withContentLayout(g.d.page, func() error {
		g.chrome.forget()
		_ = f.conn.Close(websocket.StatusNormalClosure, "")
		waitFor(t, func() bool { return len(g.from(string(g.d.page.SessionID), methodMedia, methodInsets)) == 2 })
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(g.viewports()) >= 4 })
	g.at("T1", 1024, 768)
}

// A read whose time ends while a resend has the tab still puts the page
// back, once the resend is done.
func TestDevtoolsScreenshotWaitsForTheTab(t *testing.T) {
	g := newDevtoolsRig(t, "T1")
	g.chrome.views["T1"].contentH = 3000
	g.size()
	g.chrome.forget()
	n := g.d.notesOn(g.d.page)
	ctx, cancel := context.WithTimeout(g.d.page.GetContext(), 300*time.Millisecond)
	defer cancel()
	err := g.d.withContentLayout(g.d.page.Context(ctx), func() error {
		if err := n.lock(context.Background()); err != nil {
			return err
		}
		time.AfterFunc(600*time.Millisecond, n.unlock)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	equal(t, g.viewports(), `setDeviceMetricsOverride {"width":390,"height":3000,"deviceScaleFactor":0,"mobile":false}`, masonsSize)

	// Without the lock nothing is sent, and a capture ends all the same.
	shorten(t, &layoutRestoreWait, 500*time.Millisecond)
	if err := n.lock(context.Background()); err != nil {
		t.Fatal(err)
	}
	g.chrome.forget()
	// The capture is first: after another the tab's metrics are not sure, and it
	// ends before it lays anything out.
	for _, tc := range []struct {
		what string
		do   func(page *rod.Page) error
	}{
		{"withContentLayout", func(p *rod.Page) error { return g.d.withContentLayout(p, func() error { return nil }) }},
		{"setOwn", func(*rod.Page) error { return g.d.setOwn(viewport{W: 1, H: 1}, 50*time.Millisecond) }},
		{"clear", func(p *rod.Page) error { return g.d.tabOf(p).clear(p.GetContext(), p) }},
		{"emulateFocus", func(p *rod.Page) error { return g.d.emulateFocus(p) }},
		{"giveTab", func(p *rod.Page) error { return g.d.giveTab(p, settingsOf(held()), true, false) }},
	} {
		short, cancel := context.WithTimeout(g.d.page.GetContext(), 50*time.Millisecond)
		ended := make(chan error, 1)
		go func() { ended <- tc.do(g.d.page.Context(short)) }()
		select {
		case err := <-ended:
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("%s: %v", tc.what, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s did not end", tc.what)
		}
		cancel()
	}
	gone, end := context.WithCancel(g.d.page.GetContext())
	end()
	g.d.clearTab(&emulatedTab{page: g.d.page.Context(gone)}, emulationWrites(settingsOf(held()), tabSettings{}))
	if sent := g.from(string(g.d.page.SessionID), methodMetrics, methodClearMetrics, methodFocus, methodMedia, methodInsets); len(sent) != 0 {
		t.Errorf("sent without the lock: %s", sent)
	}
	n.unlock()
}

// ---- resends beside Mason's steps (U23) ----

// resend runs a resend of target in the background, and waits until it has
// sent what its tab holds.
func (g *devtoolsRig) resend(target string, calls int) chan error {
	g.t.Helper()
	done := make(chan error, 1)
	g.chrome.forget()
	go func() { done <- g.d.resendTab(context.Background(), proto.TargetTargetID(target), true) }()
	g.awaitSent(calls)
	return done
}

// On a page that answers nothing, as with a dialog open, every setting is
// sent all the same, and the resend ends in time.
func TestDevtoolsResendSendsAllAtOnce(t *testing.T) {
	shorten(t, &recordCallWait, time.Second)
	g := newDevtoolsRig(t, "T1")
	g.size()
	e := held()
	e.Timezone, e.Touch = "Asia/Tokyo", &flow.TouchEmulation{Enabled: true, MaxTouchPoints: 1}
	ok(t, g.d.SetDeviceEmulation(e, ""))
	driver := string(g.d.page.SessionID)
	hang := []string{methodMedia, methodInsets, methodMetrics, methodClearMetrics, "Emulation.setTimezoneOverride", "Emulation.setTouchEmulationEnabled"}
	g.chrome.set(func() {
		for _, m := range hang {
			g.chrome.hold[driver+" "+m] = true
		}
	})
	start := time.Now()
	done := g.resend("T1", len(hang))
	equal(t, g.viewports(), clearSize, masonsSize)
	// A step waits for it, no longer than its limit, and its value is last.
	step := make(chan struct{})
	go func() {
		defer close(step)
		ok(t, g.d.Execute(darkStep(true)))
	}()
	select {
	case err := <-done:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("the resend ended with %v", err)
		}
		if took := time.Since(start); took < recordCallWait {
			t.Errorf("the resend took %s", took)
		}
	case <-time.After(recordCallWait + 3*time.Second):
		t.Error("the resend did not end")
	}
	g.chrome.release()
	<-step
	last := g.from(driver, methodMedia)
	if len(last) != 2 || !strings.Contains(last[1], `"dark"`) {
		t.Errorf("media calls: %s", last)
	}
}

// A tab gets its settings back at once while another, a dialog open on it,
// answers neither its network conditions nor its own settings, and while a
// step holds the conditions.
func TestDevtoolsResendWaitsForNoOtherTab(t *testing.T) {
	shorten(t, &recordCallWait, 3*time.Second)
	g := newDevtoolsRig(t, "T1", "T2")
	ok(t, g.d.SetDeviceEmulation(held(), ""))
	ok(t, g.d.setNetworkConditions(&flow.SetNetworkConditionsStep{Offline: true}))
	busy := string(g.d.page.SessionID)
	g.d.page = g.tab("T2")
	ok(t, g.d.SetDeviceEmulation(held(), ""))
	free := string(g.d.page.SessionID)
	g.chrome.set(func() {
		for _, m := range []string{"Network.emulateNetworkConditions", methodMedia, methodInsets} {
			g.chrome.hold[busy+" "+m] = true
		}
	})
	defer g.chrome.release()
	quick := func(what string) {
		t.Helper()
		f := g.open("T2")
		g.chrome.forget()
		start := time.Now()
		_ = f.conn.Close(websocket.StatusNormalClosure, "")
		waitFor(t, func() bool { return len(g.from(free, methodMedia, methodInsets)) == 2 })
		if took := time.Since(start); took > recordCallWait/2 {
			t.Errorf("%s: the settings came back after %s", what, took)
		}
	}
	g.d.emulationMu.Lock()
	quick("a step sets the conditions")
	g.d.emulationMu.Unlock()
	f := g.open("T1")
	g.chrome.forget()
	_ = f.conn.Close(websocket.StatusNormalClosure, "")
	waitFor(t, func() bool { return len(g.from(busy, methodMedia, methodInsets)) == 2 })
	quick("the other tab has a dialog open")
}

// A tab that does not answer, with a dialog open or without, holds up no step
// on another tab once a frontend that changed its viewport has gone, and the
// next follow gives it its viewport.
func TestDevtoolsResendLeavesTheViewportToTheNextFollow(t *testing.T) {
	const other = `{"width":414,"height":896,"deviceScaleFactor":2,"mobile":true,"screenWidth":414,"screenHeight":896}`
	for name, c := range map[string]struct {
		dialog bool
		second bool // another frontend stays, with a viewport of its own
		w, h   int
	}{
		"a dialog":                    {dialog: true, w: 600, h: 500},
		"busy":                        {w: 600, h: 500},
		"a dialog, a second frontend": {dialog: true, second: true, w: 414, h: 896},
		"busy, a second frontend":     {second: true, w: 414, h: 896},
	} {
		t.Run(name, func(t *testing.T) {
			g := newDevtoolsRig(t, "T1", "T2")
			g.size()
			first := g.d.page
			ok(t, g.d.SetDeviceEmulation(held(), ""))
			f := g.open("T1")
			f.phone()
			if c.second {
				f2 := g.open("T1")
				f2.send(`{"id":1,"method":"Emulation.setDeviceMetricsOverride","params":` + other + `}`)
				f2.want(`{"id":1,"result":{}}`)
			}
			driver := string(first.SessionID)
			g.chrome.set(func() {
				for _, m := range []string{methodMedia, methodInsets, methodMetrics, methodClearMetrics} {
					g.chrome.hold[driver+" "+m] = true
				}
			})
			defer g.chrome.release()
			dialog := func(open *core.JavascriptDialogInfo) {
				g.d.dialogs.mu.Lock()
				defer g.d.dialogs.mu.Unlock()
				g.d.dialogs.pageLocked(first).open = open
			}
			if c.dialog {
				dialog(&core.JavascriptDialogInfo{})
			}
			g.chrome.forget()
			_ = f.conn.Close(websocket.StatusNormalClosure, "")
			waitFor(t, func() bool { return len(g.from(driver, methodMedia, methodInsets)) == 2 })

			g.d.page = g.tab("T2")
			start := time.Now()
			ok(t, g.d.Execute(setViewportStep(600, 500, 1, false)))
			if took := time.Since(start); took > viewportReadWait {
				t.Errorf("setViewport on the other tab took %s", took)
			}
			g.at("T2", 600, 500)
			if n := len(g.from(driver, methodMetrics, methodClearMetrics)); c.dialog && n > 0 {
				t.Errorf("%d metrics calls to a page with a dialog open", n)
			}

			// The page answers again.
			dialog(nil)
			g.chrome.release()
			g.d.page = first
			waitFor(t, func() bool { return g.d.follow(first, viewportReadWait) })
			if w, h := g.d.view(); w != c.w || h != c.h {
				t.Errorf("the driver works at %dx%d, want %dx%d", w, h, c.w, c.h)
			}
			g.at("T1", c.w, c.h)
		})
	}
}

func TestDevtoolsResendLeavesOut(t *testing.T) {
	g := newDevtoolsRig(t, "T1", "T2")
	resend := func(target string) []string {
		t.Helper()
		g.chrome.forget()
		if err := g.d.resendTab(context.Background(), proto.TargetTargetID(target), true); err != nil {
			t.Error(err)
		}
		return g.chrome.sent()
	}
	equal(t, resend("T9")) // a tab Mason never touched
	g.d.notesOn(g.d.page)
	equal(t, resend("T1")) // one it set nothing on
	ok(t, g.d.SetDeviceEmulation(held(), ""))
	g.d.emulation.tabs["T1"].unanswered = true
	equal(t, resend("T1"))
	g.d.emulation.tabs["T1"].unanswered = false
	if n := len(resend("T1")); n != 2 {
		t.Errorf("%d calls, want media and insets", n)
	}
	if err := g.d.EndDeviceEmulation(context.Background()); err != nil {
		t.Fatal(err)
	}
	equal(t, resend("T1"))
	// A closed tab: its notes go with the next use of another's.
	g.chrome.emit("", "Target.detachedFromTarget", fmt.Sprintf(`{"sessionId":%q}`, g.d.page.SessionID))
	<-g.d.page.GetContext().Done()
	equal(t, resend("T1"))
	g.d.notesOn(g.tab("T2"))
	if n := len(g.d.emulation.notes); n != 1 {
		t.Errorf("%d tabs have notes, want the open one", n)
	}
}

// switchTab moves the time zone and the locale from a tab a resend runs on.
func TestDevtoolsResendDuringSwitchTab(t *testing.T) {
	shorten(t, &otherTabWait, time.Second)
	g := newDevtoolsRig(t, "T1", "T2", "T3")
	d := g.d
	g.chrome.set(func() {
		g.chrome.answer["Runtime.callFunctionOn"] = `{"result":{"type":"string","value":"en-US,en"}}`
	})
	first, second, third := d.page, g.tab("T2"), g.tab("T3")
	d.tabLabels["second"] = second
	ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{Timezone: "Asia/Tokyo", Locale: "de-DE"}, ""))
	// A third tab that holds a zone too and answers nothing.
	d.emulation.tabs["T3"] = &emulatedTab{page: third, holds: tabSettings{DeviceEmulation: flow.DeviceEmulation{Timezone: "Asia/Tokyo"}}}
	g.chrome.set(func() {
		g.chrome.hold[string(first.SessionID)+" Emulation.setTimezoneOverride"] = true
		g.chrome.hold[string(third.SessionID)+" Emulation.setTimezoneOverride"] = true
	})
	done := g.resend("T1", 3) // the zone, the locale, the languages
	time.AfterFunc(otherTabWait/4, func() {
		g.chrome.set(func() {
			delete(g.chrome.hold, string(first.SessionID)+" Emulation.setTimezoneOverride")
			for _, call := range g.chrome.held {
				if call.SessionID == string(first.SessionID) {
					g.chrome.reply(call)
				}
			}
		})
	})
	start := time.Now()
	ok(t, d.Execute(switchStep("second")))
	if took := time.Since(start); took < otherTabWait || took > 2*otherTabWait {
		t.Errorf("switchTab took %s, want one wait of %s", took, otherTabWait)
	}
	if err := <-done; err != nil {
		t.Error(err)
	}
	last := func(p *rod.Page, method string) string {
		calls := g.from(string(p.SessionID), method)
		if len(calls) == 0 {
			return ""
		}
		return calls[len(calls)-1]
	}
	for page, want := range map[*rod.Page][2]string{
		first:  {`setTimezoneOverride {"timezoneId":""}`, `setLocaleOverride {}`},
		second: {`setTimezoneOverride {"timezoneId":"Asia/Tokyo"}`, `setLocaleOverride {"locale":"de-DE"}`},
	} {
		if got := [2]string{last(page, "Emulation.setTimezoneOverride"), last(page, "Emulation.setLocaleOverride")}; got != want {
			t.Errorf("%s ended with %q, want %q", page.TargetID, got, want)
		}
	}
	if !d.emulation.tabs["T3"].unanswered {
		t.Error("the third tab is not marked")
	}
	oneHolderBut(t, d, "T3")
}

// oneHolderBut is oneHolder without a tab that did not answer.
func oneHolderBut(t *testing.T, d *Driver, id proto.TargetTargetID) {
	t.Helper()
	d.emulation.mu.Lock()
	delete(d.emulation.tabs, id)
	d.emulation.mu.Unlock()
	oneHolder(t, d)
}
