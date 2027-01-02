package cdp

// maestro-d: the network log, fed CDP events through a fake transport.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// recordTransport is a CDP client whose calls a test answers.
type recordTransport struct {
	events chan *rodcdp.Event
	mu     sync.Mutex
	calls  []recordedCall
	weight callLoad
	answer func(ctx context.Context, session, method string, params any) ([]byte, error)
}

type recordedCall struct {
	session, method string
	params          any
}

func (f *recordTransport) Event() <-chan *rodcdp.Event { return f.events }

func (f *recordTransport) Call(ctx context.Context, session, method string, params any) ([]byte, error) {
	f.record(session, method, params)
	return f.reply(ctx, session, method, params)
}

// post records the call at once, in its order, and answers it as Call would.
func (f *recordTransport) post(ctx context.Context, session, method string, params any, then func([]byte, error)) *pendingCall {
	f.record(session, method, params)
	return answerLater(ctx, method, params, then, func() ([]byte, error) { return f.reply(ctx, session, method, params) })
}

func (f *recordTransport) load() *callLoad { return &f.weight }

func (f *recordTransport) record(session, method string, params any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, recordedCall{session, method, params})
}

// answerLater is a posted call that call answers, or the end of ctx.
func answerLater(ctx context.Context, method string, params any, then func([]byte, error), call func() ([]byte, error)) *pendingCall {
	c := newPendingCall(method, params, then)
	go func() {
		data, err := call()
		c.end(data, err, ctx.Err() == nil)
	}()
	return c
}

func (f *recordTransport) reply(ctx context.Context, session, method string, params any) ([]byte, error) {
	f.mu.Lock()
	answer := f.answer
	f.mu.Unlock()
	if answer != nil {
		if data, err := answer(ctx, session, method, params); data != nil || err != nil {
			return data, err
		}
	}
	return []byte(`{}`), nil
}

func (f *recordTransport) count(session, method string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c.method == method && (session == "*" || c.session == session) {
			n++
		}
	}
	return n
}

// logRig is a recorder over a fake transport, with one tab, "T1", whose
// session is "s1". Events are handed to it directly.
type logRig struct {
	t *testing.T
	f *recordTransport
	r *networkRecorder
	l *networkLog

	passes int
	mu     sync.Mutex
	once   sync.Once // hangUp
}

func newLogRig(t *testing.T, cfg NetworkLogConfig, answer func(context.Context, string, string, any) ([]byte, error)) *logRig {
	t.Helper()
	g := &logRig{t: t, f: &recordTransport{events: make(chan *rodcdp.Event), answer: answer}, l: newNetworkLog(cfg)}
	g.r = startRecorder(newRecordingClient(g.f), g.l, nil, func(context.Context) {
		g.mu.Lock()
		g.passes++
		g.mu.Unlock()
	})
	t.Cleanup(func() { g.l.close(); g.r.stop(); g.hangUp() })
	g.attach("", "s1", "T1", "page")
	return g
}

// hangUp ends the browser's connection.
func (g *logRig) hangUp() { g.once.Do(func() { close(g.f.events) }) }

func (g *logRig) emit(session, method, params string) bool {
	return g.r.take(&rodcdp.Event{SessionID: session, Method: method, Params: json.RawMessage(params)})
}

func (g *logRig) attach(parent, session, target, kind string) {
	g.emit(parent, "Target.attachedToTarget",
		fmt.Sprintf(`{"sessionId":%q,"waitingForDebugger":true,"targetInfo":{"targetId":%q,"type":%q}}`, session, target, kind))
}

func (g *logRig) detach(parent, session string) {
	g.emit(parent, "Target.detachedFromTarget", fmt.Sprintf(`{"sessionId":%q}`, session))
}

// send reports a request of frame's document loader; extra is more JSON.
func (g *logRig) send(session, id, url, kind, frame, loader, extra string) {
	g.emit(session, "Network.requestWillBeSent", fmt.Sprintf(
		`{"requestId":%q,"frameId":%q,"loaderId":%q,"type":%q,"timestamp":10,"request":{"url":%q,"method":"GET","headers":{"Accept":"*/*"}}%s}`,
		id, frame, loader, kind, url, extra))
}

func (g *logRig) fetch(id string) {
	g.send("s1", id, "http://x/"+id, "Fetch", "T1", "L1", "")
}

func (g *logRig) respond(session, id string, status int, extra string) {
	g.emit(session, "Network.responseReceived", fmt.Sprintf(
		`{"requestId":%q,"timestamp":10.5,"hasExtraInfo":true,"response":{"url":"","status":%d,"statusText":"S","headers":{"Content-Type":"text/plain"},"mimeType":"text/plain"%s}}`, id, status, extra))
}

func (g *logRig) finish(session, id string) {
	g.emit(session, "Network.loadingFinished", fmt.Sprintf(`{"requestId":%q,"timestamp":11}`, id))
}

func (g *logRig) entries() []netEntry {
	g.t.Helper()
	found, _, _, _ := g.l.snapshot(networkFilter{}, 1<<40)
	return found
}

func (g *logRig) inflight() string {
	g.l.mu.Lock()
	defer g.l.mu.Unlock()
	var ids []string
	for el := g.l.live.Front(); el != nil; el = el.Next() {
		if rec := el.Value.(*netRecord); rec.inflight {
			ids = append(ids, rec.id)
		}
	}
	return strings.Join(ids, " ")
}

func (g *logRig) wantInflight(want string) {
	g.t.Helper()
	if got := g.inflight(); got != want {
		g.t.Errorf("in flight: %q, want %q", got, want)
	}
}

func (g *logRig) await(what string, ok func() bool) {
	g.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			g.t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func types(entries []netEntry) string {
	var out []string
	for _, e := range entries {
		t := e.Type
		if e.Event != "" {
			t = e.Event
		}
		out = append(out, t)
	}
	return strings.Join(out, " ")
}

// R1
func TestNetworkLogRing(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{MaxEntries: 4}, nil)
	g.attach("", "s2", "T2", "page")
	g.fetch("a")
	g.send("s2", "b", "http://x/b", "Fetch", "T2", "L2", "")
	got := g.entries()
	if len(got) != 2 || got[0].Seq != 1 || got[0].Tab != 1 || got[1].Seq != 2 || got[1].Tab != 2 {
		t.Fatalf("two tabs: %+v", got)
	}
	for i := range 5 {
		g.fetch(fmt.Sprint("c", i))
	}
	_, next, dropped, _ := g.l.snapshot(networkFilter{}, 1<<40)
	if got = g.entries(); len(got) != 4 || got[0].Seq != 4 || next != 8 || dropped != 3 {
		t.Fatalf("after the cap: %d entries from %d, next %d, dropped %d", len(got), got[0].Seq, next, dropped)
	}
	if _, _, dropped, _ = g.l.snapshot(networkFilter{since: 3}, 1<<40); dropped != 1 {
		t.Errorf("dropped since 3 = %d, want 1", dropped)
	}
	if next := g.l.clear(); next != 8 || g.l.bytes != 0 {
		t.Errorf("clear: next %d, %d bytes left", next, g.l.bytes)
	}
	if read, _, dropped, _ := g.l.snapshot(networkFilter{}, 1<<40); len(read) != 0 || dropped != 0 {
		t.Errorf("after clear: %d entries, dropped %d", len(read), dropped)
	}
	g.fetch("d")
	if got = g.entries(); len(got) != 1 || got[0].Seq != 8 {
		t.Errorf("seq after clear: %+v", got)
	}
}

func TestNetworkLogRingBytes(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{MaxBytes: 5000}, nil)
	for i := range 40 {
		g.fetch(fmt.Sprint("a", i))
	}
	full := len(g.entries())
	if full < 5 || g.l.bytes > 5000 {
		t.Fatalf("%d entries, %d bytes", full, g.l.bytes)
	}
	// Headers that arrive later drop the oldest with no append.
	g.emit("s1", "Network.requestWillBeSentExtraInfo", fmt.Sprintf(`{"requestId":"a39","headers":{"Cookie":%q}}`, strings.Repeat("c", 2000)))
	after := g.entries()
	if len(after) >= full || after[len(after)-1].RequestID != "a39" || g.l.bytes > 5000 {
		t.Fatalf("after late headers: %d of %d entries, %d bytes", len(after), full, g.l.bytes)
	}
	// So does a body; the entry that grew goes too when it is the oldest.
	g.respond("s1", "a39", 200, "")
	e := g.l.records["a39"].hop().response
	g.l.setBody(e, strings.Repeat("b", 6000), false, "")
	if got := g.entries(); len(got) != 0 || g.l.bytes != 0 {
		t.Fatalf("after a body over the whole ring: %d entries, %d bytes", len(got), g.l.bytes)
	}
	// A change to an entry the ring let go of is not counted.
	g.l.setBody(e, "again", false, "")
	if g.l.bytes != 0 {
		t.Errorf("a dropped entry was counted: %d bytes", g.l.bytes)
	}
}

const redirect = `,"redirectHasExtraInfo":true,"redirectResponse":{"url":"http://x/a","status":302,"statusText":"Found","headers":{"Location":"/b"},"mimeType":""}`

// R2, and P32's rule that a hop is finished when it is recorded.
func TestNetworkLogRedirect(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	g.send("s1", "r", "http://x/a", "Document", "T1", "r", "")
	g.l.mark("r", "http://x/a", false, true, false)
	g.send("s1", "r", "http://x/b", "Document", "T1", "r", redirect)
	g.wantInflight("r")
	g.respond("s1", "r", 200, `,"timing":{"dnsStart":-1,"dnsEnd":-1,"connectStart":1,"connectEnd":3,"sslStart":-1,"sslEnd":-1,"sendEnd":4,"receiveHeadersEnd":9.5}`)
	g.finish("s1", "r")
	got := g.entries()
	if types(got) != "request response request response" {
		t.Fatalf("entries: %s", types(got))
	}
	for i, want := range []struct {
		url    string
		status int
		mocked bool
	}{{"http://x/a", 0, true}, {"http://x/a", 302, true}, {"http://x/b", 0, false}, {"http://x/b", 200, false}} {
		e := got[i]
		if e.RequestID != "r" || e.URL != want.url || e.Status != want.status || e.Mocked != want.mocked {
			t.Errorf("entry %d: %+v, want %+v", i, e, want)
		}
	}
	if !*got[1].Finished || got[1].Timing.FinishedMs == nil {
		t.Error("the redirect's answer is not finished")
	}
	last := got[3]
	if tm := last.Timing; !*last.Finished || tm.ResponseMs != 500 || *tm.FinishedMs != 1000 || tm.DNSMs != nil || *tm.ConnectMs != 2 || *tm.WaitMs != 5.5 {
		t.Errorf("timing: %+v", last.Timing)
	}
	g.wantInflight("")
	// A redirect of a request the log no longer follows is nothing.
	g.send("s1", "gone", "http://x/b", "Document", "T1", "r", redirect)
	if n := len(g.entries()); n != 4 {
		t.Errorf("%d entries after an unknown redirect", n)
	}
}

// A busy page's thread gets to a response after it ended: here 0.5 s after
// the request, where it was answered at 0.2 s and ended at 0.3 s.
func TestNetworkLogTimingOfABusyPage(t *testing.T) {
	for name, c := range map[string]struct {
		timing             string
		response, finished float64
	}{
		"network times":            {`,"timing":{"requestTime":10.1,"receiveHeadersEnd":100}`, 200, 300},
		"no network times":         {"", 300, 300},
		"no headers time":          {`,"timing":{"requestTime":10.1,"receiveHeadersEnd":-1}`, 300, 300},
		"times of a stored answer": {`,"timing":{"requestTime":4,"receiveHeadersEnd":100}`, 300, 300},
	} {
		t.Run(name, func(t *testing.T) {
			g := newLogRig(t, NetworkLogConfig{}, nil)
			g.fetch("r")
			g.respond("s1", "r", 200, c.timing)
			g.emit("s1", "Network.loadingFinished", `{"requestId":"r","timestamp":10.3}`)
			tm := g.entries()[1].Timing
			if tm.ResponseMs != c.response || *tm.FinishedMs != c.finished {
				t.Errorf("response at %v ms, finished at %v ms, want %v and %v", tm.ResponseMs, *tm.FinishedMs, c.response, c.finished)
			}
		})
	}
}

// R3
func TestNetworkLogExtraInfo(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	extra := func(kind, id, header, value string) {
		g.emit("s1", "Network."+kind+"ExtraInfo", fmt.Sprintf(`{"requestId":%q,"headers":{%q:%q,"accept":"other"}}`, id, header, value))
	}
	extra("requestWillBeSent", "r", "Cookie", "one") // before the request
	g.send("s1", "r", "http://x/a", "Document", "T1", "r", "")
	extra("responseReceived", "r", "Set-Cookie", "one") // before its response
	extra("requestWillBeSent", "r", "Cookie", "two")    // the next hop's, before it
	g.send("s1", "r", "http://x/b", "Document", "T1", "r", redirect)
	g.respond("s1", "r", 200, "")
	extra("responseReceived", "r", "Set-Cookie", "two") // after
	got := g.entries()
	for i, want := range []string{"one", "one", "two", "two"} {
		header := "Cookie"
		if i%2 == 1 {
			header = "Set-Cookie"
		}
		if got[i].Headers[header] != want {
			t.Errorf("entry %d: %s = %q, want %q", i, header, got[i].Headers[header], want)
		}
	}
	if h := got[0].Headers; h["Accept"] != "*/*" || h["accept"] != "" {
		t.Errorf("a header the request has was added again: %v", h)
	}
	if len(g.l.waiting) != 0 {
		t.Errorf("%d still waiting", len(g.l.waiting))
	}
	// A hop that will have none does not take the next one's.
	g.send("s1", "c", "http://x/a", "Fetch", "T1", "L1", "")
	g.send("s1", "c", "http://x/b", "Fetch", "T1", "L1", strings.Replace(redirect, "true", "false", 1))
	extra("requestWillBeSent", "c", "Cookie", "second")
	got = g.entries()
	if got[4].Headers["Cookie"] != "" || got[6].Headers["Cookie"] != "second" {
		t.Errorf("a cached hop took the next one's headers: %v / %v", got[4].Headers, got[6].Headers)
	}
	for i := range 300 {
		extra("requestWillBeSent", fmt.Sprint("w", i), "Cookie", "x")
		g.l.mark(fmt.Sprint("m", i), "http://x/", false, true, false)
	}
	if n := len(g.l.waiting); n != maxWaiting {
		t.Errorf("%d waiting, want %d", n, maxWaiting)
	}
}

// R4
func TestNetworkLogCuts(t *testing.T) {
	for _, c := range []struct {
		in     string
		limit  int
		base64 bool
		want   string
		cut    bool
	}{
		{"abc", 3, false, "abc", false},
		{"abcd", 3, false, "abc", true},
		{"aéé", 4, false, "aé", true},
		{"QUJDREVG", 7, true, "QUJD", true},
	} {
		if got, cut := cutText(c.in, c.limit, c.base64); got != c.want || cut != c.cut {
			t.Errorf("cutText(%q, %d, %v) = %q, %v", c.in, c.limit, c.base64, got, cut)
		}
	}
	long := strings.Repeat("x", 100)
	if cut, _ := cutText(long, 50, false); unsafe.StringData(cut) == unsafe.StringData(long) {
		t.Error("a cut value shares its original's memory")
	}

	g := newLogRig(t, NetworkLogConfig{}, nil)
	body := strings.Repeat("p", DefaultNetworkLogPayload+1)
	g.emit("s1", "Network.requestWillBeSent", fmt.Sprintf(`{"requestId":"p","type":"Fetch","request":{"url":"http://x/","method":"POST","headers":{},"hasPostData":true,"postData":%q}}`, body))
	g.emit("s1", "Network.requestWillBeSent", `{"requestId":"q","type":"Fetch","request":{"url":"http://x/","method":"POST","headers":{},"hasPostData":true}}`)
	got := g.entries()
	if !got[0].PostDataTruncated || len(*got[0].PostData) != DefaultNetworkLogPayload {
		t.Errorf("postData: %d bytes, truncated %v", len(*got[0].PostData), got[0].PostDataTruncated)
	}
	if !got[1].PostDataTruncated || got[1].PostData != nil {
		t.Errorf("a body Chrome left out: %+v", got[1])
	}
	g.emit("s1", "Network.webSocketCreated", `{"requestId":"ws","url":"ws://x/"}`)
	frame := []byte(`{"requestId":"ws","response":{"opcode":1,"payloadData":"` + strings.Repeat("f", 1<<20) + `"}}`)
	g.r.take(&rodcdp.Event{SessionID: "s1", Method: "Network.webSocketFrameReceived", Params: frame})
	for range 499 { // decoded already: the race detector makes 500 MB of JSON slow
		g.l.socketEvent(&cdpNetworkEvent{RequestID: "ws", Response: &cdpResponse{Opcode: 1, PayloadData: strings.Repeat("f", 1<<20)}}, "frameReceived")
	}
	if heap := heapInUse(); heap > 64<<20 {
		t.Errorf("500 cut frames leave %d MB of heap", heap>>20)
	}
	if got := g.entries(); !got[len(got)-1].PayloadTruncated {
		t.Error("a cut payload is not marked")
	}
}

func heapInUse() uint64 {
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.HeapAlloc
}

// R5
func TestNetworkLogWebSocket(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	ws := func(event, rest string) { g.emit("s1", "Network.webSocket"+event, `{"requestId":"ws"`+rest+`}`) }
	ws("Created", `,"url":"ws://x/room"`)
	ws("HandshakeResponseReceived", `,"response":{"status":101,"statusText":"Switching Protocols","headers":{"Upgrade":"websocket"}}`)
	g.emit("s1", "Network.responseReceivedExtraInfo", `{"requestId":"ws","headers":{"Set-Cookie":"s"}}`)
	ws("FrameSent", `,"response":{"opcode":1,"payloadData":"hi"}`)
	ws("FrameReceived", `,"response":{"opcode":2,"payloadData":"QUJD"}`)
	ws("FrameError", `,"errorMessage":"bad"`)
	g.wantInflight("")
	ws("Closed", "")
	got := g.entries()
	if types(got) != "created handshake frameSent frameReceived error closed" {
		t.Fatalf("events: %s", types(got))
	}
	for _, e := range got {
		if e.Type != "webSocket" || e.URL != "ws://x/room" || e.Tab != 1 || e.Source != "page" {
			t.Errorf("%+v", e)
		}
	}
	if h := got[1]; h.Status != 101 || h.Headers["Upgrade"] != "websocket" || h.Headers["Set-Cookie"] != "s" {
		t.Errorf("handshake: %+v", h)
	}
	if *got[2].Opcode != 1 || *got[2].Payload != "hi" || *got[3].Opcode != 2 || *got[3].Payload != "QUJD" || got[4].ErrorText != "bad" {
		t.Errorf("frames: %+v", got[2:5])
	}
	ws("FrameSent", `,"response":{"opcode":1,"payloadData":"late"}`)
	if n := len(g.entries()); n != 7 {
		t.Errorf("a late frame while its entries are kept: %d entries", n)
	}
	g.l.clear()
	if len(g.l.records) != 0 {
		t.Error("a closed socket's record outlives its entries")
	}
}

// R6
func TestNetworkLogMarks(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	g.l.mark("early", "http://x/early", false, true, false)
	g.fetch("early")
	g.respond("s1", "early", 200, "")
	g.fetch("late")
	g.l.mark("late", "http://x/late", false, false, true)
	g.emit("s1", "Network.loadingFailed", `{"requestId":"late","errorText":"net::ERR_BLOCKED_BY_CLIENT","blockedReason":"inspector"}`)
	got := g.entries()
	if types(got) != "request response request failed" || !got[0].Mocked || !got[1].Mocked || !got[2].Blocked || !got[3].Blocked {
		t.Fatalf("marks: %+v", got)
	}
	if e := got[3]; e.ErrorText != "net::ERR_BLOCKED_BY_CLIENT" || e.BlockedReason != "inspector" || *e.Canceled {
		t.Errorf("failed: %+v", e)
	}
	// The next hop is paused under the same id before its event.
	g.send("s1", "r", "http://x/a", "Fetch", "T1", "L1", "")
	g.l.mark("r", "http://x/b", false, true, false)
	g.send("s1", "r", "http://x/b", "Fetch", "T1", "L1", redirect)
	got = g.entries()[4:]
	if got[0].Mocked || got[1].Mocked || !got[2].Mocked {
		t.Errorf("a redirect's mark: %+v", got)
	}
	// A URL that redirects to itself: the pause of the second hop comes before
	// its event, or after.
	const itself = `,"redirectHasExtraInfo":false,"redirectResponse":{"url":"http://x/me","status":302,"headers":{}}`
	for i, early := range []bool{true, false} {
		id := fmt.Sprint("me", i)
		g.l.clear()
		g.send("s1", id, "http://x/me", "Fetch", "T1", "L1", "")
		if early {
			g.l.mark(id, "http://x/me", true, true, false)
		}
		g.send("s1", id, "http://x/me", "Fetch", "T1", "L1", itself)
		if !early {
			g.l.mark(id, "http://x/me", true, true, false)
		}
		if got = g.entries(); len(got) != 3 || got[0].Mocked || got[1].Mocked || !got[2].Mocked {
			t.Errorf("a redirect to itself, marked early %t: %+v", early, got)
		}
	}
	var none *networkLog
	none.mark("x", "y", false, true, false)
	none.label("T", "x")
	none.close()
}

func (g *logRig) navigated(session, frame, parent, loader string) {
	g.emit(session, "Page.frameNavigated", fmt.Sprintf(`{"frame":{"id":%q,"parentId":%q,"loaderId":%q}}`, frame, parent, loader))
}

// R7
func TestNetworkLogInflight(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	g.navigated("s1", "T1", "", "L1")
	g.fetch("a")
	g.fetch("b")
	g.wantInflight("a b")
	g.finish("s1", "a")
	g.emit("s1", "Network.loadingFailed", `{"requestId":"b","errorText":"x"}`)
	g.wantInflight("")
	g.fetch("stream")
	g.emit("s1", "Network.responseReceived", `{"requestId":"stream","response":{"status":200,"headers":{},"mimeType":"text/event-stream"}}`)
	g.send("s1", "es", "http://x/", "EventSource", "T1", "L1", "")
	g.send("s1", "data", "data:text/plain,x", "Fetch", "T1", "L1", "")
	g.wantInflight("")
	g.attach("s1", "w1", "W1", "worker")
	g.send("w1", "work", "http://x/", "Fetch", "", "", "")
	g.wantInflight("work")
	g.detach("s1", "w1")
	g.wantInflight("")

	// The main frame and two under it, one nested and in its own session.
	g.emit("s1", "Page.frameAttached", `{"frameId":"F1","parentFrameId":"T1"}`)
	g.navigated("s1", "F1", "T1", "LF1")
	g.emit("s1", "Page.frameAttached", `{"frameId":"F2","parentFrameId":"F1"}`)
	g.attach("s1", "s1f", "F2", "iframe")
	g.emit("s1", "Page.frameDetached", `{"frameId":"F2","reason":"swap"}`)
	g.emit("s1", "Page.frameAttached", `{"frameId":"F3","parentFrameId":"T1"}`)
	g.send("s1", "top", "http://x/", "Fetch", "T1", "L1", "")
	g.send("s1", "in1", "http://x/", "Fetch", "F1", "LF1", "")
	g.send("s1f", "in2", "http://x/", "Fetch", "F2", "LF2", "")
	g.send("s1", "in3", "http://x/", "Fetch", "F3", "LF3", "")
	g.send("s1", "N1", "http://x/", "Document", "F1", "N1", "") // F1's next document
	g.send("s1", "N2", "http://x/", "Document", "F1", "N2", "") // and one after it
	g.wantInflight("top in1 in2 in3 N1 N2")
	before := len(g.entries())
	g.navigated("s1", "F1", "T1", "N1")
	g.wantInflight("top in3 N1 N2")
	if n := len(g.entries()); n != before {
		t.Errorf("a replaced document recorded %d entries", n-before)
	}
	g.respond("s1", "in1", 200, "")
	g.send("s1", "in1", "http://x/again", "Fetch", "F1", "LF1", redirect)
	if got := g.entries(); len(got) != before+3 {
		t.Errorf("a late answer is not recorded: %d entries more", len(got)-before)
	}
	g.wantInflight("top in3 N1 N2")
	g.emit("s1", "Network.loadingFailed", `{"requestId":"in3","errorText":"net::ERR_ABORTED","canceled":true}`) // as Chrome does
	g.emit("s1", "Page.frameDetached", `{"frameId":"F3","reason":"remove"}`)
	if g.l.frames["F3"] != nil {
		t.Error("a removed frame is kept")
	}
	// A frame never announced goes with its session's main document.
	g.send("s1", "lost", "http://x/", "Fetch", "F9", "L9", "")
	g.navigated("s1", "T1", "", "L2")
	g.wantInflight("")
}

// R7: Chrome names no end for the document of a frame that is removed while
// it loads, nor for the script of a worker terminated before it is in.
func TestNetworkLogInflightRemoved(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	g.navigated("s1", "T1", "", "L1")
	g.fetch("top")

	// F1 holds F2, which has a session of its own; F3 is beside them.
	g.emit("s1", "Page.frameAttached", `{"frameId":"F1","parentFrameId":"T1"}`)
	g.send("s1", "D1", "http://x/", "Document", "F1", "D1", "")
	g.respond("s1", "D1", 200, "")
	g.navigated("s1", "F1", "T1", "D1")
	g.emit("s1", "Page.frameAttached", `{"frameId":"F2","parentFrameId":"F1"}`)
	g.send("s1", "D2", "http://y/", "Document", "F2", "D2", "")
	g.attach("s1", "s1f", "F2", "iframe")
	g.navigated("s1f", "F2", "", "D2")
	g.emit("s1", "Page.frameDetached", `{"frameId":"F2","reason":"swap"}`)
	g.emit("s1", "Page.frameAttached", `{"frameId":"F3","parentFrameId":"T1"}`)
	g.send("s1", "D3", "http://x/", "Document", "F3", "D3", "")
	g.wantInflight("top D1 D2 D3")
	before := len(g.entries())
	g.emit("s1", "Page.frameDetached", `{"frameId":"F1","reason":"remove"}`)
	g.wantInflight("top D3")
	if n := len(g.entries()); n != before {
		t.Errorf("a removed frame recorded %d entries", n-before)
	}
	// Its session ended first, and took the frame's record.
	g.attach("s1", "s3", "F3", "iframe")
	g.detach("s1", "s3")
	g.wantInflight("top D3")
	g.emit("s1", "Page.frameDetached", `{"frameId":"F3","reason":"remove"}`)
	g.wantInflight("top")

	// A worker that never got a session, beside one that goes on.
	g.send("s1", "W1", "http://x/w.js", "Script", "T1", "", "")
	g.send("s1", "W2", "http://x/w.js", "Script", "T1", "", "")
	g.wantInflight("top W1 W2")
	if g.emit("", "Target.targetDestroyed", `{"targetId":"W1"}`) {
		t.Error("the end of a target was kept from go-rod")
	}
	g.wantInflight("top W2")
	// One whose script had begun to come in.
	g.attach("s1", "w2", "W2", "worker")
	g.respond("w2", "W2", 200, "")
	g.detach("s1", "w2")
	g.emit("", "Target.targetDestroyed", `{"targetId":"W2"}`)
	g.emit("", "Target.targetDestroyed", `{"targetId":"unknown"}`)
	g.wantInflight("top")
}

func TestNetworkLogFrameMap(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{MaxEntries: 10}, nil)
	for n := range 1000 {
		g.navigated("s1", "T1", "", fmt.Sprint("L", n))
		parent := "T1"
		for i := range 10 {
			id := fmt.Sprintf("F%d-%d", n, i)
			g.emit("s1", "Page.frameAttached", fmt.Sprintf(`{"frameId":%q,"parentFrameId":%q}`, id, parent))
			if i%3 == 0 {
				parent = id
			}
		}
	}
	if n := len(g.l.frames); n != 11 {
		t.Errorf("%d frames kept, want 11", n)
	}
	// A frame's own session ends: those under it move up.
	g.attach("s1", "s1f", "F999-0", "iframe")
	g.detach("s1", "s1f")
	if f := g.l.frames["F999-1"]; f == nil || f.parent == nil || f.parent.id != "T1" {
		t.Errorf("a frame under an ended session: %+v", f)
	}
	g.detach("", "s1")
	if n := len(g.l.frames); n != 0 {
		t.Errorf("%d frames left after the tab", n)
	}
	// Malformed parents make no loop.
	g.attach("", "s3", "T3", "page")
	g.emit("s3", "Page.frameAttached", `{"frameId":"A","parentFrameId":"B"}`)
	g.emit("s3", "Page.frameAttached", `{"frameId":"B","parentFrameId":"A"}`)
	g.navigated("s3", "B", "", "L")
}

func TestNetworkLogSmallRingKeepsFollowing(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{MaxEntries: 20}, nil)
	g.emit("s1", "Network.webSocketCreated", `{"requestId":"ws","url":"ws://x/room"}`)
	g.fetch("slow")
	for i := range 30 {
		g.fetch(fmt.Sprint("a", i))
	}
	for i := range 30 {
		g.finish("s1", fmt.Sprint("a", i))
	}
	g.wantInflight("slow")
	g.respond("s1", "slow", 200, "")
	g.emit("s1", "Network.webSocketFrameReceived", `{"requestId":"ws","response":{"opcode":1,"payloadData":"x"}}`)
	got := g.entries()
	if e := got[len(got)-2]; e.Type != "response" || e.URL != "http://x/slow" || e.Method != "GET" {
		t.Errorf("the slow request's answer: %+v", e)
	}
	if e := got[len(got)-1]; e.Event != "frameReceived" || e.URL != "ws://x/room" {
		t.Errorf("the socket's frame: %+v", e)
	}
	g.emit("s1", "Network.webSocketClosed", `{"requestId":"ws"}`)
	g.l.clear()
	if g.l.records["ws"] != nil {
		t.Error("a closed socket is still followed")
	}
}

// R8, R9 and the sessions the recorder leaves alone.
func TestNetworkRecorderSessions(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{Bodies: true}, func(_ context.Context, s, method string, _ any) ([]byte, error) {
		if s == "bad" && method != "Runtime.runIfWaitingForDebugger" {
			return nil, errors.New("refused")
		}
		return nil, nil
	})
	resumed := func(s string) func() bool {
		return func() bool { return g.f.count(s, "Runtime.runIfWaitingForDebugger") == 1 }
	}
	g.await("the first tab", resumed("s1"))
	g.attach("", "again", "T1", "page")
	g.await("the second session of a tab", resumed("again"))
	if g.f.count("again", "Network.enable") != 0 {
		t.Error("a second session is recorded")
	}
	if g.emit("again", "Network.loadingFinished", `{}`) {
		t.Error("an event of a session that is not recorded was taken")
	}
	g.attach("", "bad", "T2", "page")
	g.await("a tab whose set-up failed", resumed("bad"))
	// A session go-rod opened itself on a frame is not the recorder's.
	g.emit("", "Target.attachedToTarget", `{"sessionId":"rod","targetInfo":{"targetId":"F","type":"iframe"}}`)
	if g.r.sessions["rod"] != nil {
		t.Error("a session of go-rod's is recorded")
	}
	g.emit("", "Target.targetCreated", `{}`)
	// A frame under a tab, a worker under it, and a shared worker.
	g.attach("s1", "f", "F1", "iframe")
	g.attach("f", "w", "W1", "worker")
	g.attach("", "sw", "S1", "shared_worker")
	for _, id := range []string{"f", "w", "sw"} {
		g.await(id, resumed(id))
	}
	if g.f.count("w", "Page.enable") != 0 || g.f.count("f", "Page.enable") != 1 {
		t.Error("Page.enable went to a worker, or not to a frame")
	}
	for id, want := range map[string]string{"f": "iframe", "w": "worker", "sw": "shared_worker"} {
		g.send(id, "r"+id, "http://x/"+id, "Fetch", "", "", "")
		got := g.entries()
		if e := got[len(got)-1]; e.Source != want || (e.Tab == 1) == (id == "sw") {
			t.Errorf("%s: source %q, tab %d", id, e.Source, e.Tab)
		}
	}
	// Bad params cost the event only.
	for _, m := range []string{"Network.requestWillBeSent", "Page.frameAttached", "Target.attachedToTarget"} {
		if !g.emit("s1", m, `[]`) {
			t.Errorf("%s with bad params was passed on", m)
		}
	}
	g.emit("s1", "Network.dataReceived", `not even JSON`)
	// The tab takes all under it with it, and asks for one pass.
	g.detach("", "s1")
	if len(g.r.sessions) != 2 || g.r.shared != bodyShareTab+bodyShareOther {
		t.Errorf("after the tab: %d sessions, %d MB of bodies", len(g.r.sessions), g.r.shared>>20)
	}
	g.await("a pass", func() bool { g.mu.Lock(); defer g.mu.Unlock(); return g.passes >= 1 })
}

// Chrome may still attach after auto-attach timed out: the recorder then
// records nothing, and lets each target run.
func TestNetworkRecorderWithoutAutoAttach(t *testing.T) {
	f := &recordTransport{events: make(chan *rodcdp.Event), answer: func(_ context.Context, _, method string, _ any) ([]byte, error) {
		if method == "Target.setAutoAttach" {
			return nil, context.DeadlineExceeded
		}
		return nil, nil
	}}
	c := newRecordingClient(f)
	r := startRecorder(c, newNetworkLog(NetworkLogConfig{}), nil, func(context.Context) {})
	defer r.stop()
	f.events <- &rodcdp.Event{Method: "Target.attachedToTarget", Params: json.RawMessage(`{"sessionId":"late","waitingForDebugger":true,"targetInfo":{"targetId":"T","type":"page"}}`)}
	if e := <-c.Event(); e.Method != "Target.attachedToTarget" {
		t.Errorf("go-rod got %s", e.Method)
	}
	awaitNetwork(t, func() bool { return f.count("late", "Runtime.runIfWaitingForDebugger") == 1 })
	if n := f.count("late", "Network.enable"); n != 0 {
		t.Error("the recorder records after it failed to start")
	}
	close(f.events)
	if _, open := <-c.Event(); open {
		t.Error("the client's events do not end with the real one's")
	}
	(*networkRecorder)(nil).stop()
}

// R12's passes: ends that come together share one, a dedicated worker's asks
// for none, and the steps that change the conditions win.
func TestNetworkRecorderPasses(t *testing.T) {
	d, f := fakeNetworkDriver(t)
	block := make(chan struct{})
	entered := make(chan struct{}, 100)
	d.netlog = newNetworkLog(NetworkLogConfig{})
	d.recorder = startRecorder(&recordingClient{postingClient: f}, d.netlog, nil, d.reapplyNetworkConditions)
	defer d.recorder.stop()
	d.recorder.conditions <- struct{}{} // no hold: nothing is sent
	offline := proto.NetworkEmulateNetworkConditions{Offline: true, DownloadThroughput: -1, UploadThroughput: -1}
	apply := func(c proto.NetworkEmulateNetworkConditions) {
		d.emulationMu.Lock()
		defer d.emulationMu.Unlock()
		d.networkMu.Lock()
		defer d.networkMu.Unlock()
		if err := d.applyNetworkConditions(d.page, c); err != nil {
			t.Error(err)
		}
	}
	apply(offline)
	const method = "Network.emulateNetworkConditions"
	if n := f.count(method); n != 1 {
		t.Fatalf("%d calls to set the conditions", n)
	}
	f.mu.Lock()
	f.hook = func(m string) {
		if m == method {
			entered <- struct{}{}
			<-block
		}
	}
	f.mu.Unlock()
	end := func(kind string) {
		s := &netSession{id: "x", target: "x", kind: kind}
		s.ctx, s.cancel = context.WithCancel(context.Background())
		d.recorder.detached(s)
	}
	end(sourceWorker)
	for range 10 {
		end(sourceIframe)
	}
	<-entered
	// A mocked request does not wait for the pass.
	d.fetch = startInterceptor(&recordingClient{postingClient: f}, d.netlog)
	if err := d.fetch.mock(context.Background(), "s", &networkMock{pattern: "/m"}); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		d.fetch.take(&rodcdp.Event{SessionID: "s", Method: "Fetch.requestPaused", Params: []byte(`{"requestId":"1","networkId":"n","request":{"url":"http://x/m"}}`)})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("a mocked request waited for the pass")
	}
	// clearNetworkMocks waits, and its reset is the last call sent.
	cleared := make(chan struct{})
	go func() { d.clearNetworkMocks(); close(cleared) }()
	close(block)
	<-cleared
	awaitNetwork(t, func() bool {
		d.emulationMu.Lock()
		defer d.emulationMu.Unlock()
		return len(d.recorder.conditions) == 0
	})
	if n := f.count(method); n < 3 || n > 4 {
		t.Errorf("%d calls for 10 ends, one set and one reset; want 3 or 4", n)
	}
	after := f.count(method)
	d.reapplyNetworkConditions(context.Background())
	if n := f.count(method); n != after {
		t.Error("a pass applied conditions that were reset")
	}
}

// R13's rules that need no browser: refusals, limits and ends.
func TestNetworkLogBodies(t *testing.T) {
	release := make(chan struct{})
	g := newLogRig(t, NetworkLogConfig{Bodies: true, MaxBodyBytes: 1024}, func(ctx context.Context, s, method string, params any) ([]byte, error) {
		if method != "Network.getResponseBody" {
			return nil, nil
		}
		switch id := params.(map[string]any)["requestId"].(string); {
		case strings.HasPrefix(id, "hang"):
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-release:
				return []byte(`{"body":"released"}`), nil
			}
		case id == "evicted":
			return nil, &rodcdp.Error{Code: -32000, Message: "evicted"}
		case id == "garbled":
			return []byte(`[]`), nil
		case id == "big":
			return []byte(fmt.Sprintf(`{"body":%q}`, strings.Repeat("b", 2000))), nil
		}
		return []byte(`{"body":"QUJD","base64Encoded":true}`), nil
	})
	end := func(session, id, kind string) *netEntry {
		g.send(session, id, "http://x/"+id, kind, "T1", "L1", "")
		g.respond(session, id, 200, "")
		g.l.mu.Lock()
		e := g.l.records[id].hop().response
		g.l.mu.Unlock()
		g.finish(session, id)
		return e
	}
	settled := func(e *netEntry) netEntry {
		t.Helper()
		var got netEntry
		g.await("the body of "+e.RequestID, func() bool {
			g.l.mu.Lock()
			defer g.l.mu.Unlock()
			got = *e
			return e.Body != nil || e.BodyError != ""
		})
		return got
	}
	if e := settled(end("s1", "ok", "XHR")); *e.Body != "QUJD" || !e.BodyBase64 || e.BodyTruncated {
		t.Errorf("a body: %+v", e)
	}
	if e := settled(end("s1", "big", "Document")); len(*e.Body) != 1024 || !e.BodyTruncated {
		t.Errorf("a long body: %d bytes, truncated %v", len(*e.Body), e.BodyTruncated)
	}
	for _, id := range []string{"evicted", "garbled"} {
		if e := settled(end("s1", id, "Fetch")); e.Body != nil || !strings.Contains(e.BodyError, "did not keep") {
			t.Errorf("%s: %+v", id, e)
		}
	}
	end("s1", "img", "Image")
	if n := g.f.count("*", "Network.getResponseBody"); n != 4 {
		t.Errorf("%d bodies read, want 4", n)
	}
	// A worker that ends takes its reads with it, running and queued.
	g.attach("s1", "w", "W", "worker")
	var hung []*netEntry
	for i := range 10 {
		hung = append(hung, end("w", fmt.Sprint("hang", i), "Fetch"))
	}
	g.detach("s1", "w")
	for _, e := range hung {
		if got := settled(e); !strings.Contains(got.BodyError, "ended first") {
			t.Errorf("a read of an ended worker: %q", got.BodyError)
		}
	}
	settled(end("s1", "after", "Fetch"))
	// Past the queue's limit a response gets an error, not a read.
	g.attach("s1", "w2", "W2", "worker")
	refused := 0
	for i := range maxBodyReadQueue + 20 {
		e := end("w2", fmt.Sprint("hangq", i), "Fetch")
		g.l.mu.Lock()
		if strings.Contains(e.BodyError, "too many") {
			refused++
		}
		g.l.mu.Unlock()
	}
	if refused < 10 {
		t.Errorf("%d refused past the queue's limit", refused)
	}
	close(release)
	g.await("the queue to empty", func() bool {
		g.r.bodies.mu.Lock()
		defer g.r.bodies.mu.Unlock()
		return len(g.r.bodies.queue) == 0
	})
	// Four tabs fill the budget; the next has no share until one closes.
	for i := range 3 {
		g.attach("", fmt.Sprint("t", i), fmt.Sprint("TT", i), "page")
	}
	g.attach("", "poor", "TP", "page")
	if e := settled(end("poor", "none", "Fetch")); !strings.Contains(e.BodyError, "memory") {
		t.Errorf("past the budget: %+v", e)
	}
	g.detach("", "t0")
	g.attach("", "rich", "TR", "page")
	if e := settled(end("rich", "some", "Fetch")); e.Body == nil {
		t.Errorf("a returned share was not given out again: %+v", e)
	}
}

func TestNetworkLogBodyDeadline(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{Bodies: true}, func(ctx context.Context, _, method string, _ any) ([]byte, error) {
		if method != "Network.getResponseBody" {
			return nil, nil
		}
		<-ctx.Done()
		return nil, ctx.Err()
	})
	start := time.Now()
	for i := range 20 {
		id := fmt.Sprint("a", i)
		g.fetch(id)
		g.respond("s1", id, 200, "")
		g.finish("s1", id)
	}
	g.await("every read to end", func() bool {
		n := 0
		for _, e := range g.entries() {
			if strings.Contains(e.BodyError, "did not answer") {
				n++
			}
		}
		return n == 20
	})
	if took := time.Since(start); took > recordCallWait+4*time.Second {
		t.Errorf("20 reads nobody answered took %s", took)
	}
}

// 3.harness-review.2: a body read shares the connection with the init scripts
// that are posted, and has the time they take beyond its own. Those posted
// after it count too.
func TestNetworkLogBodyBehindInitScripts(t *testing.T) {
	for name, late := range map[string]bool{"posted before the read": false, "posted during the read": true} {
		t.Run(name, func(t *testing.T) {
			shorten(t, &recordCallWait, 200*time.Millisecond)
			asked := make(chan struct{}, 1)
			g := newLogRig(t, NetworkLogConfig{Bodies: true}, func(ctx context.Context, _, method string, params any) ([]byte, error) {
				if method != "Network.getResponseBody" {
					return nil, nil
				}
				if params.(map[string]any)["requestId"] == "never" {
					<-ctx.Done()
					return nil, ctx.Err()
				}
				asked <- struct{}{}
				select {
				case <-time.After(700 * time.Millisecond):
					return []byte(`{"body":"late"}`), nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			})
			const scripts = 32 << 20 // two seconds
			if !late {
				g.f.weight.add(scripts)
			}
			read := func(id string) netEntry {
				g.fetch(id)
				g.respond("s1", id, 200, "")
				g.finish("s1", id)
				if late && id == "slow" {
					<-asked
					g.f.weight.add(scripts)
				}
				var got netEntry
				g.await("the read of "+id, func() bool {
					for _, e := range g.entries() {
						if e.RequestID == id && (e.Body != nil || e.BodyError != "") {
							got = e
							return true
						}
					}
					return false
				})
				return got
			}
			if e := read("slow"); e.Body == nil || *e.Body != "late" {
				t.Errorf("a read behind the scripts: %+v", e)
			}
			g.f.weight.add(-scripts)
			start := time.Now()
			if e := read("never"); !strings.Contains(e.BodyError, "did not answer within 200ms") {
				t.Errorf("a read nobody answered: %+v", e)
			}
			if took := time.Since(start); took > time.Second {
				t.Errorf("with the scripts gone it took %s", took)
			}
		})
	}
}

// R15
func TestNetworkLogConcurrent(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{MaxEntries: 50}, nil)
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 200 {
				if _, err := g.l.read(networkFilter{}, maxReadBytes, true); err != nil {
					t.Error(err)
				}
				g.l.position()
				g.l.label("T1", "x")
			}
		}()
	}
	for i := range 500 {
		id := fmt.Sprint("a", i)
		g.fetch(id)
		g.respond("s1", id, 200, "")
		g.emit("s1", "Network.responseReceivedExtraInfo", fmt.Sprintf(`{"requestId":%q,"headers":{"a":"b"}}`, id))
		if i == 400 {
			go g.l.close()
		}
	}
	wg.Wait()
	g.l.close()
	g.fetch("late")
	g.attach("", "late", "LT", "page")
	g.navigated("s1", "T1", "", "x")
	g.emit("s1", "Network.webSocketCreated", `{"requestId":"ws"}`)
	g.l.mark("m", "u", false, true, false)
	g.emit("s1", "Network.responseReceivedExtraInfo", `{"requestId":"z","headers":{"a":"b"}}`)
	g.l.setBody(&netEntry{}, "x", false, "")
	if len(g.l.ring)+len(g.l.waiting)+len(g.l.records) != 0 {
		t.Error("a closed log recorded")
	}
}

// R16
func TestNetworkLogOneRequestTwoSessions(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	g.send("s1", "script", "http://x/w.js", "Script", "T1", "L1", "")
	g.attach("s1", "w", "W", "worker")
	g.send("w", "script", "http://x/w.js", "Script", "", "", "")
	g.emit("s1", "Network.requestServedFromCache", `{"requestId":"script"}`)
	g.respond("w", "script", 200, "")
	g.finish("w", "script")
	got := g.entries()
	if types(got) != "request response" || got[1].Source != "page" || !*got[1].FromCache || !*got[1].Finished {
		t.Fatalf("one request in two sessions: %+v", got)
	}
	g.wantInflight("")
	// The same id used again is a new request.
	g.send("s1", "script", "http://x/w.js", "Script", "T1", "L1", "")
	g.wantInflight("script")
	// Events of requests never seen, or with nothing in them, are nothing.
	n := len(g.entries())
	for _, m := range []string{"responseReceived", "loadingFinished", "loadingFailed", "webSocketFrameSent", "requestServedFromCache", "requestWillBeSentExtraInfo", "requestWillBeSent"} {
		g.emit("s1", "Network."+m, `{"requestId":"unknown"}`)
	}
	if len(g.entries()) != n {
		t.Error("an unknown request was recorded")
	}
}

// R17
func TestRecordingClientKeepsRecordedEventsFromRod(t *testing.T) {
	for _, tabs := range []int{1, 10} {
		f := &recordTransport{events: make(chan *rodcdp.Event)}
		c := newRecordingClient(f)
		b := rod.New().NoDefaultDevice().Client(c)
		if err := b.Connect(); err != nil {
			t.Fatal(err)
		}
		r := startRecorder(c, newNetworkLog(NetworkLogConfig{}), nil, func(context.Context) {})
		events := b.Event()
		for i := range tabs {
			f.events <- &rodcdp.Event{Method: "Target.attachedToTarget", Params: json.RawMessage(
				fmt.Sprintf(`{"sessionId":"s%d","targetInfo":{"targetId":"T%d","type":"page"}}`, i, i))}
			if e := <-events; e.Method != "Target.attachedToTarget" {
				t.Fatalf("go-rod got %s", e.Method)
			}
		}
		for i := range 50 {
			f.events <- &rodcdp.Event{SessionID: fmt.Sprint("s", i%tabs), Method: "Network.dataReceived"}
			f.events <- &rodcdp.Event{SessionID: "rod", Method: fmt.Sprint("Own.", i)}
		}
		for i := range 50 {
			if e := <-events; e.SessionID != "rod" || e.Method != fmt.Sprint("Own.", i) {
				t.Fatalf("%d tabs: event %d for go-rod is %s of %q", tabs, i, e.Method, e.SessionID)
			}
		}
		r.stop()
		close(f.events)
	}
}

// R18
func TestNetworkLogCeilings(t *testing.T) {
	base := heapInUse()
	g := newLogRig(t, NetworkLogConfig{}, nil)
	// Built by hand: formatting them would take longer than the log does.
	var spent time.Duration
	emit := func(method, params string) {
		e := &rodcdp.Event{SessionID: "s1", Method: method, Params: json.RawMessage(params)}
		start := time.Now()
		g.r.take(e)
		spent += time.Since(start)
	}
	cookie := strings.Repeat("c", 3000)
	const n = 20_000
	for i := range n / 2 {
		id := fmt.Sprint("a", i)
		emit("Network.requestWillBeSent", `{"requestId":"`+id+`","frameId":"T1","loaderId":"L1","type":"Fetch","timestamp":10,"request":{"url":"http://x/`+id+
			`","method":"GET","headers":{"Cookie":"`+cookie+`"}}}`)
		emit("Network.responseReceived", `{"requestId":"`+id+`","timestamp":10.5,"hasExtraInfo":true,"response":{"status":200,"headers":{"Set-Cookie":"`+cookie+`"},"mimeType":"text/plain"}}`)
		emit("Network.loadingFinished", `{"requestId":"`+id+`","timestamp":11}`)
	}
	limit := 100 * time.Microsecond
	if raceDetector {
		limit *= 10
	}
	if per := spent / (n / 2 * 3); per > limit {
		t.Errorf("an event took %s on average, want at most %s", per, limit)
	}
	if len(g.l.ring) > DefaultNetworkLogEntries || g.l.bytes > DefaultNetworkLogBytes || len(g.l.ring) < 5000 {
		t.Errorf("ring: %d entries, %d bytes", len(g.l.ring), g.l.bytes)
	}
	start := time.Now()
	if _, err := g.l.read(networkFilter{}, maxReadBytes, true); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("a read took %s", took)
	}
	if used := heapInUse() - base; used > 64<<20 {
		t.Errorf("the ring keeps %d MB of heap", used>>20)
	}

	// Requests that never end: half left behind by navigations.
	post := strings.Repeat("p", 64<<10)
	for i := range 10_000 {
		loader := "live"
		if i < 5000 {
			loader = fmt.Sprint("L", i/100)
			if i%100 == 0 {
				g.navigated("s1", "T1", "", loader)
			}
		} else if i == 5000 {
			g.navigated("s1", "T1", "", loader)
		}
		id := fmt.Sprint("n", i)
		// Decoded already: the race detector makes 640 MB of JSON slow.
		body := strings.Clone(post)
		ev := &cdpNetworkEvent{RequestID: id, FrameID: "T1", LoaderID: loader, Type: "Fetch", Request: &cdpRequest{
			URL: "http://x/" + id, Method: "POST", PostData: &body}}
		g.l.requestSent(g.r.sessions["s1"], ev)
	}
	if used := heapInUse() - base; used > 64<<20 {
		t.Errorf("with requests that never end: %d MB of heap", used>>20)
	}
	if n := g.l.live.Len(); n != 5000 {
		t.Errorf("%d followed, want the 5000 still live", n)
	}
	for i := range 5000 {
		if g.l.records[fmt.Sprint("n", i)] != nil {
			t.Fatalf("n%d, left behind, is still followed", i)
		}
	}
	g.respond("s1", "n5000", 201, "")
	got := g.entries()
	if e := got[len(got)-1]; e.Status != 201 || e.Method != "POST" || e.URL != "http://x/n5000" {
		t.Errorf("a late answer: %+v", e)
	}
	long := strings.Repeat("u", 8<<10)
	for i := range 6000 {
		g.send("s1", fmt.Sprint("u", i), "http://x/"+long, "Fetch", "T1", "live", "")
	}
	if g.l.slimBytes > maxSlimBytes || g.l.slim.Len() == 0 {
		t.Errorf("live requests without entries: %d in %d bytes", g.l.slim.Len(), g.l.slimBytes)
	}
}

// R21, and the idle watch.
func TestNetworkLogIdleWatch(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	now := time.Unix(100, 0)
	g.l.now = func() time.Time { return now }
	g.fetch("before")
	w := g.l.watchIdle("T1", []string{"*/poll*"}, 0, time.Minute)
	defer g.l.unwatch(w)
	state := func(n int, quiet bool, since time.Time) {
		t.Helper()
		want := time.Duration(0)
		if quiet {
			want = time.Minute - now.Sub(since)
		}
		if gotN, done, left, partial, over := w.state(); gotN != n || done || left != want || partial != nil || over != nil {
			t.Errorf("state = %d, %v, %v, %v, %v; want %d, %v left", gotN, done, left, partial, over, n, want)
		}
	}
	state(1, false, now)
	now = now.Add(time.Second)
	g.finish("s1", "before")
	state(0, true, now)
	<-w.changed
	g.fetch("poll1")
	state(0, true, now)
	g.finish("s1", "poll1")
	// One that starts and ends between two looks restarts the quiet time.
	now = now.Add(time.Second)
	g.fetch("short")
	g.finish("s1", "short")
	state(0, true, now)
	// Another tab's does not count.
	g.attach("", "s2", "T2", "page")
	g.send("s2", "other", "http://x/", "Fetch", "T2", "L", "")
	state(0, true, now)
	w.matches = 0
	for i := range maxLiveRecords - 1 {
		g.fetch(fmt.Sprint("m", i))
	}
	if w.matches != maxLiveRecords-1 {
		t.Errorf("%d requests were matched %d times", maxLiveRecords-1, w.matches)
	}
	// One more than is followed: the oldest goes, and is not counted.
	g.fetch("over1")
	g.fetch("over2")
	if n, _, _, _, _ := w.state(); n != maxLiveRecords {
		t.Errorf("%d counted, want %d", n, maxLiveRecords)
	}
	g.detach("", "s1")
	if _, _, _, _, over := w.state(); over == nil {
		t.Error("the watch outlives its tab")
	}
	closed := g.l.watchIdle("T2", nil, 0, time.Minute)
	g.l.close()
	if _, _, _, _, over := closed.state(); over == nil {
		t.Error("the watch outlives the log")
	}
}

func TestNetworkLogRead(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{}, nil)
	g.l.label("T1", "main")
	for i := range 10 {
		id := fmt.Sprint("a", i)
		g.fetch(id)
		g.respond("s1", id, 200, "")
	}
	seqs := func(f networkFilter, limit int, one bool) (string, *core.NetworkLogResult) {
		t.Helper()
		out, err := g.l.read(f, limit, one)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, raw := range out.Entries {
			var e struct {
				Seq      int64  `json:"seq"`
				TabLabel string `json:"tabLabel"`
				Time     string `json:"time"`
			}
			if err := json.Unmarshal(raw, &e); err != nil {
				t.Fatal(err)
			}
			if _, err := time.Parse(time.RFC3339, e.Time); err != nil || e.TabLabel != "main" {
				t.Errorf("entry %s", raw)
			}
			got = append(got, fmt.Sprint(e.Seq))
		}
		return strings.Join(got, " "), out
	}
	if got, _ := seqs(networkFilter{since: 5, url: "*/a3", types: []string{"response"}}, maxReadBytes, true); got != "8" {
		t.Errorf("filtered: %s", got)
	}
	if got, out := seqs(networkFilter{since: 99}, maxReadBytes, true); got != "" || out.NextSeq != 21 || out.Dropped != 0 {
		t.Errorf("past the end: %q %+v", got, out)
	}
	var all []string
	since, reads := int64(0), 0
	for more := true; more; reads++ {
		got, out := seqs(networkFilter{since: since}, 900, true)
		all, since, more = append(all, got), out.NextSeq, out.More
	}
	if got := strings.Join(all, " "); got != "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20" || reads < 3 {
		t.Errorf("read in %d parts: %s", reads, got)
	}
	if got, out := seqs(networkFilter{}, 10, true); got != "1" || out.NextSeq != 2 || !out.More {
		t.Errorf("at least one: %q %+v", got, out)
	}
	if got, out := seqs(networkFilter{}, 10, false); got != "" || out.NextSeq != 1 || !out.More {
		t.Errorf("no room: %q %+v", got, out)
	}
	if n := g.l.position(); n != 21 {
		t.Errorf("position %d", n)
	}
}

// A watch that pins a request keeps its entries after the ring drops them.
func TestNetworkLogPin(t *testing.T) {
	g := newLogRig(t, NetworkLogConfig{MaxEntries: 1}, nil)
	g.fetch("a")
	rec := g.l.records["a"]
	g.l.mu.Lock()
	g.l.pin(rec)
	g.l.pin(rec)
	g.l.mu.Unlock()
	g.respond("s1", "a", 200, "")
	g.fetch("b")
	if h := rec.hop(); h.request == nil || h.response == nil {
		t.Fatal("a pinned request lost its entries")
	}
	g.finish("s1", "a")
	g.l.mu.Lock()
	defer g.l.mu.Unlock()
	if !*rec.hop().response.Finished {
		t.Error("a pinned answer is not finished")
	}
	g.l.unpin(rec)
	if rec.hop().request == nil {
		t.Error("the first unpin let go of the entries")
	}
	g.l.unpin(rec)
	if rec.hop().request != nil || rec.hop().response != nil {
		t.Error("the entries outlive the last pin")
	}
}

// stop while events still start work: nothing is added to the recorder's
// WaitGroup once stop waits on it, which would panic or race.
func TestNetworkRecorderStopsBesideEvents(t *testing.T) {
	for range 200 {
		f := &recordTransport{events: make(chan *rodcdp.Event)}
		r := startRecorder(newRecordingClient(f), newNetworkLog(NetworkLogConfig{Bodies: true}), nil, func(context.Context) {})
		attach := func(id string) {
			r.take(&rodcdp.Event{Method: "Target.attachedToTarget", Params: json.RawMessage(fmt.Sprintf(`{"sessionId":%q,"waitingForDebugger":true,"targetInfo":{"targetId":%q,"type":"page"}}`, id, id))})
		}
		attach("s")
		s := r.sessions["s"]
		started, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			for i := range 50 {
				if i == 5 {
					close(started)
				}
				attach(fmt.Sprint(i))
				r.bodies.add(s, &netEntry{rec: &netRecord{}})
			}
		}()
		<-started
		r.stop()
		<-done
		if r.run(func() { t.Error("work started after stop") }) {
			t.Error("run says it started work after stop")
		}
		close(f.events)
	}
}
