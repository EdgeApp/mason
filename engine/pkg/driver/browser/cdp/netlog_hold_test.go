package cdp

// maestro-d: what the network log says of held requests, and how it tells its
// watches that a request is over.

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// holdRig is a log with an interceptor to ask.
type holdRig struct {
	*logRig
	i *interceptor
}

func newHoldRig(t *testing.T, cfg NetworkLogConfig) *holdRig {
	t.Helper()
	g := &holdRig{logRig: newLogRig(t, cfg, nil)}
	g.i = startInterceptor(&recordingClient{postingClient: g.f}, g.l)
	t.Cleanup(g.i.stop)
	g.navigated("s1", "T1", "", "L1")
	return g
}

// mark is the mark of a request the hold "h" took as it paused.
func (g *holdRig) mark(id, url string, redirected bool) *heldMark {
	p := &pausedRequest{NetworkID: id}
	p.Request.URL = url
	if redirected {
		p.Redirected = "before"
	}
	return newHeldMark(p, "h")
}

// setHold puts m in state and has the log show it. It says whether the request
// is already over.
func (i *interceptor) setHold(m *heldMark, state string) (over bool) {
	i.mu.Lock()
	i.setState(m, state)
	i.mu.Unlock()
	over, _ = i.tellLog(m)
	return over
}

// hold has the hold "h" take a request that is not over.
func (g *holdRig) hold(id, url string, redirected bool) *heldMark {
	g.t.Helper()
	m := g.mark(id, url, redirected)
	if g.i.setHold(m, holdHeld) {
		g.t.Errorf("%s is over as it pauses", id)
	}
	return m
}

// holds are the states of the request entries' holds, "-" for none.
func (g *holdRig) holds() string {
	g.t.Helper()
	var out []string
	for _, e := range g.entries() {
		switch {
		case e.Type != entryRequest:
			if e.Hold != nil {
				g.t.Errorf("a %s entry has a hold", e.Type)
			}
		case e.Hold == nil:
			out = append(out, "-")
		default:
			out = append(out, e.Hold.State)
		}
	}
	return strings.Join(out, " ")
}

func (g *holdRig) wantHolds(want string) {
	g.t.Helper()
	if got := g.holds(); got != want {
		g.t.Errorf("holds: %q, want %q", got, want)
	}
}

// wantUnheard wants n marks that wait for the log, settled of them settled.
func (g *holdRig) wantUnheard(n, settled int) {
	g.t.Helper()
	g.i.mu.Lock()
	defer g.i.mu.Unlock()
	got := 0
	for id, marks := range g.i.unheard {
		if len(marks) == 0 {
			g.t.Errorf("%s has an empty list", id)
		}
		got += len(marks)
	}
	if got != n || g.i.settled.Len() != settled {
		g.t.Errorf("%d marks wait for the log, %d of them settled, want %d and %d", got, g.i.settled.Len(), n, settled)
	}
}

// itself is the answer of a URL that redirects to itself.
const itself = `,"redirectHasExtraInfo":false,"redirectResponse":{"url":"http://x/me","status":302,"headers":{}}`

// The hold is on the request's entry whether the pause or the request's event
// comes first, with each way it ends and how long it lasted.
func TestHoldStates(t *testing.T) {
	for _, c := range []struct {
		state           string
		mocked, blocked bool
	}{
		{holdContinued, false, false}, {holdFulfilled, true, false}, {holdFailed, false, true},
		{holdTimedOut, false, false}, {holdCanceled, false, false}, {holdCleared, false, false},
	} {
		for _, early := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, paused first %t", c.state, early), func(t *testing.T) {
				g := newHoldRig(t, NetworkLogConfig{})
				plain := 0
				if !early {
					g.fetch("r")
					plain = g.l.bytes
				}
				m := g.hold("r", "http://x/r", false)
				if early {
					g.wantUnheard(1, 0)
					g.fetch("r")
				}
				g.wantUnheard(0, 0)
				before := g.entries()
				if h := before[0].Hold; h == nil || *h != (netHold{Name: "h", State: holdHeld}) {
					t.Fatalf("the hold: %+v", h)
				}
				if want := plain + len("h") + len(holdHeld); !early && g.l.bytes != want {
					t.Errorf("the ring counts %d bytes, want %d", g.l.bytes, want)
				}
				if got := before[0].textSize() + entryOverhead; g.l.bytes != got {
					t.Errorf("the ring counts %d bytes of an entry of %d", g.l.bytes, got)
				}
				m.since = m.since.Add(-3 * time.Second)
				if g.i.setHold(m, c.state) {
					t.Error("a request that runs is over")
				}
				e := g.entries()[0]
				if e.Hold.State != c.state || e.Hold.Name != "h" || e.Hold.HeldMs == nil || *e.Hold.HeldMs < 3000 || *e.Hold.HeldMs > 60_000 {
					t.Errorf("the hold: %+v", e.Hold)
				}
				if e.Mocked != c.mocked || e.Blocked != c.blocked {
					t.Errorf("mocked %t, blocked %t", e.Mocked, e.Blocked)
				}
				if before[0].Hold.State != holdHeld || before[0].Hold.HeldMs != nil {
					t.Error("a copy taken earlier changed")
				}
				if got := e.textSize() + entryOverhead; g.l.bytes != got {
					t.Errorf("the ring counts %d bytes of an entry of %d", g.l.bytes, got)
				}
				// The outcome has the marks and no hold.
				g.respond("s1", "r", 200, "")
				g.emit("s1", "Network.loadingFailed", `{"requestId":"r","errorText":"x"}`)
				got := g.entries()
				if got[1].Mocked != c.mocked || got[2].Mocked != c.mocked || got[2].Blocked != c.blocked {
					t.Errorf("the outcome's marks: %+v", got[1:])
				}
				g.wantHolds(c.state)
			})
		}
	}
}

// An entry with its hold as an answer writes it.
func TestHoldJSON(t *testing.T) {
	g := newHoldRig(t, NetworkLogConfig{})
	g.fetch("a")
	m := g.hold("b", "http://x/b", false)
	g.fetch("b")
	read := func(n int) string {
		t.Helper()
		e := g.entries()[n]
		data, err := json.Marshal(&e)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	if got := read(0); strings.Contains(got, "hold") {
		t.Errorf("a request with no hold: %s", got)
	}
	if got := read(1); !strings.Contains(got, `"hold":{"name":"h","state":"held"}`) {
		t.Errorf("a held request: %s", got)
	}
	g.i.setHold(m, holdTimedOut)
	if got := read(1); !strings.Contains(got, `"hold":{"name":"h","state":"timedOut","heldMs":`) {
		t.Errorf("a request the timeout let go: %s", got)
	}
}

// Each hop of a redirect has its own hold or none.
func TestHoldRedirects(t *testing.T) {
	g := newHoldRig(t, NetworkLogConfig{})
	g.send("s1", "r", "http://x/a", "Fetch", "T1", "L1", "")
	first := g.hold("r", "http://x/a", false)
	g.i.setHold(first, holdFulfilled)
	g.send("s1", "r", "http://x/b", "Fetch", "T1", "L1", redirect)
	g.wantHolds("fulfilled -")
	if got := g.entries(); got[2].Mocked {
		t.Error("a hop has the mark of the one before it")
	}
	// A state that comes once the log is at the next hop.
	g.i.setHold(first, holdContinued)
	g.wantHolds("continued -")
	if got := g.entries(); got[0].Mocked || !got[1].Mocked {
		t.Errorf("the first hop's marks: %+v", got[:2])
	}
	// The next hop pauses before its event.
	third := g.hold("r", "http://x/c", true)
	g.wantHolds("continued -")
	g.send("s1", "r", "http://x/c", "Fetch", "T1", "L1", redirect)
	g.wantHolds("continued - held")
	g.i.setHold(third, holdFailed)
	g.wantHolds("continued - failed")

	// A URL that redirects to itself: the second hop pauses before its event,
	// after it, or before the log hears of any.
	for i, when := range []string{"before", "after", "unheard"} {
		id := fmt.Sprint("me", i)
		g.l.clear()
		one := g.mark(id, "http://x/me", false)
		two := g.mark(id, "http://x/me", true)
		if when != "unheard" {
			g.send("s1", id, "http://x/me", "Fetch", "T1", "L1", "")
		}
		g.i.setHold(one, holdHeld)
		g.i.setHold(one, holdContinued)
		if when != "after" {
			g.i.setHold(two, holdHeld)
		}
		if when == "unheard" {
			g.wantUnheard(2, 1)
			g.send("s1", id, "http://x/me", "Fetch", "T1", "L1", "")
		}
		g.wantHolds("continued")
		g.send("s1", id, "http://x/me", "Fetch", "T1", "L1", itself)
		if when == "after" {
			g.wantHolds("continued -")
			g.i.setHold(two, holdHeld)
		}
		g.wantHolds("continued held")
		g.wantUnheard(0, 0)
	}
}

// A hold that took a request the page has given up by then is told so.
func TestHoldOfARequestThatIsOver(t *testing.T) {
	g := newHoldRig(t, NetworkLogConfig{})
	g.fetch("r")
	g.emit("s1", "Network.loadingFailed", `{"requestId":"r","errorText":"net::ERR_ABORTED","canceled":true}`)
	m := g.mark("r", "http://x/r", false)
	if !g.i.setHold(m, holdHeld) {
		t.Error("a request that is over is not said to be")
	}
	g.wantHolds("held")
	g.i.setHold(m, holdCanceled)
	g.wantHolds("canceled")
	// The next hop of a redirect, which the log does not hear of any more.
	if !g.i.setHold(g.mark("r", "http://x/next", true), holdHeld) {
		t.Error("the next hop of a request that is over is not")
	}
	g.wantHolds("canceled")
	// Another request.
	if g.i.setHold(g.mark("r2", "http://x/r", false), holdHeld) {
		t.Error("a request the log has not heard of is over")
	}
	// The entries are gone, and with them the request.
	g.l.clear()
	if g.i.setHold(m, holdContinued) {
		t.Error("a request the log forgot is over")
	}
	g.wantHolds("")
}

// A release the browser refused: the request is held again, and has no mark of
// the answer it did not get. A mock's mark is not the hold's to take.
func TestHoldAgainAfterARefusal(t *testing.T) {
	for _, state := range []string{holdFulfilled, holdFailed} {
		for _, early := range []bool{true, false} {
			g := newHoldRig(t, NetworkLogConfig{})
			if !early {
				g.fetch("r")
			}
			m := g.hold("r", "http://x/r", false)
			g.i.setHold(m, state)
			if early {
				g.wantUnheard(1, 1)
			}
			g.i.setHold(m, holdHeld)
			if early {
				g.wantUnheard(1, 0)
				g.fetch("r")
			}
			if e := g.entries()[0]; e.Mocked || e.Blocked || !e.Hold.is(holdHeld) || e.Hold.HeldMs != nil {
				t.Errorf("%s, paused first %t: %+v, hold %+v", state, early, e, e.Hold)
			}
			g.l.mark("r", "http://x/r", false, true, false)
			g.i.setHold(m, holdContinued)
			if e := g.entries()[0]; !e.Mocked || !e.Hold.is(holdContinued) {
				t.Errorf("continued into a mock: %+v, hold %+v", e, e.Hold)
			}
		}
	}
}

// Marks that wait for the log: every held request's, however many, and the
// newest 1000 of the settled ones.
func TestHoldsTheLogHasNotHeardOf(t *testing.T) {
	g := newHoldRig(t, NetworkLogConfig{})
	const extra = 5
	url := func(id string) string { return "http://x/" + id }
	for n := range maxSettledMarks + extra {
		id := fmt.Sprint("held", n)
		g.hold(id, url(id), false)
	}
	g.wantUnheard(maxSettledMarks+extra, 0)
	for n := range maxSettledMarks + extra {
		id := fmt.Sprint("done", n)
		g.i.setHold(g.hold(id, url(id), false), holdContinued)
	}
	g.wantUnheard(2*maxSettledMarks+extra, maxSettledMarks)
	// One the log knows takes no other's place.
	g.fetch("known")
	g.i.setHold(g.hold("known", url("known"), false), holdContinued)
	g.wantUnheard(2*maxSettledMarks+extra, maxSettledMarks)
	g.l.clear()
	for _, id := range []string{"held0", fmt.Sprint("done", extra-1), fmt.Sprint("done", extra)} {
		g.fetch(id)
	}
	g.wantHolds("held - continued")
	g.wantUnheard(2*maxSettledMarks+extra-2, maxSettledMarks-1)
	// One with no network id cannot be found.
	g.hold("", url("none"), false)
	g.wantUnheard(2*maxSettledMarks+extra-2, maxSettledMarks-1)
}

// A hold beside a log that is closed, or none.
func TestHoldWithoutALog(t *testing.T) {
	g := newHoldRig(t, NetworkLogConfig{})
	g.fetch("r")
	g.l.close()
	g.hold("r", "http://x/r", false)
	i := startInterceptor(&recordingClient{postingClient: g.f}, nil)
	defer i.stop()
	if i.setHold(g.mark("r", "http://x/r", false), holdHeld) {
		t.Error("over, with no log to say so")
	}
}

// overWatch notes the requests it is told are over.
type overWatch struct{ told []string }

func (w *overWatch) recorded(*netRecord, *netEntry) {}
func (w *overWatch) flight(*netRecord, bool)        {}
func (w *overWatch) ended(*netTab, error) bool      { return false }
func (w *overWatch) over(rec *netRecord, canceled bool) {
	s := rec.id
	if canceled {
		s += " canceled"
	}
	w.told = append(w.told, s)
}

func (g *logRig) watchOver() *overWatch {
	w := &overWatch{}
	g.l.mu.Lock()
	defer g.l.mu.Unlock()
	g.l.watch(w, nil)
	return w
}

// A watch is told once that a request is over, whatever ended it, and that the
// page canceled it when Chrome says so alone.
func TestHoldOver(t *testing.T) {
	const failed = `{"requestId":"r","errorText":"net::ERR_FAILED"}`
	const canceled = `{"requestId":"r","errorText":"net::ERR_ABORTED","canceled":true}`
	fetch := func(g *holdRig) { g.fetch("r") }
	source := func(g *holdRig) { g.send("s1", "r", "http://x/r", "EventSource", "T1", "L1", "") }
	worker := func(g *holdRig) {
		g.attach("s1", "w1", "W1", "worker")
		g.send("w1", "r", "http://x/r", "Fetch", "", "", "")
	}
	frame := func(g *holdRig) {
		g.emit("s1", "Page.frameAttached", `{"frameId":"F1","parentFrameId":"T1"}`)
		g.send("s1", "r", "http://x/r", "Fetch", "F1", "LF", "")
	}
	for name, c := range map[string]struct {
		start, end func(g *holdRig)
		want       string
	}{
		"finished":          {fetch, func(g *holdRig) { g.respond("s1", "r", 200, ""); g.finish("s1", "r") }, "r"},
		"failed":            {fetch, func(g *holdRig) { g.emit("s1", "Network.loadingFailed", failed) }, "r"},
		"canceled":          {fetch, func(g *holdRig) { g.emit("s1", "Network.loadingFailed", canceled) }, "r canceled"},
		"stream ended":      {source, func(g *holdRig) { g.finish("s1", "r") }, "r"},
		"stream canceled":   {source, func(g *holdRig) { g.emit("s1", "Network.loadingFailed", canceled) }, "r canceled"},
		"stream left":       {source, func(g *holdRig) { g.navigated("s1", "T1", "", "L2") }, "r"},
		"page left":         {fetch, func(g *holdRig) { g.navigated("s1", "T1", "", "L2") }, "r"},
		"frame removed":     {frame, func(g *holdRig) { g.emit("s1", "Page.frameDetached", `{"frameId":"F1","reason":"remove"}`) }, "r"},
		"worker ended":      {worker, func(g *holdRig) { g.detach("s1", "w1") }, "r"},
		"tab closed":        {fetch, func(g *holdRig) { g.detach("", "s1") }, "r"},
		"tab crashed":       {fetch, func(g *holdRig) { g.emit("", "Target.targetCrashed", `{"targetId":"T1"}`) }, "r"},
		"script's target":   {fetch, func(g *holdRig) { g.emit("", "Target.targetDestroyed", `{"targetId":"r"}`) }, "r"},
		"id used again":     {fetch, func(g *holdRig) { g.send("s1", "r", "http://x/other", "Fetch", "T1", "L1", "") }, "r"},
		"socket closed":     {func(g *holdRig) { g.emit("s1", "Network.webSocketCreated", `{"requestId":"r","url":"ws://x/"}`) }, func(g *holdRig) { g.emit("s1", "Network.webSocketClosed", `{"requestId":"r"}`) }, "r"},
		"left, then failed": {fetch, func(g *holdRig) { g.navigated("s1", "T1", "", "L2"); g.emit("s1", "Network.loadingFailed", canceled) }, "r"},
	} {
		t.Run(name, func(t *testing.T) {
			g := newHoldRig(t, NetworkLogConfig{})
			w := g.watchOver()
			c.start(g)
			if len(w.told) != 0 {
				t.Fatalf("told %q before the end", w.told)
			}
			c.end(g)
			if got := strings.Join(w.told, ", "); got != c.want {
				t.Fatalf("told %q, want %q", got, c.want)
			}
			if name == "id used again" {
				return // the id is another request's now
			}
			g.emit("s1", "Network.loadingFailed", canceled)
			g.navigated("s1", "T1", "", "L3")
			if len(w.told) != 1 {
				t.Errorf("told again: %q", w.told)
			}
		})
	}
}

// A redirect is no end, a stream that starts is none, and neither is a request
// the log stops following at a limit.
func TestHoldNotOver(t *testing.T) {
	g := newHoldRig(t, NetworkLogConfig{})
	w := g.watchOver()
	g.send("s1", "r", "http://x/a", "Fetch", "T1", "L1", "")
	g.send("s1", "r", "http://x/b", "Fetch", "T1", "L1", redirect)
	g.fetch("stream")
	g.emit("s1", "Network.responseReceived", `{"requestId":"stream","response":{"status":200,"headers":{},"mimeType":"text/event-stream"}}`)
	for n := range maxLiveRecords - 1 {
		g.fetch(fmt.Sprint("m", n))
	}
	if g.l.records["r"] != nil || g.l.records["stream"] == nil {
		t.Fatal("the oldest request is still followed, or the next is not")
	}
	g.emit("s1", "Network.loadingFailed", `{"requestId":"r","canceled":true}`)
	if len(w.told) != 0 {
		t.Errorf("told %q", w.told)
	}
	g.finish("s1", "stream")
	if !slices.Equal(w.told, []string{"stream"}) {
		t.Errorf("told %q", w.told)
	}
}

// The hold's state and the request's events come at once, from goroutines of
// their own: the entry ends with the last state.
func TestHoldBesideTheLog(t *testing.T) {
	g := newHoldRig(t, NetworkLogConfig{})
	const requests = 200
	var wg sync.WaitGroup
	for n := range requests {
		id := fmt.Sprint("r", n)
		wg.Add(1)
		go func() {
			defer wg.Done()
			m := g.mark(id, "http://x/"+id, false)
			g.i.setHold(m, holdHeld)
			g.i.setHold(m, holdContinued)
		}()
		g.fetch(id)
	}
	wg.Wait()
	if got := strings.Count(g.holds(), holdContinued); got != requests {
		t.Errorf("%d of %d entries have the last state", got, requests)
	}
	g.wantUnheard(0, 0)
}
