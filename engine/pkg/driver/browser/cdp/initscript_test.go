package cdp

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"weak"

	"github.com/coder/websocket"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
)

// scriptRig is a driver whose recorder talks to a sessionChrome. Its current
// tab is "T1", with the session "s1".
type scriptRig struct {
	*sessionChrome
	t *testing.T
	d *Driver
	c *socketClient
}

func newScriptRig(t *testing.T, scripts ...core.InitScript) *scriptRig {
	t.Helper()
	f := newSessionChrome(t)
	c := newSocketClient(f)
	client := newRecordingClient(c)
	go func() {
		for range client.Event() { // go-rod's
		}
	}()
	d := &Driver{config: Config{Headless: true}, page: &rod.Page{TargetID: "T1"}, netlog: newNetworkLog(NetworkLogConfig{})}
	d.recorder = startRecorder(client, d.netlog, scripts, func(context.Context) {})
	t.Cleanup(func() { d.netlog.close(); d.recorder.stop() })
	g := &scriptRig{sessionChrome: f, t: t, d: d, c: c}
	g.tab("s1", "T1")
	return g
}

// tab opens a tab and waits until it is set up.
func (g *scriptRig) tab(session, target string) {
	g.t.Helper()
	g.announce("", session, target, "page")
	g.settled(session)
}

func (g *scriptRig) settled(session string) {
	g.t.Helper()
	eventually(g.t, session+"'s set-up", func() bool {
		return slices.Contains(g.methods(session), "Runtime.runIfWaitingForDebugger")
	})
}

// names are the markers of the scripts a session has, in order.
func (g *scriptRig) names(session string) string {
	var out []string
	for _, s := range g.has(session) {
		s = strings.TrimSuffix(strings.TrimPrefix(s, "if (window === window.top) {"), "\n}")
		out = append(out, strings.TrimSuffix(strings.TrimPrefix(s, "window.__marker = '"), "'"))
	}
	return strings.Join(out, " ")
}

func (g *scriptRig) want(session, names string) {
	g.t.Helper()
	eventually(g.t, fmt.Sprintf("%s to have %q", session, names), func() bool { return g.names(session) == names })
}

func markerNamed(name, value string) core.InitScript {
	return core.InitScript{Name: name, Source: "window.__marker = '" + value + "'"}
}

// setUp makes all its calls before it has any answer, and the one that lets
// the target run is the last, whatever is refused.
func TestSetUpPostsAllAtOnce(t *testing.T) {
	for _, n := range []int{0, core.MaxInitScripts} {
		var scripts []core.InitScript
		for i := range n {
			scripts = append(scripts, core.InitScript{Source: fmt.Sprint(i), AllFrames: true})
		}
		g := newScriptRig(t, scripts...)
		add := slices.Repeat([]string{"Page.addScriptToEvaluateOnNewDocument"}, n)
		for session, kind := range map[string]string{"held": "page", "frame": "iframe", "worker": "worker"} {
			parent, page := "s1", append([]string{"Page.enable"}, add...)
			switch kind {
			case "page":
				parent = ""
			case "worker":
				page = nil
			}
			g.hold(session)
			g.announce(parent, session, "T"+session, kind)
			g.settled(session) // with no call answered
			want := append(append([]string{"Network.enable"}, page...), "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger")
			if got := g.methods(session); !slices.Equal(got, want) {
				t.Errorf("a %s with %d scripts got %v", kind, n, got)
			}
			g.release(session)
		}
		g.refuses(func(fakeCall) error { return errors.New("no") })
		g.tab("refused", "Trefused")
		if got := g.methods("refused"); len(got) != n+4 || got[len(got)-1] != "Runtime.runIfWaitingForDebugger" {
			t.Errorf("a tab that refuses its calls got %v", got)
		}
		eventually(t, "the log to say so", func() bool { return g.d.netlog.whyPartial("Trefused") != nil })
	}
}

// A set-up that is late is reported, and forgotten once Chrome answers the
// same calls.
func TestSetUpAnsweredLate(t *testing.T) {
	g := newScriptRig(t, markerNamed("a", "a"))
	g.hold("slow")
	g.announce("", "slow", "Tslow", "page")
	err := g.d.recorder.ready("Tslow")
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "not installed") {
		t.Errorf("ready: %v", err)
	}
	eventually(t, "the log to be partial", func() bool { return g.d.netlog.whyPartial("Tslow") != nil })
	sent := len(g.methods("slow"))
	g.release("slow")
	eventually(t, "the log to be whole", func() bool { return g.d.netlog.whyPartial("Tslow") == nil })
	if got := g.methods("slow"); len(got) != sent {
		t.Errorf("calls were made again: %v", got)
	}
	if err := g.d.recorder.ready("Tslow"); err != nil {
		t.Errorf("ready once it is answered: %v", err)
	}
}

// An add is one call a tab that is open, a replacement two.
func TestAddInitScriptCalls(t *testing.T) {
	for _, tabs := range []int{1, 10} {
		g := newScriptRig(t)
		for n := 2; n <= tabs; n++ {
			g.tab(fmt.Sprint("s", n), fmt.Sprint("T", n))
		}
		g.announce("s1", "frame", "F", "iframe")
		g.announce("s1", "worker", "W", "worker")
		g.settled("frame")
		g.settled("worker")
		before := len(g.methods("*"))
		for n, want := range []int{tabs, 2 * tabs} {
			done(t, g.d.AddInitScript(addStep(0), markerNamed("a", "a")))
			if got := len(g.methods("*")) - before; got != want {
				t.Errorf("%d tabs, add %d: %d calls, want %d", tabs, n, got, want)
			}
			before = len(g.methods("*"))
		}
		done(t, g.d.AddInitScript(addStep(0), everywhere(markerNamed("a", "b"))))
		if got := len(g.methods("*")) - before; got != 2*tabs+1 {
			t.Errorf("%d tabs and a frame: %d calls", tabs, got)
		}
		g.want("frame", "b")
		g.want("worker", "")
	}
}

// D10
func TestInitScriptLimits(t *testing.T) {
	var scripts []core.InitScript
	for n := range core.MaxInitScripts {
		scripts = append(scripts, markerNamed(fmt.Sprint(n), "x"))
	}
	g := newScriptRig(t, scripts...)
	limit := func(r *core.CommandResult) {
		t.Helper()
		if r.Success || !errors.Is(r.Error, core.ErrInitScriptLimit) {
			t.Errorf("%+v", r)
		}
	}
	limit(g.d.AddInitScript(addStep(0), markerNamed("one more", "x")))
	done(t, g.d.AddInitScript(addStep(0), markerNamed("5", "y")))
	done(t, g.d.RemoveInitScript(removeStep("6", 0)))
	done(t, g.d.AddInitScript(addStep(0), markerNamed("one more", "x")))

	g = newScriptRig(t)
	size := func(name string, n int) core.InitScript {
		return core.InitScript{Name: name, Source: strings.Repeat("x", n)}
	}
	for n := range 4 {
		done(t, g.d.AddInitScript(addStep(0), size(fmt.Sprint(n), core.MaxInitScriptBytes)))
	}
	limit(g.d.AddInitScript(addStep(0), size("4", 1)))
	done(t, g.d.AddInitScript(addStep(0), size("2", core.MaxInitScriptBytes))) // fits as the old one goes
	failed(t, g.d.AddInitScript(addStep(0), size("2", core.MaxInitScriptBytes+1)), "the most is")
	failed(t, g.d.AddInitScript(addStep(0), size("2", 0)), "empty")

	for _, bad := range [][]core.InitScript{append(scripts, markerNamed("33", "x")), {markerNamed("a", "1"), markerNamed("a", "2")}, {{}}} {
		if _, err := New(Config{InitScripts: bad}); err == nil {
			t.Error("New took scripts it must refuse")
		}
	}
}

// D11
func TestRemoveInitScriptUnknown(t *testing.T) {
	g := newScriptRig(t, core.InitScript{Source: "1"})
	failed(t, g.d.RemoveInitScript(removeStep("x", 0)), `no init script is named "x"; none has a name`)
	failed(t, g.d.RemoveInitScript(removeStep("", 0)), `no init script is named ""`)
	done(t, g.d.AddInitScript(addStep(0), markerNamed("a", "a")))
	done(t, g.d.AddInitScript(addStep(0), markerNamed("b", "b")))
	failed(t, g.d.RemoveInitScript(removeStep("x", 0)), `there are "a", "b"`)
	if m := done(t, g.d.AddInitScript(addStep(0), core.InitScript{Source: "2"})); m != "Added an init script" {
		t.Errorf("message %q", m)
	}
}

// D14: a tab that opens while a script is replaced has the new one once, and
// nothing else.
func TestInitScriptWhileATabOpens(t *testing.T) {
	g := newScriptRig(t, markerNamed("a", "first"))
	for n := range 100 {
		value, session := fmt.Sprint("v", n), fmt.Sprint("new", n)
		var wg sync.WaitGroup
		wg.Add(1)
		go func() { defer wg.Done(); g.announce("", session, "T"+session, "page") }()
		done(t, g.d.AddInitScript(addStep(0), markerNamed("a", value)))
		wg.Wait()
		g.settled(session)
		for _, s := range []string{"s1", session} {
			g.want(s, value)
		}
		g.end("", session)
		eventually(t, "the tab's end", func() bool { return g.sessionCount() == 1 })
	}
	wantNothingHeld(t, g.c.socket)
}

func (g *scriptRig) sessionCount() int {
	i := g.d.recorder.scripts
	i.mu.Lock()
	defer i.mu.Unlock()
	return len(i.sessions)
}

// D12, without a browser: what is posted to a tab that does not answer.
func TestInitScriptBusySessions(t *testing.T) {
	g := newScriptRig(t, markerNamed("a", "old"), markerNamed("b", "b"))
	g.tab("s2", "T2")
	g.hold("s1")
	r := g.d.AddInitScript(addStep(50), markerNamed("a", "new"))
	failed(t, r, "the page did not answer")
	if !errors.Is(r.Error, context.DeadlineExceeded) || !strings.Contains(r.Error.Error(), "stays, and runs after the others") {
		t.Errorf("%v", r.Error)
	}
	g.want("s2", "b old")
	g.release("s1")
	g.want("s1", "b old")

	g.hold("s2")
	for _, r := range []*core.CommandResult{g.d.AddInitScript(addStep(50), markerNamed("a", "newer")), g.d.RemoveInitScript(removeStep("b", 50))} {
		if m := done(t, r); !strings.HasSuffix(m, "document: 1") {
			t.Errorf("message %q", m)
		}
	}
	g.want("s1", "newer")
	g.release("s2")
	g.want("s2", "newer")
	wantNothingHeld(t, g.c.socket)
}

// 3.review-perf.1: the text of a script that is taken off goes, though the tab
// that opened with it stays.
func TestInitScriptSessionDropsRemovedText(t *testing.T) {
	g := newScriptRig(t, markerNamed("a", "a"), markerNamed("b", "b"))
	g.want("s1", "a b")
	scripts := g.d.recorder.scripts
	scripts.mu.Lock()
	replaced, removed := weak.Make(scripts.list[0].params), weak.Make(scripts.list[1].params)
	scripts.mu.Unlock()
	done(t, g.d.AddInitScript(addStep(0), markerNamed("a", "new")))
	done(t, g.d.RemoveInitScript(removeStep("b", 0)))
	for what, held := range map[string]weak.Pointer[newDocumentScript]{"replaced": replaced, "removed": removed} {
		eventually(t, what+": the text to go", func() bool { runtime.GC(); return held.Value() == nil })
	}
	if g.sessionCount() != 1 {
		t.Error("the tab is gone too")
	}
}

// 4.review-perf.2: nor does a tab that does not answer keep the texts of the
// scripts replaced meanwhile.
func TestInitScriptSessionBusyKeepsNoReplacedText(t *testing.T) {
	g := newScriptRig(t)
	g.tab("s2", "T2")
	g.hold("s2")
	scripts := g.d.recorder.scripts
	var replaced []weak.Pointer[newDocumentScript]
	for n := range 4 {
		done(t, g.d.AddInitScript(addStep(50), markerNamed("a", fmt.Sprint(n))))
		scripts.mu.Lock()
		replaced = append(replaced, weak.Make(scripts.list[0].params))
		scripts.mu.Unlock()
	}
	for n, held := range replaced[:3] {
		eventually(t, fmt.Sprintf("text %d to go", n), func() bool { runtime.GC(); return held.Value() == nil })
	}
	g.release("s2")
	g.want("s2", "3")
	wantNothingHeld(t, g.c.socket)
}

// A session that ends during a step is not waited for, and not counted.
func TestInitScriptSessionEndsDuringAStep(t *testing.T) {
	g := newScriptRig(t)
	g.tab("s2", "T2")
	g.announce("s1", "f", "F", "iframe")
	g.settled("f")
	g.hold("s2")
	g.hold("f")
	result := make(chan *core.CommandResult, 1)
	start := time.Now()
	go func() { result <- g.d.AddInitScript(addStep(20000), everywhere(markerNamed("a", "a"))) }()
	eventually(t, "the add", func() bool {
		return len(g.methods("s2")) == 5 && len(g.methods("f")) == 5
	})
	g.end("", "s2")
	g.end("s1", "f")
	if m := done(t, <-result); m != `Added init script "a"` {
		t.Errorf("message %q", m)
	}
	if took := time.Since(start); took > 10*time.Second {
		t.Errorf("the step took %s", took)
	}
	eventually(t, "the sessions' end", func() bool { return g.sessionCount() == 1 })
	wantNothingHeld(t, g.c.socket)

	// The current tab's end fails an add.
	g.hold("s1")
	go func() { result <- g.d.AddInitScript(addStep(20000), markerNamed("b", "b")) }()
	eventually(t, "the second add", func() bool { return len(g.methods("s1")) == 6 })
	g.end("", "s1")
	failed(t, <-result, "the current tab is closed")
	failed(t, g.d.AddInitScript(addStep(0), markerNamed("b", "b")), "the current tab is closed")
}

// 1.harness-review.3: Chrome's answer that a session is gone comes before the
// event that says so. It is the session's end, not a refusal.
func TestInitScriptSessionGoneBeforeItsEvent(t *testing.T) {
	g := newScriptRig(t, everywhere(markerNamed("a", "old")), markerNamed("b", "b"))
	g.tab("s2", "T2")
	g.announce("s1", "f", "F", "iframe")
	g.settled("f")
	gone := func(sessions ...string) {
		g.refuses(func(c fakeCall) error {
			if slices.Contains(sessions, c.SessionID) {
				return rodcdp.ErrSessionNotFound
			}
			return nil
		})
	}
	// Another tab and a frame: no event has come when the step answers.
	gone("s2", "f")
	if m := done(t, g.d.AddInitScript(addStep(0), everywhere(markerNamed("a", "new")))); m != `Replaced init script "a"` {
		t.Errorf("message %q", m)
	}
	g.want("s1", "b new")
	if m := done(t, g.d.RemoveInitScript(removeStep("b", 0))); m != `Removed init script "b"` {
		t.Errorf("message %q", m)
	}
	g.want("s1", "new")
	if n := g.sessionCount(); n != 3 {
		t.Fatalf("%d sessions are open to the recorder, want all 3", n)
	}
	g.end("", "s2")
	g.end("s1", "f")
	eventually(t, "the sessions' end", func() bool { return g.sessionCount() == 1 })

	// The current tab: the add fails, as with the event first.
	gone("s1")
	r := g.d.AddInitScript(addStep(0), markerNamed("c", "c"))
	failed(t, r, "the current tab is closed")
	if !errors.Is(r.Error, errOwnTabClosed) {
		t.Errorf("%v", r.Error)
	}

	// A new tab that closes during its set-up.
	gone("s3")
	g.tab("s3", "T3")
	if err := g.d.recorder.ready("T3"); !errors.Is(err, errTabClosed) {
		t.Errorf("ready: %v", err)
	}
	g.refuses(nil)
	g.tab("s4", "T4")
	g.want("s4", "new")
	wantNothingHeld(t, g.c.socket)
}

// A refused script fails the step on every tab. Target crashed is no refusal.
func TestInitScriptRefused(t *testing.T) {
	g := newScriptRig(t, markerNamed("a", "old"))
	g.tab("s2", "T2")
	answer := "no such thing"
	g.refuses(func(c fakeCall) error {
		if c.SessionID == "s2" && c.Method == "Page.addScriptToEvaluateOnNewDocument" && strings.Contains(string(c.Params), "new") {
			return errors.New(answer)
		}
		return nil
	})
	failed(t, g.d.AddInitScript(addStep(0), markerNamed("a", "new")), "the browser refused the script: ")
	g.want("s1", "old")
	g.want("s2", "old")
	answer = "Target crashed"
	if m := done(t, g.d.AddInitScript(addStep(0), markerNamed("b", "new"))); !strings.HasSuffix(m, "document: 1") {
		t.Errorf("message %q", m)
	}

	// withdrawn waits until the other tab has had n more adds, and no longer
	// has the script: its removal may take a second call, for the number the
	// add's answer gives.
	adds := func() int {
		return len(slices.DeleteFunc(g.methods("s2"), func(m string) bool { return m != "Page.addScriptToEvaluateOnNewDocument" }))
	}
	start := adds()
	withdrawn := func(n int) {
		t.Helper()
		eventually(t, "the withdrawal", func() bool { return adds() == start+n && !strings.Contains(g.names("s2"), "c") })
	}

	// The current tab crashes: before the add, and while it waits.
	g.refuses(func(c fakeCall) error {
		if c.SessionID == "s1" {
			return errors.New("Target crashed")
		}
		return nil
	})
	failed(t, g.d.AddInitScript(addStep(0), markerNamed("c", "c")), "open a page in it first (openLink)")
	withdrawn(1)
	g.refuses(nil)
	g.hold("s1")
	result := make(chan *core.CommandResult, 1)
	before := len(g.methods("s1"))
	go func() { result <- g.d.AddInitScript(addStep(20000), markerNamed("c", "c")) }()
	eventually(t, "the add", func() bool { return len(g.methods("s1")) > before })
	g.d.netlog.targetCrashed("T1")
	failed(t, <-result, "open a page in it first (openLink)")
	withdrawn(2)
	before = len(g.methods("*"))
	failed(t, g.d.AddInitScript(addStep(0), markerNamed("c", "c")), "open a page in it first (openLink)")
	if len(g.methods("*")) != before {
		t.Error("an add on a crashed tab made calls")
	}
}

// A call the caller gives up on fails, and the script goes.
func TestInitScriptStepCancelled(t *testing.T) {
	g := newScriptRig(t)
	g.hold("s1")
	ctx, cancel := context.WithCancel(context.Background())
	g.d.SetContext(ctx)
	time.AfterFunc(50*time.Millisecond, cancel)
	if r := g.d.AddInitScript(addStep(20000), markerNamed("a", "a")); r.Success || !errors.Is(r.Error, context.Canceled) {
		t.Errorf("%+v", r)
	}
	g.release("s1")
	g.want("s1", "")
}

// The browser's end is neither a refusal nor a success.
func TestInitScriptStepsWithTheBrowserGone(t *testing.T) {
	for _, step := range []func(d *Driver) *core.CommandResult{
		func(d *Driver) *core.CommandResult { return d.AddInitScript(addStep(20000), markerNamed("a", "new")) },
		func(d *Driver) *core.CommandResult { return d.RemoveInitScript(removeStep("a", 20000)) },
	} {
		g := newScriptRig(t, markerNamed("a", "a"))
		g.hold("s1")
		before := len(g.methods("s1"))
		result := make(chan *core.CommandResult, 1)
		go func() { result <- step(g.d) }()
		eventually(t, "the step's call", func() bool { return len(g.methods("s1")) > before })
		g.hangUp()
		if r := <-result; r.Success || !errors.Is(r.Error, errBrowserGone) {
			t.Errorf("%+v", r)
		}
	}
}

// Chrome's number for a script is the one that counts.
func TestInitScriptNumbers(t *testing.T) {
	g := newScriptRig(t, markerNamed("a", "a"))
	skip := func(session string) {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.session(session).skip = 3
	}
	skip("s1")
	done(t, g.d.AddInitScript(addStep(0), markerNamed("b", "b")))
	done(t, g.d.AddInitScript(addStep(0), markerNamed("c", "c")))
	g.want("s1", "a b c")
	done(t, g.d.RemoveInitScript(removeStep("b", 0)))
	g.want("s1", "a c")
	// The removal is posted with the number expected, then with the answer's.
	g.tab("s2", "T2")
	g.hold("s2")
	skip("s2")
	done(t, g.d.AddInitScript(addStep(50), markerNamed("d", "d")))
	done(t, g.d.RemoveInitScript(removeStep("d", 50)))
	g.release("s2")
	g.want("s2", "a c")
	g.want("s1", "a c")
}

// D15
func TestReadyFails(t *testing.T) {
	g := newScriptRig(t, markerNamed("a", "a"))
	if err := g.d.recorder.ready("T1"); err != nil {
		t.Errorf("a tab set up: %v", err)
	}
	g.refuses(func(c fakeCall) error {
		if strings.HasPrefix(c.Method, "Page.addScript") {
			return errors.New("refused")
		}
		return nil
	})
	g.tab("bad", "Tbad")
	if err := g.d.recorder.ready("Tbad"); err == nil || !strings.Contains(err.Error(), "not installed") {
		t.Errorf("a tab that refuses: %v", err)
	}
	if err := g.d.netlog.whyPartial("Tbad"); err != nil {
		t.Errorf("its log: %v", err)
	}
	g.hold("closes")
	g.announce("", "closes", "Tcloses", "page")
	g.settled("closes")
	time.AfterFunc(50*time.Millisecond, func() { g.end("", "closes") })
	if err := g.d.recorder.ready("Tcloses"); !errors.Is(err, errTabClosed) {
		t.Errorf("a tab that closes: %v", err)
	}
	if err := (*networkRecorder)(nil).ready("T"); err != nil || (*networkRecorder)(nil).hasInitScripts() {
		t.Errorf("no recorder: %v", err)
	}
	if err := newScriptRig(t).d.recorder.ready("never"); err != nil {
		t.Errorf("a session without scripts: %v", err)
	}
}

// D15: with auto-attach refused nothing holds a new tab, so an add fails.
func TestInitScriptsWithoutARecorder(t *testing.T) {
	f := newSessionChrome(t)
	f.refuses(func(c fakeCall) error {
		if c.Method == "Target.setAutoAttach" {
			return errors.New("not today")
		}
		return nil
	})
	client := newRecordingClient(newSocketClient(f))
	d := &Driver{config: Config{Headless: true}, page: &rod.Page{TargetID: "T1"}, netlog: newNetworkLog(NetworkLogConfig{})}
	d.recorder = startRecorder(client, d.netlog, []core.InitScript{markerNamed("a", "a")}, func(context.Context) {})
	defer d.recorder.stop()
	failed(t, d.AddInitScript(addStep(0), markerNamed("b", "b")), "not today")
	if err := d.recorder.ready("T1"); err == nil || !strings.Contains(err.Error(), "not today") {
		t.Errorf("ready: %v", err)
	}
}

// rodHandshake answers go-rod's handshake, whose key ("nil") the server's
// library refuses: the request gets a proper one, and the answer go-rod's.
type rodHandshake struct{ http.ResponseWriter }

func (w rodHandshake) WriteHeader(status int) {
	if status == http.StatusSwitchingProtocols {
		sum := sha1.Sum([]byte("nil258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		w.Header().Set("Sec-WebSocket-Accept", base64.StdEncoding.EncodeToString(sum[:]))
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w rodHandshake) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.ResponseWriter.(http.Hijacker).Hijack()
}

// serve is f behind a DevTools port. It returns the port's address.
func (f *sessionChrome) serve(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/json/version" {
			fmt.Fprintf(w, `{"webSocketDebuggerUrl":"ws://%s/devtools/browser/fake"}`, r.Host)
			return
		}
		r.Header.Set("Sec-WebSocket-Key", base64.StdEncoding.EncodeToString(make([]byte, 16)))
		ws, err := websocket.Accept(rodHandshake{w}, r, nil)
		if err != nil {
			return
		}
		ws.SetReadLimit(-1)
		defer f.hangUp()
		go func() {
			for {
				data, err := f.Read()
				if err != nil || ws.Write(context.Background(), websocket.MessageText, data) != nil {
					_ = ws.CloseNow()
					return
				}
			}
		}()
		for {
			_, data, err := ws.Read(context.Background())
			if err != nil || f.Send(data) != nil {
				return
			}
		}
	}))
	t.Cleanup(srv.Close)
	return strings.TrimPrefix(srv.URL, "http://")
}

// D15: New and openTab fail when the scripts are not in the tab, which
// openTab closes.
func TestInitScriptsFailTheAttachAndOpenTab(t *testing.T) {
	shortLaunch(t)
	launchTimeout = 10 * time.Second
	exit := cleanupWait
	cleanupWait = 100 * time.Millisecond // the fake browser never exits by itself
	t.Cleanup(func() { cleanupWait = exit })
	attach := func(f *sessionChrome, scripts ...core.InitScript) (*Driver, error) {
		dir := t.TempDir()
		return New(Config{Headless: true, ChromeBin: fakeBrowser(t, dir, 1, f.serve(t)), UserDataDir: dir, InitScripts: scripts})
	}
	for want, set := range map[string]func(f *sessionChrome){
		"did not announce the tab": func(f *sessionChrome) { f.silent = true },
		"scripts were not installed": func(f *sessionChrome) {
			f.refuse = func(c fakeCall) error {
				if strings.HasPrefix(c.SessionID, "rec") && strings.HasPrefix(c.Method, "Page.addScript") {
					return errors.New("refused")
				}
				return nil
			}
		},
		"not today": func(f *sessionChrome) {
			f.refuse = func(c fakeCall) error {
				if c.Method == "Target.setAutoAttach" && c.SessionID == "" {
					return errors.New("not today")
				}
				return nil
			}
		},
	} {
		f := newSessionChrome(t)
		set(f)
		if d, err := attach(f, markerNamed("a", "a")); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("the attach: %v, want %q", err, want)
			if d != nil {
				_ = d.Close()
			}
		}

		f = newSessionChrome(t)
		d, err := attach(f, markerNamed("a", "a"))
		if err != nil {
			t.Fatalf("the attach: %v", err)
		}
		if want == "not today" {
			_ = d.Close()
			continue // only an attach meets it
		}
		f.mu.Lock()
		set(f)
		f.mu.Unlock()
		page := d.page
		failed(t, d.Execute(openTabStep("", "new")), want)
		if d.page != page || d.tabLabels["new"] != nil {
			t.Error("a tab that failed became the current one, or kept its label")
		}
		if !slices.Contains(f.methods("*"), "Page.close") && !slices.Contains(f.methods("*"), "Target.closeTarget") {
			t.Error("the tab that failed was left open")
		}
		_ = d.Close()
	}
}

// The stall watchdog waits as long as the steps may.
func TestInitScriptStepWaits(t *testing.T) {
	d := &Driver{recorder: &networkRecorder{scripts: newInitScripts(nil, nil)}}
	open := d.stepWait(openTabStep("http://x", ""))
	d.recorder.scripts.list = []*initScript{newInitScript(markerNamed("a", "a"))}
	for _, c := range []struct {
		step flow.Step
		want time.Duration
	}{
		{addStep(0), initScriptWait + maxLoadWait},
		{addStep(9000), 9*time.Second + maxLoadWait},
		{removeStep("a", 0), initScriptWait + maxLoadWait},
		{openTabStep("http://x", ""), open + 2*recordCallWait + maxLoadWait},
	} {
		if got := d.stepWait(c.step); got != c.want {
			t.Errorf("%s: %s, want %s", c.step.Describe(), got, c.want)
		}
	}
	var _ core.InitScripter = d
}
