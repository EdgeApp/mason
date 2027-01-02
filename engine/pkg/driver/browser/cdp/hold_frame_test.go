package cdp

// maestro-d: the holds (hold.go) in frames with a session of their own, against
// a fake browser's connection.

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	rodcdp "github.com/go-rod/rod/lib/cdp"
)

// frame starts a target of kind under parent, and waits until it runs. Its
// session is its target in small letters.
func (g *heldRig) frame(parent, target, kind string) string {
	g.t.Helper()
	session := strings.ToLower(target)
	g.chrome.announce(parent, session, target, kind)
	eventually(g.t, target+" to run", func() bool { return g.count(session, "Runtime.runIfWaitingForDebugger") == 1 })
	return session
}

// fetchCalls are the calls that turned interception on and off in a session.
func (g *heldRig) fetchCalls(session string) string {
	var out []string
	for _, m := range g.chrome.methods(session) {
		if m == "Fetch.enable" || m == "Fetch.disable" {
			out = append(out, strings.TrimPrefix(m, "Fetch."))
		}
	}
	return strings.Join(out, " ")
}

func (g *heldRig) wantFetchCalls(want string, sessions ...string) {
	g.t.Helper()
	for _, s := range sessions {
		eventually(g.t, s+" to get "+want, func() bool { return len(g.fetchCalls(s)) >= len(want) })
		if got := g.fetchCalls(s); got != want {
			g.t.Errorf("%s got %q, want %q", s, got, want)
		}
	}
}

// A hold turns interception on in the frames its tab has and in those that start
// later, before they run, and in no worker and no other tab. It goes off with the
// last hold.
func TestHoldFrames(t *testing.T) {
	g := newHeldRig(t)
	g.newTab("2")
	g.frame("rec1", "F1", sourceIframe)
	g.frame("f1", "W1", sourceWorker)
	g.frame("rec2", "G1", sourceIframe)
	g.mock("s1", mockStep("*"))
	g.hold("h", "a", flow.HoldAll)
	g.wantFetchCalls("enable", "f1") // the step has waited for it
	g.frame("f1", "F2", sourceIframe)
	g.frame("f2", "W2", sourceWorker)
	g.frame("rec2", "G2", sourceIframe)
	for _, s := range []string{"rec1", "rec2", "w1", "w2", "g1", "g2"} {
		if got := g.fetchCalls(s); got != "" {
			t.Errorf("%s got %q", s, got)
		}
	}
	calls := g.chrome.methods("f2")
	if on := slices.Index(calls, "Fetch.enable"); on < 0 || on > slices.Index(calls, "Runtime.runIfWaitingForDebugger") {
		t.Errorf("the frame that started later got %v", calls)
	}

	// The requests of both are held and go on past the mock, which acts on the
	// tab's own session alone. One that does not match goes on at once.
	g.pause("f1", "1", "a")
	g.pause("f2", "2", "a")
	g.pause("s1", "3", "a")
	g.pause("f2", "4", "other")
	g.wantHas("h", "1 2 3")
	g.wantAnswers("f2", "4", "continue")
	g.hold("second", "b", flow.HoldOne) // asks no frame again
	g.wantReleased(g.release(releaseOf("h")), 3)
	g.wantAnswers("f1", "1", "continue")
	g.wantAnswers("f2", "2", "continue")
	g.wantAnswers("s1", "3", "fulfill")
	g.wantFetchCalls("enable", "f1", "f2") // for the second hold

	// A frame with a request held when the last hold ends goes off after it.
	g.d.fetch.clear(context.Background())
	g.wantFetchCalls("enable disable", "f1", "f2", "s1")
	g.frame("rec1", "F3", sourceIframe)
	g.wantFetchCalls("", "f3", "g1", "g2")
	g.hold("again", "a", flow.HoldOne)
	g.pause("f3", "5", "a")
	g.wantHas("again", "5")
	g.wantReleased(g.release(releaseOf("again")), 1)
	g.wantFetchCalls("enable disable", "f3")
	g.wantFetchCalls("enable disable enable disable", "f1", "f2")
}

// Without a hold, a page with frames and workers costs the calls of the log
// alone.
func TestHoldFramesCostNothingWithoutAHold(t *testing.T) {
	g := newHeldRig(t)
	g.frame("rec1", "F1", sourceIframe)
	g.frame("f1", "W1", sourceWorker)
	g.mock("s1", mockStep("*"))
	g.frame("rec1", "F2", sourceIframe)
	g.d.fetch.clear(context.Background())
	worker := []string{"Network.enable", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"}
	page := slices.Insert(slices.Clone(worker), 1, "Page.enable")
	for session, want := range map[string][]string{"rec1": page, "f1": page, "f2": page, "w1": worker, "s1": {"Fetch.enable", "Fetch.disable"}} {
		if got := g.chrome.methods(session); !slices.Equal(got, want) {
			t.Errorf("%s got %v, want %v", session, got, want)
		}
	}
}

// A frame that refuses is named when a wait runs out, and the log is whole. The
// next hold asks it again.
func TestHoldFrameRefuses(t *testing.T) {
	g := newHeldRig(t)
	g.frame("rec1", "W1", sourceWorker)
	g.frame("rec1", "F1", sourceIframe)
	g.chrome.refuses(func(c fakeCall) error {
		if c.Method == "Fetch.enable" && strings.HasPrefix(c.SessionID, "f") {
			return &rodcdp.Error{Code: -32601, Message: "'Fetch.enable' wasn't found: secret"}
		}
		return nil
	})
	g.hold("h", "a", flow.HoldAll)
	g.chrome.out <- []byte(`{"method":"Target.attachedToTarget","sessionId":"rec1","params":{"sessionId":"f2","waitingForDebugger":true,"targetInfo":{"targetId":"F2","type":"iframe","url":"http://y/in?token=secret"}}}`)
	g.wantFetchCalls("enable", "f1", "f2")
	wantNothingHeld(t, g.socket)
	r := g.wait("h", 0, 1)
	wantError(t, r, whyNone+"; the browser does not let Mason hold the requests of 2 frames: F1 ('Fetch.enable' wasn't found), http://y/in ('Fetch.enable' wasn't found)")
	if strings.Contains(r.Error.Error(), "secret") || strings.Contains(r.Error.Error(), "W1") {
		t.Errorf("the error: %v", r.Error)
	}
	g.l.mu.Lock()
	if len(g.l.broken) != 0 {
		t.Errorf("the log is called partial: %v", g.l.broken)
	}
	g.l.mu.Unlock()
	// The tab's own requests are held all the same.
	g.pause("s1", "1", "a")
	g.wantHas("h", "1")

	g.chrome.refuses(nil)
	g.chrome.end("rec1", "f2")
	g.hold("more", "b", flow.HoldOne)
	g.wantFetchCalls("enable enable", "f1")
	r = g.wait("more", 0, 1)
	wantError(t, r, whyNone)
	if strings.Contains(r.Error.Error(), "frame") {
		t.Errorf("the error: %v", r.Error)
	}
}

// A frame that ends lets go of its requests at once, as do those under it: a
// release does not wait for its answers.
func TestHoldFrameEnds(t *testing.T) {
	for name, end := range map[string]func(g *heldRig){
		"itself":          func(g *heldRig) { g.chrome.end("f1", "f2") },
		"the one above":   func(g *heldRig) { g.chrome.end("rec1", "f1") },
		"the tab's log":   func(g *heldRig) { g.chrome.end("", "rec1") },
		"told by a call":  func(g *heldRig) { g.chrome.release("f2") },
		"the frame first": func(g *heldRig) { g.event("rec1", "Page.frameDetached", `{"frameId":"F2","reason":"remove"}`) },
	} {
		t.Run(name, func(t *testing.T) {
			shorten(t, &recordCallWait, time.Minute)
			g := newHeldRig(t)
			g.frame("rec1", "F1", sourceIframe)
			g.frame("f1", "F2", sourceIframe)
			g.hold("h", "a", flow.HoldOne)
			g.event("f2", "Network.requestWillBeSent",
				`{"requestId":"n1","frameId":"F2","loaderId":"L1","type":"Ping","timestamp":10,"request":{"url":"http://x/a","method":"POST","headers":{}}}`)
			g.pause("f2", "1", "a")
			g.wantHas("h", "1")
			g.wantState("1", holdHeld)
			g.chrome.refuses(func(c fakeCall) error {
				if c.SessionID == "f2" {
					return rodcdp.ErrSessionNotFound
				}
				return nil
			})
			g.chrome.hold("f2")
			start := time.Now()
			released := make(chan *core.CommandResult, 1)
			go func() { released <- g.release(releaseOf("h")) }()
			eventually(t, "the release's call", func() bool { return len(g.answers("f2", "1")) == 1 })
			end(g)
			if name == "the frame first" {
				g.chrome.release("f2")
			}
			r := <-released
			wantError(t, r, "released nothing")
			if name != "the tab's log" { // there the tab's end may be told first
				wantError(t, r, whyLeft)
			}
			if took := time.Since(start); took > 20*time.Second {
				t.Errorf("the release took %s", took)
			}
			g.wantState("1", holdContinued)
			if name != "the tab's log" { // the hold takes the next
				g.pause("s1", "2", "a")
				g.wantHas("h", "2")
			}
		})
	}
}

// holdNetwork waits for the answers of the frames, and not for one that goes.
// When it ends before they came, nothing stays held and interception goes off.
func TestHoldFrameAnswersLate(t *testing.T) {
	arm := func(g *heldRig, ctx context.Context) chan error {
		g.chrome.hold("f1")
		done := make(chan error, 1)
		go func() {
			done <- g.i.arm(ctx, &networkHold{name: "h", tab: "T1", session: "s1", url: "*/a", timeout: time.Minute})
		}()
		g.wantFetchCalls("enable", "s1", "f1")
		select {
		case err := <-done:
			g.t.Fatalf("the hold did not wait for the frame: %v", err)
		case <-time.After(20 * time.Millisecond):
		}
		return done
	}
	t.Run("gone", func(t *testing.T) {
		g := newHeldRig(t)
		g.frame("rec1", "F1", sourceIframe)
		done := arm(g, context.Background())
		g.chrome.end("rec1", "f1")
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		g.pause("s1", "1", "a")
		g.wantHas("h", "1")
	})
	t.Run("the step ends", func(t *testing.T) {
		g := newHeldRig(t)
		g.frame("rec1", "F1", sourceIframe)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := arm(g, ctx)
		g.pause("s1", "1", "a")
		g.wantHas("h", "1")
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Errorf("the hold ended with %v", err)
		}
		g.chrome.release("f1")
		g.wantAnswers("s1", "1", "continue")
		g.wantFetchCalls("enable disable", "s1", "f1")
		wantError(t, g.wait("h", 0, 1), "is over", whyNotArmed)
	})
	t.Run("the session closes", func(t *testing.T) {
		g := newHeldRig(t)
		g.frame("rec1", "F1", sourceIframe)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := arm(g, ctx)
		g.i.close()
		cancel()
		if err := <-done; !errors.Is(err, errHoldsClosed) {
			t.Errorf("the step ended with %v", err)
		}
		g.chrome.release("f1")
		g.pause("s1", "1", "a")
		g.wantAnswers("s1", "1", "fail")
	})
}

// Close fails what a frame has and what pauses there later, also in a frame that
// starts meanwhile, and waits for the answers before Browser.close.
func TestHoldFramesClose(t *testing.T) {
	shorten(t, &closeHoldWait, 30*time.Second)
	g := newHeldRig(t)
	launched, _ := g.closer()
	g.frame("rec1", "F1", sourceIframe)
	g.hold("h", "a", flow.HoldOne)
	g.pause("f1", "1", "a")
	g.wantHas("h", "1")
	g.chrome.hold("f1")
	closed := make(chan error, 1)
	go func() { closed <- g.d.Close() }()
	eventually(t, "the held request to be failed", func() bool { return len(g.answers("f1", "1")) == 1 })
	g.pause("f1", "2", "a")
	eventually(t, "the late request to be failed", func() bool { return len(g.answers("f1", "2")) == 1 })
	// The log is closed by now, and knows no tab of the new frame's.
	eventually(t, "the log to close", func() bool {
		g.l.mu.Lock()
		defer g.l.mu.Unlock()
		return g.l.closed
	})
	g.frame("f1", "F2", sourceIframe)
	g.wantFetchCalls("enable", "f2")
	g.pause("f2", "3", "a")
	eventually(t, "the new frame's request to be failed", func() bool { return len(g.answers("f2", "3")) == 1 })
	if g.count("", "Browser.close") != 0 {
		t.Error("Browser.close came before the answers")
	}
	g.chrome.release("f1")
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
	for id, session := range map[string]string{"1": "f1", "2": "f1", "3": "f2"} {
		if got := g.answers(session, id); !slices.Equal(got, []string{"fail"}) {
			t.Errorf("request %s got %v", id, got)
		}
	}
	if g.count("", "Browser.close") != 1 || launched.did("kill") {
		t.Errorf("Browser.close %d times, killed %t", g.count("", "Browser.close"), launched.did("kill"))
	}
}
