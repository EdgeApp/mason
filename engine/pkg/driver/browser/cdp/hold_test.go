package cdp

// maestro-d: the holds (hold.go) against a fake browser's connection, which
// sets the order of what a real one does as it comes.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// heldRig is a driver on a fake browser with one tab, T1: go-rod's session on
// it is s1, and the recorder's rec1.
type heldRig struct {
	*fetchRig
	d *Driver
}

func newHeldRig(t *testing.T, keep ...NetworkLogConfig) *heldRig {
	t.Helper()
	g := &heldRig{fetchRig: newFetchRig(t, keep...)}
	rec := startRecorder(g.client, g.l, nil, func(context.Context) {})
	t.Cleanup(rec.stop)
	t.Cleanup(g.i.close) // ends the timers
	g.d = &Driver{netlog: g.l, fetch: g.i, recorder: rec, stopCh: make(chan struct{}), config: Config{Headless: true}}
	g.newTab("1")
	return g
}

// newTab opens the tab T<n>, with its page loaded.
func (g *heldRig) newTab(n string) {
	g.t.Helper()
	g.chrome.announce("", "rec"+n, "T"+n, "page")
	g.event("rec"+n, "Page.frameNavigated", `{"frame":{"id":"T%s","loaderId":"L1"}}`, n)
	eventually(g.t, "the tab", func() bool {
		g.l.mu.Lock()
		defer g.l.mu.Unlock()
		return g.l.frames["T"+n] != nil && g.l.frames["T"+n].loader == "L1"
	})
}

func (g *fetchRig) event(session, method, params string, args ...any) {
	g.chrome.out <- fmt.Appendf(nil, `{"method":%q,"sessionId":%q,"params":%s}`, method, session, fmt.Sprintf(params, args...))
}

// hold arms the hold name in the tab T1, for http://x/<path>.
func (g *heldRig) hold(name, path, count string) {
	g.t.Helper()
	g.arm(&networkHold{name: name, tab: "T1", session: "s1", url: "*/" + path, all: count == flow.HoldAll, timeout: time.Minute})
}

func (g *heldRig) arm(h *networkHold) {
	g.t.Helper()
	if err := g.i.arm(context.Background(), h); err != nil {
		g.t.Fatal(err)
	}
}

// sent has the log hear of the request id to path, and over that it is over.
func (g *heldRig) sent(id, path string) {
	g.event("rec1", "Network.requestWillBeSent",
		`{"requestId":%q,"frameId":"T1","loaderId":"L1","type":"Fetch","timestamp":10,"request":{"url":%q,"method":"GET","headers":{}}}`, "n"+id, "http://x/"+path)
}

func (g *heldRig) over(id string, canceled bool) {
	g.event("rec1", "Network.loadingFailed", `{"requestId":%q,"errorText":"net::ERR_ABORTED","canceled":%t}`, "n"+id, canceled)
}

// has are the network ids, without their n, of what the hold name has now.
func (g *heldRig) has(name string) string {
	g.i.mu.Lock()
	defer g.i.mu.Unlock()
	h := g.i.find(name)
	if h == nil {
		return "no hold"
	}
	var ids []string
	for _, r := range h.held {
		ids = append(ids, strings.TrimPrefix(r.mark.id, "n"))
	}
	return strings.Join(ids, " ")
}

func (g *heldRig) wantHas(name, want string) {
	g.t.Helper()
	for start := time.Now(); g.has(name) != want; time.Sleep(time.Millisecond) {
		if time.Since(start) > 10*time.Second {
			g.t.Fatalf("the hold %s has %q, want %q", name, g.has(name), want)
		}
	}
}

// state is what the log shows of the hold of the request id, "" for none.
func (g *heldRig) state(id string) string {
	found, _, _, _ := g.l.snapshot(networkFilter{types: []string{entryRequest}}, 1<<40)
	for _, e := range slices.Backward(found) {
		if e.RequestID == "n"+id && e.Hold != nil {
			return e.Hold.State
		}
	}
	return ""
}

func (g *heldRig) wantState(id, want string) {
	g.t.Helper()
	for start := time.Now(); g.state(id) != want; time.Sleep(time.Millisecond) {
		if time.Since(start) > 10*time.Second {
			g.t.Fatalf("the log shows request %s as %q, want %q", id, g.state(id), want)
		}
	}
}

func (g *heldRig) wait(name string, index, ms int) *core.CommandResult {
	return g.d.WaitForHeldRequest(&flow.WaitForHeldRequestStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForHeldRequest, TimeoutMs: ms}, Name: name, Index: index}, core.MaxNetworkData)
}

func (g *heldRig) release(step flow.ReleaseNetworkStep) *core.CommandResult {
	step.StepType = flow.StepReleaseNetwork
	return g.d.ReleaseNetwork(&step)
}

func releaseOf(name string) flow.ReleaseNetworkStep { return flow.ReleaseNetworkStep{Name: name} }

func (g *heldRig) wantReleased(r *core.CommandResult, want int) {
	g.t.Helper()
	if !r.Success {
		g.t.Fatal(r.Error)
	}
	if got := r.Data.(*core.NetworkReleaseResult).Released; got != want {
		g.t.Errorf("released %d, want %d", got, want)
	}
}

// wantError wants r to have failed with an error that has each of parts.
func wantError(t *testing.T, r *core.CommandResult, parts ...string) {
	t.Helper()
	if r.Success {
		t.Errorf("no error, want %q", parts)
		return
	}
	for _, part := range parts {
		if !strings.Contains(r.Error.Error(), part) {
			t.Errorf("the error %q lacks %q", r.Error, part)
		}
	}
}

// answerOnce has Chrome take the first call for each paused request on s1, and
// answer any later one that it has it no more.
func (g *fetchRig) answerOnce() {
	taken := map[string]bool{}
	g.chrome.refuses(func(c fakeCall) error {
		var p struct{ RequestID string }
		if _ = json.Unmarshal(c.Params, &p); p.RequestID == "" {
			return nil
		}
		if taken[p.RequestID] {
			return errInterceptionGone
		}
		taken[p.RequestID] = true
		return nil
	})
}

// The whole of a hold: the request is held, seen, and released, and then
// interception is off again.
func TestHoldAndRelease(t *testing.T) {
	g := newHeldRig(t, NetworkLogConfig{MaxPayloadBytes: 5})
	g.hold("save", "a*", flow.HoldOne)
	g.sent("1", "a")
	g.event("s1", "Fetch.requestPaused", `{"requestId":"1","networkId":"n1","request":{"url":"http://x/a","method":"POST","headers":{"X-Key":"k"},"postData":"1234567","hasPostData":true}}`)
	for range 2 { // it can be repeated
		r := g.wait("save", 0, 10_000)
		if !r.Success {
			t.Fatal(r.Error)
		}
		got, _ := json.Marshal(r.Data)
		if want := `{"url":"http://x/a","method":"POST","headers":{"X-Key":"k"},"postData":"12345","postDataTruncated":true}`; string(got) != want {
			t.Errorf("held %s, want %s", got, want)
		}
	}
	if got := g.state("1"); got != holdHeld {
		t.Errorf("the log shows %q", got)
	}
	if got := g.answers("s1", "1"); got != nil {
		t.Errorf("the held request got %v", got)
	}
	// With no room left for the data, the body stays out.
	r := g.d.WaitForHeldRequest(&flow.WaitForHeldRequestStep{Name: "save"}, 0)
	if h := r.Data.(*core.HeldRequest); h.PostData != nil || !h.PostDataTruncated || h.URL == "" {
		t.Errorf("with no room: %+v", h)
	}
	g.wantReleased(g.release(releaseOf("save")), 1)
	if got := g.state("1"); got != holdContinued {
		t.Errorf("the log shows %q once it is released", got)
	}
	g.wantAnswers("s1", "1", "continue")
	eventually(t, "interception to go off", func() bool { return g.count("s1", "Fetch.disable") == 1 })
	wantError(t, g.release(releaseOf("save")), `"save" is over`, whyReleased)
	wantError(t, g.wait("save", 0, 10_000), `"save" is over`, whyReleased)
	wantError(t, g.wait("other", 0, 10_000), `no hold named "other"`)
	wantError(t, g.release(releaseOf("other")), `no hold named "other"`)
	// A body Chrome left out of its event, and an event that cannot be read.
	out := captureLog(t)
	g.hold("rest", "a?*", flow.HoldAll)
	g.event("s1", "Fetch.requestPaused", `{"requestId":"5","request":{"url":"http://x/a?t=secret","method":"POST","hasPostData":true}}`)
	g.event("s1", "Fetch.requestPaused", `{"requestId":"6","request":{"url":"http://x/a?t=secret","method":"POST","headers":7}}`)
	for index := range 2 {
		r := g.wait("rest", index, 10_000)
		if !r.Success {
			t.Fatal(r.Error)
		}
		if h := r.Data.(*core.HeldRequest); h.PostData != nil || h.PostDataTruncated != (index == 0) || h.Headers == nil {
			t.Errorf("request %d: %+v", index, h)
		}
	}
	if text := out.String(); !strings.Contains(text, "held without all of its data") || strings.Contains(text, "secret") {
		t.Errorf("the log: %s", text)
	}
}

// What the page gives up is posted on at once. The state is canceled when the
// page canceled it, whatever Chrome answers, and otherwise when Chrome has it no
// more. A hold of count 1 then takes the next.
func TestHoldOfARequestThePageGivesUp(t *testing.T) {
	for _, c := range []struct {
		name     string
		canceled bool
		answer   error
		want     string
		why      string
	}{
		{"canceled, taken", true, nil, holdCanceled, whyCanceled},
		{"canceled, gone", true, errInterceptionGone, holdCanceled, whyCanceled},
		{"canceled, session gone", true, rodcdp.ErrSessionNotFound, holdCanceled, ""},
		{"canceled, refused", true, errors.New("no"), holdCanceled, whyCanceled},
		{"left, taken", false, nil, holdContinued, whyLeft},
		{"left, gone", false, errInterceptionGone, holdCanceled, whyCanceled},
		{"left, session gone", false, rodcdp.ErrSessionNotFound, holdContinued, ""},
		{"left, refused", false, errors.New("no"), holdContinued, whyLeft},
	} {
		for _, early := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, over first %t", c.name, early), func(t *testing.T) {
				g := newHeldRig(t)
				g.hold("h", "a", flow.HoldOne)
				g.chrome.refuses(func(call fakeCall) error {
					if call.Method == "Fetch.continueRequest" {
						return c.answer
					}
					return nil
				})
				g.sent("1", "a")
				if early {
					g.over("1", c.canceled)
				}
				g.pause("s1", "1", "a")
				if !early {
					g.wantHas("h", "1")
					g.over("1", c.canceled)
				}
				g.wantAnswers("s1", "1", "continue")
				g.wantState("1", c.want)
				if c.why == "" { // the session's end is the tab's
					eventually(t, "Chrome's answer", func() bool {
						g.i.mu.Lock()
						defer g.i.mu.Unlock()
						return g.i.find("h").ended != ""
					})
					wantError(t, g.release(releaseOf("h")), "is over", whyClosed)
					return
				}
				eventually(t, "the answer", func() bool { return strings.Contains(g.release(releaseOf("h")).Error.Error(), c.why) })
				wantError(t, g.wait("h", 0, 20), "within the timeout of 20ms", c.why)
				g.pause("s1", "2", "a")
				g.wantHas("h", "2")
			})
		}
	}
}

// The repeat of a request can pause before the log hears that the first one is
// over: it waits for that, though not for long.
func TestHoldTakesTheRepeatThatPausesFirst(t *testing.T) {
	t.Run("over in time", func(t *testing.T) {
		shorten(t, &fullHoldWait, time.Hour)
		g := newHeldRig(t)
		g.hold("h", "a", flow.HoldOne)
		g.sent("1", "a")
		for _, id := range []string{"1", "2", "3"} {
			g.pause("s1", id, "a")
		}
		g.over("1", true)
		g.wantHas("h", "2")
		g.wantAnswers("s1", "1", "continue")
		if got := g.answers("s1", "3"); got != nil {
			t.Errorf("the third request got %v", got)
		}
		// The third goes on as soon as the hold is over.
		g.wantReleased(g.release(releaseOf("h")), 1)
		g.wantAnswers("s1", "3", "continue")
		if got := g.state("3"); got != "" {
			t.Errorf("the log shows the third as %s", got)
		}
	})
	t.Run("not over", func(t *testing.T) {
		shorten(t, &fullHoldWait, 30*time.Millisecond)
		g := newHeldRig(t)
		g.hold("h", "a", flow.HoldOne)
		g.mock("s1", mockStep("*/a"))
		g.pause("s1", "1", "a")
		g.pause("s1", "2", "a")
		g.wantAnswers("s1", "2", "fulfill") // by the rules
		g.wantHas("h", "1")
	})
	t.Run("given up itself", func(t *testing.T) {
		shorten(t, &fullHoldWait, time.Hour)
		g := newHeldRig(t)
		g.hold("h", "a", flow.HoldOne)
		g.pause("s1", "1", "a")
		g.sent("2", "a")
		g.pause("s1", "2", "a")
		g.over("2", true)
		g.wantAnswers("s1", "2", "continue")
		g.wantHas("h", "1")
	})
	t.Run("another hold has room", func(t *testing.T) {
		shorten(t, &fullHoldWait, time.Hour)
		g := newHeldRig(t)
		g.hold("first", "a", flow.HoldOne)
		g.hold("second", "a", flow.HoldOne)
		g.pause("s1", "1", "a")
		g.pause("s1", "2", "a")
		g.wantHas("first", "1")
		g.wantHas("second", "2")
		// Settled in reverse.
		g.wantReleased(g.release(releaseOf("second")), 1)
		g.wantAnswers("s1", "2", "continue")
		if got := g.answers("s1", "1"); got != nil {
			t.Errorf("the first request got %v", got)
		}
		if got := g.count("s1", "Fetch.disable"); got != 0 {
			t.Error("interception went off with a hold in force")
		}
	})
}

// A release Chrome refuses leaves the request held, and its timeout running.
func TestHoldReleaseRefused(t *testing.T) {
	out := captureLog(t)
	g := newHeldRig(t)
	g.arm(&networkHold{name: "h", tab: "T1", session: "s1", url: "*/a", timeout: time.Minute})
	g.chrome.refuses(func(c fakeCall) error {
		if c.Method == "Fetch.fulfillRequest" {
			return &rodcdp.Error{Code: -32602, Message: "Invalid header: X-Key: header-secret"}
		}
		return nil
	})
	g.sent("1", "a")
	g.pause("s1", "1", "a")
	g.wantHas("h", "1")
	r := g.release(flow.ReleaseNetworkStep{Name: "h", Action: flow.ReleaseFulfill, Response: &flow.NetworkResponseSpec{Headers: map[string]string{"X-Key": "header-secret"}}})
	wantError(t, r, "refused", "Invalid header", "stay held")
	if strings.Contains(r.Error.Error(), "secret") || strings.Contains(out.String(), "secret") {
		t.Errorf("a header's value is told: %v, %s", r.Error, out.String())
	}
	g.wantHas("h", "1")
	if got := g.state("1"); got != holdHeld {
		t.Errorf("the log shows %q", got)
	}
	g.i.mu.Lock()
	running := g.i.find("h").held[0].timer.Reset(0)
	g.i.mu.Unlock()
	if !running {
		t.Error("the timeout does not run on")
	}
	g.wantState("1", holdTimedOut)
	g.wantAnswers("s1", "1", "fulfill", "continue")
	wantError(t, g.wait("h", 0, 10_000), "is over", whyTimedOut)
	wantError(t, g.release(releaseOf("h")), "is over", whyTimedOut)
}

// A release that Chrome answers in part ends at its bound, and the rest stay
// held until an answer or their timeout.
func TestHoldReleaseAnsweredInPart(t *testing.T) {
	shorten(t, &recordCallWait, 300*time.Millisecond)
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldAll)
	for _, id := range []string{"1", "2", "3"} {
		g.sent(id, "a")
		g.pause("s1", id, "a")
	}
	g.wantHas("h", "1 2 3")
	// Chrome answers the first and then nothing.
	g.chrome.refuses(func(c fakeCall) error {
		if strings.Contains(string(c.Params), `"1"`) {
			g.chrome.session("s1").held = true
		}
		return nil
	})
	start := time.Now()
	r := g.release(releaseOf("h"))
	if took := time.Since(start); took < recordCallWait || took > 10*recordCallWait {
		t.Errorf("the release took %s", took)
	}
	wantError(t, r, "released 1 of 3 requests", "not answered for 2")
	g.wantHas("h", "2 3")
	g.i.mu.Lock()
	for _, held := range g.i.find("h").held {
		if !held.timer.Stop() {
			t.Error("a request that stays held has no timer")
		}
	}
	g.i.mu.Unlock()
	g.chrome.refuses(nil)
	g.chrome.release("s1")
	g.wantHas("h", "")
	g.wantState("2", holdContinued)
	g.wantState("3", holdContinued)
	// A hold of count all goes on.
	g.pause("s1", "4", "a")
	g.wantHas("h", "4")
}

// Releases that fulfil share one copy of the body, and the wait for them grows
// with what they weigh.
func TestHoldFulfillBurst(t *testing.T) {
	shorten(t, &recordCallWait, 50*time.Millisecond)
	g := newHeldRig(t)
	const requests, size = 16, maxAnswerBytes / 8
	g.hold("h", "a", flow.HoldAll)
	for n := range requests {
		g.pause("s1", fmt.Sprint(n), "a")
	}
	eventually(t, "the requests to be held", func() bool { return len(strings.Fields(g.has("h"))) == requests })
	wantNothingHeld(t, g.socket)
	g.chrome.gate.Lock()
	start := time.Now()
	done := make(chan *core.CommandResult, 1)
	go func() {
		done <- g.release(flow.ReleaseNetworkStep{Name: "h", Action: flow.ReleaseFulfill, Response: &flow.NetworkResponseSpec{Body: strings.Repeat("b", size)}})
	}()
	each := int64(base64.StdEncoding.EncodedLen(size))
	eventually(t, "the answers to wait", func() bool { _, bytes := g.socket.held(); return bytes == requests*each })
	bodies := map[*byte]int{}
	g.i.mu.Lock()
	for _, q := range g.i.queued {
		bodies[&q.params.Body[0]]++
	}
	g.i.mu.Unlock()
	if len(bodies) != 1 {
		t.Errorf("the calls have %d copies of the body", len(bodies))
	}
	// Chrome takes none of them: the release gives up after the time that the
	// bodies need on the connection, and not after its own bound.
	r := <-done
	wantError(t, r, "released 0 of 16 requests", "not answered for 16")
	if took, want := time.Since(start), recordCallWait+loadAllowance(requests*each); took < want {
		t.Errorf("the release took %s, want at least %s", took, want)
	}
	g.chrome.gate.Unlock()
	g.wantHas("h", "")
	wantNothingHeld(t, g.socket)
}

// The bound on how many requests a session holds, with a burst that the log
// hears of only in part before it pauses.
func TestHoldLimitOfRequests(t *testing.T) {
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldAll)
	for n := range maxHeld + 1 {
		if id := fmt.Sprint(n); n < maxHeld/2 {
			g.pause("s1", id, "a")
		} else {
			g.sent(id, "a")
			g.pause("s1", id, "a")
		}
	}
	g.wantAnswers("s1", fmt.Sprint(maxHeld), "continue")
	for n := range maxHeld / 2 {
		g.sent(fmt.Sprint(n), "a")
	}
	g.wantState(fmt.Sprint(maxHeld/2-1), holdHeld)
	if got := len(strings.Fields(g.has("h"))); got != maxHeld {
		t.Fatalf("%d requests are held", got)
	}
	found, _, _, _ := g.l.snapshot(networkFilter{}, 1<<40)
	held := 0
	for _, e := range found {
		if e.Hold.is(holdHeld) {
			held++
		}
	}
	if held != maxHeld {
		t.Errorf("%d entries read held", held)
	}
	wantError(t, g.wait("h", maxHeld, 20), "1 matching request went on", "at most 1000 requests")
	before := g.count("s1", "Fetch.continueRequest")
	g.wantReleased(g.release(releaseOf("h")), maxHeld)
	if got := g.count("s1", "Fetch.continueRequest") - before; got != maxHeld {
		t.Errorf("the release posted %d calls", got)
	}
	// What no hold matches costs one call each.
	g.hold("h", "a", flow.HoldOne)
	before = g.count("s1", "Fetch.continueRequest")
	for n := range 1000 {
		g.pause("s1", fmt.Sprint("b", n), "b")
	}
	eventually(t, "the calls", func() bool { return g.count("s1", "Fetch.continueRequest")-before >= 1000 })
	wantNothingHeld(t, g.socket)
	if got := g.count("s1", "Fetch.continueRequest") - before; got != 1000 {
		t.Errorf("1000 requests cost %d calls", got)
	}
}

// The bound on their size, which counts what waits for a full hold too.
func TestHoldLimitOfBytes(t *testing.T) {
	shorten(t, &fullHoldWait, time.Hour)
	g := newHeldRig(t, NetworkLogConfig{MaxBytes: 1000, MaxPayloadBytes: 400})
	g.hold("h", "a", flow.HoldOne)
	for _, id := range []string{"1", "2", "3"} {
		g.event("s1", "Fetch.requestPaused", `{"requestId":%q,"networkId":%q,"request":{"url":"http://x/a","method":"POST","headers":{},"postData":%q}}`, id, "n"+id, strings.Repeat("p", 5000))
	}
	g.wantAnswers("s1", "3", "continue")
	g.i.mu.Lock()
	if g.i.bytes != 2*(400+len("http://x/a")) || len(g.i.waiting) != 1 {
		t.Errorf("%d bytes are held, and %d requests wait", g.i.bytes, len(g.i.waiting))
	}
	g.i.mu.Unlock()
	wantError(t, g.wait("h", 1, 20), "one request at a time")
	g.wantReleased(g.release(releaseOf("h")), 1)
	wantError(t, g.release(releaseOf("h")), "1 matching request went on", "at most 1000 bytes")
	g.wantAnswers("s1", "2", "continue")
	g.i.mu.Lock()
	defer g.i.mu.Unlock()
	if g.i.bytes != 0 || len(g.i.requests) != 0 || len(g.i.byID) != 0 {
		t.Errorf("%d bytes of %d requests, %d ids are left", g.i.bytes, len(g.i.requests), len(g.i.byID))
	}
}

// Only the newest holds that are over are remembered, with no request data.
func TestHoldsThatAreOver(t *testing.T) {
	g := newHeldRig(t)
	for n := range maxEndedHolds + 1 {
		name := fmt.Sprint("h", n)
		g.hold(name, "a", flow.HoldOne)
		g.pause("s1", name, "a")
		g.wantHas(name, name)
		g.wantReleased(g.release(releaseOf(name)), 1)
	}
	wantError(t, g.release(releaseOf("h0")), "no hold named")
	wantError(t, g.release(releaseOf("h1")), whyReleased)
	g.i.mu.Lock()
	if len(g.i.past) != maxEndedHolds || len(g.i.holds) != 0 {
		t.Errorf("%d holds are remembered, %d in force", len(g.i.past), len(g.i.holds))
	}
	for _, h := range g.i.past {
		if h.url != "" || h.method != "" || len(h.held) != 0 {
			t.Errorf("a hold that is over keeps %+v", h)
		}
	}
	g.i.mu.Unlock()
	// A name that is used again forgets how its last hold ended.
	g.hold("h1", "a", flow.HoldOne)
	wantError(t, g.release(releaseOf("h1")), whyNone)
}

// A name whose hold has a request is refused, and any other is replaced.
func TestHoldNames(t *testing.T) {
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldOne)
	g.arm(&networkHold{name: "h", tab: "T2", session: "s2", url: "*/b", timeout: time.Minute})
	eventually(t, "interception to go off in the first tab", func() bool { return g.count("s1", "Fetch.disable") == 1 })
	g.pause("s2", "1", "b")
	g.wantHas("h", "1")
	if err := g.i.arm(context.Background(), &networkHold{name: "h", tab: "T1", session: "s1", url: "*"}); err == nil || !strings.Contains(err.Error(), "has a request now") {
		t.Errorf("the name of a hold with a request: %v", err)
	}
	// Chrome does not turn interception on: there is no hold.
	g.chrome.refuses(func(c fakeCall) error {
		if c.Method == "Fetch.enable" {
			return errors.New("not now")
		}
		return nil
	})
	if err := g.i.arm(context.Background(), &networkHold{name: "other", tab: "T1", session: "s1", url: "*"}); err == nil || !strings.Contains(err.Error(), "not now") {
		t.Errorf("a refused Fetch.enable: %v", err)
	}
	wantError(t, g.release(releaseOf("other")), `"other" is over`, whyNotArmed)
	if g.i.holdsIn("T1") {
		t.Error("the hold that failed is in force")
	}
}

// A holdNetwork that fails leaves the hold of that name as it was, and tells of
// the requests that went on meanwhile.
func TestHoldNotReplaced(t *testing.T) {
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldOne)
	g.hold("second", "a", flow.HoldOne)
	g.chrome.hold("s2")
	g.chrome.refuses(func(c fakeCall) error {
		if c.SessionID == "s2" && c.Method == "Fetch.enable" {
			return errors.New("not now")
		}
		return nil
	})
	failed := make(chan error, 1)
	arm := func() {
		n := g.count("s2", "Fetch.enable")
		go func() {
			failed <- g.i.arm(context.Background(), &networkHold{name: "h", tab: "T2", session: "s2", url: "*/a", timeout: time.Minute})
		}()
		eventually(t, "Fetch.enable", func() bool { return g.count("s2", "Fetch.enable") > n })
	}
	arm()
	g.pause("s1", "1", "a")
	g.wantHas("second", "1") // the older one takes none meanwhile
	g.chrome.release("s2")
	if err := <-failed; err == nil || !strings.Contains(err.Error(), "not now") {
		t.Errorf("a refused Fetch.enable: %v", err)
	}
	g.pause("s1", "2", "a") // it is still the older of the two
	g.wantHas("h", "2")
	g.wantReleased(g.release(releaseOf("h")), 1)
	g.wantReleased(g.release(releaseOf("second")), 1)

	// With no other hold to take it, a request goes on and is told of.
	g.hold("h", "a", flow.HoldOne)
	g.chrome.hold("s2")
	arm()
	g.pause("s1", "3", "a")
	g.wantAnswered("s1", "3", "continue")
	g.chrome.release("s2")
	<-failed
	wantError(t, g.wait("h", 0, 20), whyNone, "1 matching request went on while")

	// So is one that the failed hold had, and the tab's end ends both.
	g.chrome.hold("s2")
	arm()
	g.chrome.end("", "s1")
	g.chrome.end("", "s2")
	<-failed
	wantError(t, g.release(releaseOf("h")), "is over", whyClosed)
	g.i.mu.Lock()
	defer g.i.mu.Unlock()
	for n, h := range g.i.past {
		if slices.ContainsFunc(g.i.past[n+1:], func(other *networkHold) bool { return other.name == h.name }) {
			t.Errorf("%s is remembered twice", h.name)
		}
	}
}

// What a failed holdNetwork took goes on, and the hold that stays tells of it.
func TestHoldNotReplacedLetsGo(t *testing.T) {
	g := newHeldRig(t)
	g.chrome.hold("f1") // the step waits for its answer
	g.hold("h", "a", flow.HoldOne)
	g.frame("rec1", "F1", sourceIframe)
	ctx, cancel := context.WithCancel(context.Background())
	failed := make(chan error, 1)
	go func() {
		failed <- g.i.arm(ctx, &networkHold{name: "h", tab: "T1", session: "s1", url: "*/a", timeout: time.Minute})
	}()
	eventually(t, "the new hold", func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return len(g.i.holds) == 2
	})
	g.pause("s1", "1", "a")
	eventually(t, "the new hold to have it", func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return len(g.i.holds[1].held) == 1
	})
	cancel()
	if err := <-failed; !errors.Is(err, context.Canceled) {
		t.Errorf("the step ended with %v", err)
	}
	g.wantAnswered("s1", "1", "continue")
	wantError(t, g.wait("h", 0, 20), "1 matching request went on while")
	g.pause("s1", "2", "a")
	g.wantHas("h", "2")
}

// While a release of all is under way its hold takes none. Should it fail, the
// hold tells of what went on.
func TestHoldTellsOfWhatAFailedReleaseMissed(t *testing.T) {
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldAll)
	g.pause("s1", "1", "a")
	g.wantHas("h", "1")
	g.chrome.hold("s1")
	refused := true
	g.chrome.refuses(func(c fakeCall) error {
		if refused && strings.Contains(string(c.Params), `"1"`) {
			return errors.New("not now")
		}
		return nil
	})
	done := make(chan *core.CommandResult, 1)
	go func() { done <- g.release(releaseOf("h")) }()
	g.wantAnswered("s1", "1", "continue")
	g.pause("s1", "2", "a")
	g.wantAnswered("s1", "2", "continue")
	g.chrome.release("s1")
	wantError(t, <-done, "refused the rest, which stay held", "1 matching request went on while")
	wantError(t, g.wait("h", 1, 20), "1 matching request went on while")
	g.chrome.mu.Lock()
	refused = false
	g.chrome.mu.Unlock()
	g.wantReleased(g.release(releaseOf("h")), 1)
	if r := g.release(releaseOf("h")); strings.Contains(r.Error.Error(), "went on") {
		t.Errorf("a hold that was released: %v", r.Error)
	}
}

// armLater runs holdNetwork's part for h beside the test, and waits until h is
// known.
func (g *heldRig) armLater(h *networkHold) chan error {
	g.t.Helper()
	done := make(chan error, 1)
	go func() { done <- g.i.arm(context.Background(), h) }()
	eventually(g.t, "the new hold", func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return slices.Contains(g.i.holds, h)
	})
	return done
}

// wantOnce wants each name remembered once, and none that is in force.
func (g *heldRig) wantOnce() {
	g.t.Helper()
	g.i.mu.Lock()
	defer g.i.mu.Unlock()
	all := slices.Concat(g.i.holds, g.i.past)
	for n, h := range all {
		if slices.ContainsFunc(all[n+1:], func(other *networkHold) bool { return other.name == h.name }) {
			g.t.Errorf("%s is there twice", h.name)
		}
	}
}

// A hold that is over before its holdNetwork is fails that step, which says why.
// The older one of the name stays in force.
func TestHoldOverBeforeItsStep(t *testing.T) {
	for name, c := range map[string]struct {
		act func(g *heldRig)
		why string
	}{
		"its tab closed": {func(g *heldRig) { g.chrome.end("", "rec2"); g.chrome.end("", "s2") }, whyClosed},
		"its tab crashed": {func(g *heldRig) {
			g.event("", "Target.targetCrashed", `{"targetId":"T2"}`)
			eventually(g.t, "the crash", func() bool { g.i.mu.Lock(); defer g.i.mu.Unlock(); return len(g.i.past) == 1 })
			g.chrome.release("f2")
		}, whyCrashed},
		"its request timed out": {func(g *heldRig) {
			g.pause("s2", "9", "a")
			g.wantAnswered("s2", "9", "continue")
			eventually(g.t, "its end", func() bool { g.i.mu.Lock(); defer g.i.mu.Unlock(); return len(g.i.past) == 1 })
			g.chrome.release("f2")
		}, whyTimedOut},
		"the browser ended":  {func(g *heldRig) { g.chrome.hangUp() }, "EOF"},
		"the session closes": {func(g *heldRig) { g.i.close(); g.chrome.release("f2") }, errHoldsClosed.Error()},
	} {
		for _, older := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, older %t", name, older), func(t *testing.T) {
				g := newHeldRig(t)
				g.newTab("2")
				g.frame("rec2", "F2", sourceIframe)
				if older {
					g.hold("h", "a", flow.HoldOne)
				}
				g.chrome.hold("f2")
				done := g.armLater(&networkHold{name: "h", tab: "T2", session: "s2", url: "*/a", timeout: 10 * time.Millisecond})
				g.wantFetchCalls("enable", "s2", "f2")
				c.act(g)
				if err := <-done; err == nil || !strings.Contains(err.Error(), c.why) {
					t.Fatalf("the step ended with %v, want %q", err, c.why)
				}
				switch c.why {
				case "EOF", errHoldsClosed.Error():
					return
				}
				g.wantOnce()
				if !older {
					wantError(t, g.wait("h", 0, 10_000), "is over", c.why)
					return
				}
				g.pause("s1", "1", "a")
				g.wantHas("h", "1")
				g.wantReleased(g.release(releaseOf("h")), 1)
				wantError(t, g.wait("h", 0, 10_000), "is over", whyReleased)
			})
		}
	}
}

// The frames of a tab that closes end with it. A holdNetwork that waits for one
// knows by then that the tab is gone, however late the log hears of it.
func TestHoldOverBeforeTheLogKnows(t *testing.T) {
	g := newHeldRig(t)
	g.newTab("2")
	g.frame("rec2", "F2", sourceIframe)
	g.hold("h", "a", flow.HoldOne)
	g.chrome.hold("f2")
	done := g.armLater(&networkHold{name: "h", tab: "T2", session: "s2", url: "*/a", timeout: time.Minute})
	g.wantFetchCalls("enable", "s2", "f2")
	eventually(t, "the tab's answer", func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return g.i.sessions["s2"].call.ended()
	})
	g.l.mu.Lock()
	g.chrome.end("", "rec2")
	err := <-done
	g.l.mu.Unlock()
	if err == nil || !strings.Contains(err.Error(), whyClosed) {
		t.Errorf("the step ended with %v", err)
	}
	g.pause("s1", "1", "a")
	g.wantHas("h", "1")
}

// The older hold counts what the new one of its tab had when that fails, also
// what went on before the step ended.
func TestHoldNotReplacedCountsWhatWentOn(t *testing.T) {
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldOne)
	g.chrome.hold("f1")
	g.frame("rec1", "F1", sourceIframe)
	done := g.armLater(&networkHold{name: "h", tab: "T1", session: "s1", url: "*/a", timeout: 10 * time.Millisecond})
	g.pause("s1", "1", "a")
	g.wantAnswered("s1", "1", "continue")
	eventually(t, "the new hold's end", func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return len(g.i.past) == 1
	})
	g.chrome.release("f1")
	if err := <-done; err == nil || !strings.Contains(err.Error(), whyTimedOut) {
		t.Errorf("the step ended with %v", err)
	}
	g.wantOnce()
	wantError(t, g.wait("h", 0, 20), whyNone, "1 matching request went on while")
}

// The log can tell that the page gave a request up before Chrome answers its
// release. When Chrome took that, a hold of count 1 is over, and what it took
// since goes on. Otherwise the hold keeps that.
func TestHoldReleaseAnsweredAfterThePageLeft(t *testing.T) {
	for _, c := range []struct {
		name     string
		count    string
		canceled bool
		answer   error
		why      string
	}{
		{"taken", flow.HoldOne, false, nil, ""},
		{"taken, canceled", flow.HoldOne, true, nil, ""},
		{"taken, all", flow.HoldAll, false, nil, ""},
		{"gone", flow.HoldOne, false, errInterceptionGone, whyCanceled},
		{"refused", flow.HoldOne, false, errors.New("not now"), "the page "},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newHeldRig(t)
			g.hold("h", "a", c.count)
			g.sent("1", "a")
			g.pause("s1", "1", "a")
			g.wantState("1", holdHeld)
			g.wantHas("h", "1")
			g.chrome.refuses(func(call fakeCall) error {
				switch {
				case call.pausedID() != "1":
					return nil
				case call.Method == "Fetch.failRequest":
					return c.answer
				}
				return errInterceptionGone
			})
			g.chrome.hold("s1")
			done := make(chan *core.CommandResult, 1)
			go func() { done <- g.release(flow.ReleaseNetworkStep{Name: "h", Action: flow.ReleaseFail}) }()
			g.wantAnswered("s1", "1", "fail")
			g.over("1", c.canceled)
			g.wantAnswered("s1", "1", "fail", "continue")
			g.pause("s1", "2", "a")
			if c.count == flow.HoldOne {
				g.wantHas("h", "2")
			}
			g.chrome.release("s1")
			if c.why != "" {
				wantError(t, <-done, "released nothing", c.why)
				g.wantHas("h", "2")
				return
			}
			g.wantReleased(<-done, 1)
			g.wantAnswers("s1", "2", "continue")
			wantError(t, g.wait("h", 0, 10_000), "is over", whyReleased)
			g.wantFetchCalls("enable disable", "s1")
		})
	}
}

// A release may still run when a new hold takes the name of its hold, which the
// page emptied. Its end does not touch the new one, nor is it remembered as its.
func TestHoldReplacedDuringItsRelease(t *testing.T) {
	g := newHeldRig(t)
	g.newTab("2")
	g.hold("h", "a", flow.HoldOne)
	g.sent("1", "a")
	g.pause("s1", "1", "a")
	g.wantState("1", holdHeld)
	g.chrome.hold("s1")
	done := make(chan *core.CommandResult, 1)
	go func() { done <- g.release(releaseOf("h")) }()
	g.wantAnswered("s1", "1", "continue")
	g.over("1", false)
	g.wantHas("h", "")
	g.arm(&networkHold{name: "h", tab: "T2", session: "s2", url: "*/a", timeout: time.Minute})
	g.chrome.release("s1")
	g.wantReleased(<-done, 1)
	g.wantOnce()
	g.pause("s2", "2", "a")
	g.wantHas("h", "2")
	g.chrome.end("", "rec2")
	g.chrome.end("", "s2")
	eventually(t, "the tab's end", func() bool { return g.has("h") == "" })
	wantError(t, g.wait("h", 0, 10_000), "is over", whyClosed)
}

// What paused before interception went off is on its way to its server, so a hold
// that comes next does not take it. It takes what pauses from Chrome's answer on.
func TestHoldTakesNothingFromBefore(t *testing.T) {
	shorten(t, &recordCallWait, 10*time.Millisecond)
	g := newHeldRig(t)
	g.hold("first", "a", flow.HoldOne)
	g.chrome.hold("s1")
	g.chrome.hold("f1")
	g.frame("rec1", "F1", sourceIframe) // its Fetch.enable has no answer yet
	g.i.clear(context.Background())
	g.wantFetchCalls("enable disable", "s1", "f1")
	g.chrome.refuses(func(c fakeCall) error {
		if c.Method == "Fetch.disable" { // after the answer to the first Fetch.enable
			g.pause(c.SessionID, "before "+c.SessionID, "a")
		}
		return nil
	})
	done := g.armLater(&networkHold{name: "h", tab: "T1", session: "s1", url: "*/a", all: true, timeout: time.Minute})
	g.wantFetchCalls("enable disable enable", "s1")
	g.chrome.release("s1")
	g.wantAnswered("s1", "before s1", "continue")
	eventually(t, "the answer", func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return g.i.sessions["s1"].call.ended()
	})
	g.pause("s1", "1", "a") // while the step waits for the frame
	g.wantHas("h", "1")
	g.wantFetchCalls("enable disable enable", "f1")
	g.chrome.release("f1")
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	g.pause("f1", "2", "a")
	g.wantHas("h", "1 2")
	g.wantAnswers("f1", "before f1", "continue")

	// An event that came before the answer can be looked at after it.
	g.i.clear(context.Background())
	g.chrome.refuses(nil)
	g.hold("late", "a", flow.HoldAll)
	read := g.client.eventsRead()
	for n, id := range []string{"3", "4"} {
		g.i.take(&rodcdp.Event{SessionID: "s1", Method: "Fetch.requestPaused",
			Params: fmt.Appendf(nil, `{"requestId":%q,"networkId":%q,"request":{"url":"http://x/a","method":"GET","headers":{}}}`, id, "n"+id)}, read+int64(n))
	}
	g.wantHas("late", "4")
	g.wantAnswers("s1", "3", "continue")
}

// When a release of all fails, its hold gets the requests that wait for another.
func TestHoldTakesWhatWaitsAfterAFailedRelease(t *testing.T) {
	shorten(t, &fullHoldWait, time.Hour)
	g := newHeldRig(t)
	g.hold("one", "a", flow.HoldOne)
	g.hold("all", "*", flow.HoldAll)
	g.pause("s1", "1", "a")
	g.pause("s1", "2", "b")
	g.wantHas("all", "2")
	g.chrome.refuses(func(fakeCall) error { return errors.New("not now") })
	g.chrome.hold("s1")
	done := make(chan *core.CommandResult, 1)
	go func() { done <- g.release(releaseOf("all")) }()
	g.wantAnswered("s1", "2", "continue")
	g.pause("s1", "3", "a")
	eventually(t, "it to wait", func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return len(g.i.waiting) == 1
	})
	g.chrome.release("s1")
	wantError(t, <-done, "refused the rest, which stay held")
	g.wantHas("all", "2 3")
	g.wantHas("one", "1")
}

// A wait that began with the older hold of the name sees what the new one has as
// soon as that has taken its place.
func TestHoldWaitSeesTheNewHold(t *testing.T) {
	g := newHeldRig(t)
	g.newTab("2")
	g.frame("rec2", "F2", sourceIframe)
	g.hold("h", "a", flow.HoldOne)
	g.chrome.hold("f2")
	armed := g.armLater(&networkHold{name: "h", tab: "T2", session: "s2", url: "*/a", timeout: time.Minute})
	g.pause("s2", "1", "a")
	eventually(t, "the new hold to have it", func() bool {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		return len(g.i.holds[1].held) == 1
	})
	waited := make(chan *core.CommandResult, 1)
	go func() { waited <- g.wait("h", 0, 20_000) }()
	time.Sleep(50 * time.Millisecond) // it has looked at the older one
	start := time.Now()
	g.chrome.release("f2")
	if err := <-armed; err != nil {
		t.Fatal(err)
	}
	if r := <-waited; !r.Success || time.Since(start) > 10*time.Second {
		t.Errorf("after %s the wait answered %v", time.Since(start), r.Error)
	}
}

// A wait does not answer a request that the log knows is over, though the hold
// has it still.
func TestHoldWaitSeesThatItIsOver(t *testing.T) {
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldOne)
	g.sent("1", "a")
	g.over("1", true)
	eventually(t, "the log to know", func() bool {
		found, _, _, _ := g.l.snapshot(networkFilter{types: []string{entryFailed}}, 1<<40)
		return len(found) == 1
	})
	var p pausedRequest
	params := json.RawMessage(`{"requestId":"1","networkId":"n1","request":{"url":"http://x/a","method":"GET","headers":{}}}`)
	if err := json.Unmarshal(params, &p); err != nil {
		t.Fatal(err)
	}
	g.i.mu.Lock()
	s := g.i.sessions["s1"]
	g.i.mu.Unlock()
	r := g.i.newRequest(s, &p, params)
	g.i.mu.Lock()
	g.i.keep(r)
	g.i.give(g.i.find("h"), r)
	g.i.putOff = nil // the reader has not come to what follows
	g.i.mu.Unlock()
	wantError(t, g.wait("h", 0, 50), "within the timeout of 50ms", whyCanceled)
	g.wantAnswers("s1", "1", "continue")
}

// Chrome gets a release's answer before what lets go of the request later, and
// not at all once the session ends.
func TestHoldReleaseWaitsForItsTurn(t *testing.T) {
	shorten(t, &recordCallWait, 20*time.Millisecond)
	for _, end := range []string{"timeout", "close"} {
		t.Run(end, func(t *testing.T) {
			g := newHeldRig(t)
			g.mock("s2", bodyMock())
			g.chrome.hold("s2")
			g.pause("s2", "0", "a") // has the connection's room
			g.wantFulfilled("0")
			g.hold("h", "b", flow.HoldOne)
			g.pause("s1", "1", "b")
			g.wantHas("h", "1")
			r := g.release(flow.ReleaseNetworkStep{Name: "h", Action: flow.ReleaseFulfill, Response: &flow.NetworkResponseSpec{Body: largeBody()}})
			wantError(t, r, "not answered for 1")
			g.wantQueued(1)
			want := []string{"fulfill", "continue"}
			if end == "timeout" {
				g.i.mu.Lock()
				g.i.find("h").held[0].timer.Reset(0)
				g.i.mu.Unlock()
			} else {
				want = []string{"fail"}
				g.i.close()
			}
			g.wantAnswered("s1", "1", want...)
			g.chrome.release("s2")
			g.wantAnswers("s1", "1", want...)
		})
	}
}

// From the session's end on no timeout and no step sends a held request on, nor
// one that pauses later, also while a step runs.
func TestHoldEndHolds(t *testing.T) {
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldOne)
	g.sent("1", "a")
	g.pause("s1", "1", "a")
	g.wantHas("h", "1")
	g.i.mu.Lock()
	timer := g.i.find("h").held[0].timer
	g.i.mu.Unlock()
	g.d.EndHolds()
	g.d.EndHolds()
	if timer.Stop() {
		t.Error("the timeout runs on")
	}
	g.wantState("1", holdFailed)
	g.i.clear(context.Background())
	g.pause("s1", "2", "a")
	g.wantAnswers("s1", "1", "fail")
	g.wantAnswers("s1", "2", "fail")
	wantError(t, g.release(releaseOf("h")), errHoldsClosed.Error())
	(&Driver{}).EndHolds()
}

// stopNext stops the next goroutine that has put something off, once it has freed
// the interceptor's mutex and before it does that. stopped is closed then, and
// goOn lets it go on.
func (g *heldRig) stopNext() (stopped chan struct{}, goOn func()) {
	stopped, wait := make(chan struct{}), make(chan struct{})
	goOn = sync.OnceFunc(func() { close(wait) })
	g.t.Cleanup(goOn)
	g.i.mu.Lock()
	defer g.i.mu.Unlock()
	g.i.putOff = append(g.i.putOff, func() { close(stopped); <-wait })
	return stopped, goOn
}

func (g *heldRig) wantStopped(stopped chan struct{}) {
	g.t.Helper()
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		g.t.Fatal("nothing was put off")
	}
}

// What was to let go of a held request just before the session ends posts nothing
// once that has begun, though the call that fails the request is not posted yet.
func TestHoldEndOvertakesWhatLetsGo(t *testing.T) {
	// Each answers the channel of its step's result, if it has one.
	timeOut := func(g *heldRig) chan *core.CommandResult {
		g.i.mu.Lock()
		defer g.i.mu.Unlock()
		g.i.find("h").held[0].timer.Reset(0)
		return nil
	}
	release := func(step flow.ReleaseNetworkStep) func(g *heldRig) chan *core.CommandResult {
		return func(g *heldRig) chan *core.CommandResult {
			done := make(chan *core.CommandResult, 1)
			go func() { done <- g.release(step) }()
			return done
		}
	}
	clearAll := func(g *heldRig) chan *core.CommandResult {
		go g.i.clear(context.Background())
		return nil
	}
	fulfill := flow.ReleaseNetworkStep{Name: "h", Action: flow.ReleaseFulfill, Response: &flow.NetworkResponseSpec{Body: "b"}}
	for name, c := range map[string]struct {
		mocked bool
		letGo  func(g *heldRig) chan *core.CommandResult
	}{
		"timeout":           {false, timeOut},
		"timeout, mocked":   {true, timeOut},
		"release, continue": {false, release(releaseOf("h"))},
		"release, mocked":   {true, release(releaseOf("h"))},
		"release, fulfill":  {false, release(fulfill)},
		"clearNetworkMocks": {false, clearAll},
	} {
		t.Run(name, func(t *testing.T) {
			out := captureLog(t)
			g := newHeldRig(t)
			if c.mocked {
				g.mock("s1", mockStep("*/a"))
			}
			g.hold("h", "a", flow.HoldOne)
			g.sent("1", "a")
			g.pause("s1", "1", "a")
			g.wantState("1", holdHeld)
			g.wantHas("h", "1")
			g.i.mu.Lock()
			r := g.i.find("h").held[0]
			g.i.mu.Unlock()

			stopped, letGo := g.stopNext()
			released := c.letGo(g)
			g.wantStopped(stopped)
			stopped, fail := g.stopNext()
			go g.i.close()
			g.wantStopped(stopped)
			letGo()
			eventually(t, "the first call to be dropped", func() bool {
				g.i.mu.Lock()
				defer g.i.mu.Unlock()
				return len(r.attempts) == 1 || len(g.answers("s1", "1")) > 0
			})
			time.Sleep(20 * time.Millisecond) // for clear, which goes on
			if got := g.answers("s1", "1"); got != nil || g.count("s1", "Fetch.disable") != 0 {
				t.Errorf("before the close failed the request it got %v, and %d Fetch.disable", got, g.count("s1", "Fetch.disable"))
			}
			fail()
			g.wantAnswers("s1", "1", "fail")
			g.wantState("1", holdFailed)
			if released != nil {
				wantError(t, <-released, errHoldsClosed.Error())
			}
			if why := g.i.unsafeToClose(""); why != "" {
				t.Errorf("unsafe to close: %s", why)
			}
			if out.String() != "" {
				t.Errorf("the log: %s", out.String())
			}
		})
	}
}

// Nor does a request go out that waited for a full hold, when its time was up just
// before the session's end.
func TestHoldEndOvertakesWhatWaited(t *testing.T) {
	shorten(t, &fullHoldWait, time.Hour)
	for _, mocked := range []bool{false, true} {
		g := newHeldRig(t)
		if mocked {
			g.mock("s1", mockStep("*/a"))
		}
		g.hold("h", "a", flow.HoldOne)
		g.pause("s1", "1", "a")
		g.pause("s1", "2", "a")
		eventually(t, "the second to wait", func() bool {
			g.i.mu.Lock()
			defer g.i.mu.Unlock()
			return len(g.i.waiting) == 1
		})
		stopped, letGo := g.stopNext()
		g.i.mu.Lock()
		g.i.waiting[0].timer.Reset(0)
		g.i.mu.Unlock()
		g.wantStopped(stopped)
		g.i.close()
		letGo()
		g.wantAnswers("s1", "2", "fail")
		g.wantAnswers("s1", "1", "fail")
	}
}

// A request goes on when its time is up. That ends a hold of count 1, and not
// one of count all.
func TestHoldTimeout(t *testing.T) {
	for _, count := range []string{flow.HoldOne, flow.HoldAll} {
		g := newHeldRig(t)
		g.arm(&networkHold{name: "h", tab: "T1", session: "s1", url: "*/a", all: count == flow.HoldAll, timeout: 20 * time.Millisecond})
		g.sent("1", "a")
		g.pause("s1", "1", "a")
		g.wantState("1", holdTimedOut)
		g.wantAnswers("s1", "1", "continue")
		wantError(t, g.release(releaseOf("h")), whyTimedOut)
		r := g.wait("h", 0, 20)
		if over := strings.Contains(r.Error.Error(), "is over"); over != (count == flow.HoldOne) {
			t.Errorf("count %s: %v", count, r.Error)
		}
	}
}

// clearNetworkMocks sends on what is held, with no rule left, before it turns
// interception off.
func TestHoldClear(t *testing.T) {
	shorten(t, &fullHoldWait, time.Hour)
	g := newHeldRig(t)
	g.mock("s1", mockStep("*/a"))
	g.hold("one", "a", flow.HoldOne)
	g.hold("all", "b", flow.HoldAll)
	g.sent("1", "a")
	g.pause("s1", "1", "a")
	g.pause("s1", "2", "a") // waits
	g.pause("s1", "3", "b")
	g.wantHas("all", "3")
	g.i.clear(context.Background())
	for _, id := range []string{"1", "2", "3"} {
		g.wantAnswers("s1", id, "continue")
	}
	g.wantState("1", holdCleared)
	if got := g.chrome.methods("s1"); got[len(got)-1] != "Fetch.disable" || g.count("s1", "Fetch.disable") != 1 {
		t.Errorf("the calls: %v", got)
	}
	wantError(t, g.release(releaseOf("one")), whyCleared)
	wantError(t, g.wait("all", 0, 10_000), whyCleared)
	// It does not wait for answers that cannot come.
	g.hold("h", "a", flow.HoldOne)
	g.pause("s1", "4", "a")
	g.wantHas("h", "4")
	g.chrome.hold("s1")
	shorten(t, &recordCallWait, time.Minute)
	done := make(chan struct{})
	go func() { g.i.clear(context.Background()); close(done) }()
	g.wantAnswered("s1", "4", "continue")
	g.chrome.hangUp()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Error("it waits on after the browser's connection ended")
	}
}

// A tab that closes or crashes ends its holds and the waits on them, and no
// other tab's.
func TestHoldEndsWithItsTab(t *testing.T) {
	for name, c := range map[string]struct {
		end  func(g *heldRig)
		why  string
		want string
	}{
		"closed, the recorder's session first": {func(g *heldRig) { g.chrome.end("", "rec1"); g.chrome.end("", "s1") }, whyClosed, holdContinued},
		"closed, go-rod's session first":       {func(g *heldRig) { g.chrome.end("", "s1"); g.chrome.end("", "rec1") }, whyClosed, holdContinued},
		"crashed":                              {func(g *heldRig) { g.event("", "Target.targetCrashed", `{"targetId":"T1"}`) }, whyCrashed, holdCanceled},
	} {
		t.Run(name, func(t *testing.T) {
			shorten(t, &fullHoldWait, time.Hour)
			g := newHeldRig(t)
			g.chrome.refuses(func(call fakeCall) error {
				if call.Method != "Fetch.continueRequest" {
					return nil
				}
				if c.why == whyCrashed {
					return errInterceptionGone
				}
				return rodcdp.ErrSessionNotFound
			})
			g.hold("h", "a", flow.HoldOne)
			g.hold("empty", "b", flow.HoldOne)
			g.newTab("2")
			g.arm(&networkHold{name: "other", tab: "T2", session: "s2", url: "*/a", timeout: time.Minute})
			g.pause("s1", "1", "a")
			g.sent("1", "a")
			g.pause("s1", "2", "a") // waits
			g.pause("s2", "3", "a")
			g.wantHas("other", "3")
			waited := make(chan *core.CommandResult, 1)
			go func() { waited <- g.wait("empty", 0, 60_000) }()
			c.end(g)
			wantError(t, <-waited, "is over", c.why)
			wantError(t, g.release(releaseOf("h")), "is over", c.why)
			g.wantState("1", c.want)
			g.wantHas("other", "3")
			eventually(t, "nothing of the tab to be left", func() bool {
				g.i.mu.Lock()
				defer g.i.mu.Unlock()
				return len(g.i.requests) == 1
			})
		})
	}
}

// A release whose requests others settle first fails, and says what became of
// them.
func TestHoldReleaseSettlesNothing(t *testing.T) {
	for name, c := range map[string]struct {
		act func(g *heldRig)
		why string
	}{
		"the page canceled it": {func(g *heldRig) {
			g.chrome.refuses(func(fakeCall) error { return errInterceptionGone })
			g.chrome.release("s1")
		}, whyCanceled},
		"the tab closed":    {func(g *heldRig) { g.chrome.end("", "s1") }, whyClosed},
		"the browser ended": {func(g *heldRig) { g.chrome.hangUp() }, errBrowserGone.Error()},
		"the close began":   {func(g *heldRig) { g.i.close() }, errHoldsClosed.Error()},
	} {
		t.Run(name, func(t *testing.T) {
			g := newHeldRig(t)
			g.hold("h", "a", flow.HoldAll)
			g.pause("s1", "1", "a")
			g.wantHas("h", "1")
			g.chrome.hold("s1")
			done := make(chan *core.CommandResult, 1)
			go func() { done <- g.release(releaseOf("h")) }()
			eventually(t, "the release", func() bool { return len(g.answers("s1", "1")) == 1 })
			c.act(g)
			wantError(t, <-done, "releaseNetwork", c.why)
		})
	}
	// A hold of count all that settled nothing stays in force.
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldAll)
	wantError(t, g.release(releaseOf("h")), whyNone)
	g.pause("s1", "1", "a")
	g.wantHas("h", "1")
}

// The waits end with the call, the close and the browser.
func TestHoldWaitsEnd(t *testing.T) {
	for name, c := range map[string]struct {
		end  func(g *heldRig, cancel func())
		want string
	}{
		"call":    {func(_ *heldRig, cancel func()) { cancel() }, context.Canceled.Error()},
		"close":   {func(g *heldRig, _ func()) { g.i.close() }, errHoldsClosed.Error()},
		"browser": {func(g *heldRig, _ func()) { g.chrome.hangUp() }, errBrowserGone.Error()},
	} {
		t.Run(name, func(t *testing.T) {
			g := newHeldRig(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			g.d.SetContext(ctx)
			g.hold("h", "a", flow.HoldOne)
			done := make(chan *core.CommandResult, 1)
			go func() { done <- g.wait("h", 0, 60_000) }()
			time.Sleep(10 * time.Millisecond)
			c.end(g, cancel)
			wantError(t, <-done, "waitForHeldRequest", c.want)
		})
	}
	g := newHeldRig(t)
	g.hold("h", "a", flow.HoldOne)
	g.i.close()
	wantError(t, g.wait("h", 0, 10_000), errHoldsClosed.Error())
	if err := g.i.arm(context.Background(), &networkHold{name: "x"}); !errors.Is(err, errHoldsClosed) {
		t.Errorf("a hold once the close began: %v", err)
	}
	g.l.turnedOff(errors.New("refused"))
	wantError(t, g.wait("h", 0, 10_000), "could not be started: refused")
	wantError(t, g.release(releaseOf("h")), "could not be started: refused")
}

// closer gives the rig's driver a browser to close, in a profile of a caller's.
func (g *heldRig) closer() (l *fakeLauncher, profile string) {
	g.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	g.t.Cleanup(cancel)
	b := rod.New().Context(ctx).NoDefaultDevice().Client(g.client)
	if err := b.Connect(); err != nil {
		g.t.Fatal(err)
	}
	profile = g.t.TempDir()
	if err := os.WriteFile(filepath.Join(profile, "Cookies"), nil, 0o600); err != nil {
		g.t.Fatal(err)
	}
	l = &fakeLauncher{}
	g.d.browser, g.d.launcher = b, l
	return l, profile
}

func (f *fakeLauncher) did(call string) bool { return slices.Contains(f.calls, call) }

// Close fails what is held and what pauses after that, and waits for the answers
// before Browser.close. The recorder stops after the wait.
func TestHoldClose(t *testing.T) {
	shorten(t, &fullHoldWait, time.Hour)
	shorten(t, &closeHoldWait, 30*time.Second)
	for _, answer := range []string{"answered", "detached"} {
		t.Run(answer, func(t *testing.T) {
			g := newHeldRig(t)
			launched, _ := g.closer()
			g.hold("h", "a", flow.HoldOne)
			g.hold("all", "c", flow.HoldAll)
			g.pause("s1", "1", "a")
			g.pause("s1", "2", "a") // waits
			g.pause("s1", "3", "c")
			g.wantHas("all", "3")
			g.chrome.hold("s1")
			closed := make(chan error, 1)
			go func() { closed <- g.d.Close() }()
			eventually(t, "the held requests to be failed", func() bool {
				return len(g.answers("s1", "1")) == 1 && len(g.answers("s1", "2")) == 1 && len(g.answers("s1", "3")) == 1
			})
			g.pause("s1", "4", "a")
			g.pause("s1", "5", "other")
			eventually(t, "the late requests to be answered", func() bool {
				return len(g.answers("s1", "4")) == 1 && len(g.answers("s1", "5")) == 1
			})
			if g.count("", "Browser.close") != 0 || g.d.recorder.ctx.Err() != nil {
				t.Error("the browser or the recorder ended before the answers")
			}
			// Nothing else may let go of them now.
			g.chrome.end("", "rec1")
			if answer == "detached" {
				g.chrome.end("", "s1")
			} else {
				g.chrome.release("s1")
			}
			if err := <-closed; err != nil {
				t.Fatal(err)
			}
			for id, want := range map[string]string{"1": "fail", "2": "fail", "3": "fail", "4": "fail", "5": "continue"} {
				if got := g.answers("s1", id); !slices.Equal(got, []string{want}) {
					t.Errorf("request %s got %v, want %s", id, got, want)
				}
			}
			if g.count("", "Browser.close") != 1 || launched.did("kill") || g.d.recorder.ctx.Err() == nil {
				t.Errorf("Browser.close %d times, killed %t", g.count("", "Browser.close"), launched.did("kill"))
			}
			g.chrome.mu.Lock()
			defer g.chrome.mu.Unlock()
			for _, c := range g.chrome.calls {
				var p proto.FetchFailRequest
				if c.Method == "Fetch.failRequest" && (json.Unmarshal(c.Params, &p) != nil || p.ErrorReason != proto.NetworkErrorReasonAborted) {
					t.Errorf("failed with %s", c.Params)
				}
			}
		})
	}
}

// When a held request could still go out, the browser is killed in place of
// closed, and a caller's profile stays.
func TestHoldCloseKills(t *testing.T) {
	shorten(t, &closeHoldWait, 100*time.Millisecond)
	for name, c := range map[string]struct {
		before func(g *heldRig)
		why    string
	}{
		"no answer": {func(g *heldRig) { g.chrome.hold("s1") }, "did not confirm"},
		"refused": {func(g *heldRig) {
			g.chrome.refuses(func(fakeCall) error { return &rodcdp.Error{Code: -32602, Message: "Not now: secret"} })
		}, "did not fail 1 held request: Not now\n"},
		"lost connection": {func(g *heldRig) { g.chrome.hangUp() }, "connection to it ended"},
		"a stuck step": {func(g *heldRig) {
			g.d.stall.stuck = &stuckStep{name: "openLink", done: make(chan struct{})}
		}, "openLink is stuck"},
	} {
		t.Run(name, func(t *testing.T) {
			out := captureLog(t)
			g := newHeldRig(t)
			launched, profile := g.closer()
			g.hold("h", "a", flow.HoldOne)
			g.pause("s1", "1", "a")
			g.wantHas("h", "1")
			c.before(g)
			if err := g.d.Close(); err != nil {
				t.Error(err)
			}
			if !launched.did("kill") || g.count("", "Browser.close") != 0 {
				t.Errorf("killed %t, Browser.close %d times", launched.did("kill"), g.count("", "Browser.close"))
			}
			if launched.did("cleanup") {
				t.Error("the caller's profile was cleaned up")
			}
			if _, err := os.Stat(filepath.Join(profile, "Cookies")); err != nil {
				t.Error(err)
			}
			if !strings.Contains(out.String(), c.why) {
				t.Errorf("the log: %s", out.String())
			}
		})
	}
	t.Run("no hold", func(t *testing.T) {
		g := newHeldRig(t)
		launched, _ := g.closer()
		g.mock("s1", mockStep("*"))
		g.chrome.hold("s1")
		if err := g.d.Close(); err != nil || launched.did("kill") || g.count("", "Browser.close") != 1 {
			t.Errorf("%v, killed %t", err, launched.did("kill"))
		}
	})
	(*interceptor)(nil).close()
	if why := (*interceptor)(nil).unsafeToClose("x"); why != "" {
		t.Error(why)
	}
}

// A wait that ran out keeps a headed browser's screen and windows, for the tab
// of the hold, also while a step is stuck on another.
func TestHoldWaitThatRunsOutKeepsEvidence(t *testing.T) {
	shots := countCaptures(t)
	g := newHeldRig(t)
	g.closer()
	g.d.config.Headless = false
	g.d.stall.stuck = &stuckStep{name: "openLink", target: "T2", done: make(chan struct{})}
	g.hold("h", "a", flow.HoldOne)
	r := g.wait("h", 0, 20)
	wantError(t, r, "within the timeout of 20ms", whyNone)
	if r.Evidence == nil || len(r.Evidence.Screens) != 1 || shots.Load() != 1 {
		t.Errorf("the evidence: %+v", r.Evidence)
	}
	asked := ""
	g.chrome.mu.Lock()
	for _, c := range g.chrome.calls {
		if c.Method == "Browser.getWindowForTarget" {
			asked += string(c.Params)
		}
	}
	g.chrome.mu.Unlock()
	if !strings.Contains(asked, `"T1"`) || strings.Contains(asked, "T2") {
		t.Errorf("the window asked for: %s", asked)
	}
	if r := g.wait("none", 0, 20); r.Evidence != nil {
		t.Error("an error that is no timeout has evidence")
	}
}

// Each hop of a redirect that matches is held, and a preflight only for OPTIONS.
func TestHoldRedirectsAndPreflights(t *testing.T) {
	g := newHeldRig(t)
	g.hold("h", "a*", flow.HoldAll)
	g.sent("1", "a")
	g.pause("s1", "1", "a")
	g.wantHas("h", "1")
	g.wantReleased(g.release(flow.ReleaseNetworkStep{Name: "h", Count: flow.HoldOne}), 1)
	g.event("s1", "Fetch.requestPaused", `{"requestId":"1b","networkId":"n1","redirectedRequestId":"1","request":{"url":"http://x/a2","method":"GET","headers":{}}}`)
	g.wantHas("h", "1")
	// The page gives it up before the log hears of the second hop.
	g.over("1", true)
	g.wantHas("h", "")
	g.wantAnswers("s1", "1b", "continue")

	preflight := func(id string) {
		g.event("s1", "Fetch.requestPaused", `{"requestId":%q,"request":{"url":"http://x/a","method":"OPTIONS","headers":{"Access-Control-Request-Method":"POST"}}}`, id)
	}
	preflight("2")
	g.wantAnswers("s1", "2", "continue")
	g.arm(&networkHold{name: "options", tab: "T1", session: "s1", url: "*/a", method: "options", timeout: time.Minute})
	preflight("3")
	eventually(t, "the preflight", func() bool { return g.wait("options", 0, 1000).Success })
}

// What a held request carries is in the caller's data alone.
func TestHoldKeepsSecrets(t *testing.T) {
	out := captureLog(t)
	g := newHeldRig(t)
	g.closer()
	var told []string
	note := func(r *core.CommandResult) {
		told = append(told, r.Message)
		if r.Error != nil {
			told = append(told, r.Error.Error())
		}
	}
	g.hold("h", "a*", flow.HoldOne)
	const held = `{"requestId":%q,"networkId":%q,"request":{"url":"http://x/a?token=url-secret","method":"POST","headers":{"X-Key":"header-secret"},"postData":"body-secret"}}`
	g.event("s1", "Fetch.requestPaused", held, "1", "n1")
	r := g.wait("h", 0, 10_000)
	note(r)
	data, _ := json.Marshal(r.Data)
	for _, secret := range []string{"url-secret", "header-secret", "body-secret"} {
		if !strings.Contains(string(data), secret) {
			t.Errorf("the caller's data lacks the %s", secret)
		}
	}
	note(g.wait("h", 1, 20))
	refuse := true
	g.chrome.refuses(func(c fakeCall) error {
		if refuse && strings.HasPrefix(c.Method, "Fetch.") {
			return &rodcdp.Error{Code: -32602, Message: "Refused: header-secret"}
		}
		return nil
	})
	note(g.release(releaseOf("h")))
	g.chrome.mu.Lock()
	refuse = false
	g.chrome.mu.Unlock()
	note(g.release(releaseOf("h")))
	note(g.release(releaseOf("h")))
	note(g.wait("h", 0, 20))
	g.hold("k", "a*", flow.HoldOne)
	g.event("s1", "Fetch.requestPaused", held, "2", "n2")
	g.wantHas("k", "2")
	_ = g.d.Close()
	if all := strings.Join(told, "\n") + out.String(); strings.Contains(all, "secret") {
		t.Errorf("a secret is told: %s", all)
	}
}

// Pauses, releases, timeouts, cancels and the close at once (run with -race).
func TestHoldEverythingAtOnce(t *testing.T) {
	shorten(t, &fullHoldWait, 2*time.Millisecond)
	g := newHeldRig(t)
	g.answerOnce()
	g.closer()
	g.arm(&networkHold{name: "short", tab: "T1", session: "s1", url: "*/a", all: true, timeout: time.Millisecond})
	g.hold("long", "b", flow.HoldAll)
	g.hold("one", "c", flow.HoldOne)
	var wg sync.WaitGroup
	each := func(fn func(n int)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := range 200 {
				fn(n)
			}
		}()
	}
	each(func(n int) {
		path := string("abc"[n%3])
		id := fmt.Sprint(n)
		g.sent(id, path)
		g.pause("s1", id, path)
		if n%5 == 0 {
			g.over(id, n%2 == 0)
		}
	})
	each(func(int) { g.release(flow.ReleaseNetworkStep{Name: "long", Count: flow.HoldOne}) })
	each(func(int) { g.wait("long", 0, 1) })
	each(func(int) { g.release(releaseOf("short")) })
	each(func(n int) {
		if n%50 == 0 {
			_ = g.i.arm(context.Background(), &networkHold{name: "one", tab: "T1", session: "s1", url: "*/c", timeout: time.Millisecond})
		}
	})
	time.Sleep(10 * time.Millisecond)
	if err := g.d.Close(); err != nil {
		t.Error(err)
	}
	wg.Wait()
}
