//go:build !windows

package cdp

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// An older Chrome names no parent for a frame in a process of its own. The
// one looked up instead is the one this Chrome names: the tab's document, a
// same-process frame in it, or a document in another process.
func TestFrameIndex_LooksUpAParentChromeDoesNotName(t *testing.T) {
	b := newFrameBrowser(t, true)
	b.serve("/leaf", "leaf")
	b.serve("/nest", `<iframe src="{deep}/leaf?1"></iframe><iframe src="/holder"></iframe>`)
	b.serve("/holder", `<iframe src="{deep}/leaf?2"></iframe>`)
	b.serve("/local", `<iframe src="{embed}/leaf?3"></iframe>`)
	b.open(`<iframe src="/local"></iframe><iframe src="{embed}/nest"></iframe><iframe src="{embed}/leaf?4"></iframe>`)

	x := newFrameIndex(b.page.GetContext(), b.browser, b.page)
	defer x.close()
	b.eventually("the index holds every frame", func() bool {
		if err := x.read(); err != nil {
			t.Fatal(err)
		}
		return len(x.frames) == 7
	})
	top := proto.PageFrameID(b.page.TargetID)
	x.frames[top] = &frameInfo{id: top}
	parents := map[string]string{
		"{embed}/leaf?3": "{top}/local", "{embed}/nest": "", "{embed}/leaf?4": "",
		"{deep}/leaf?1": "{embed}/nest", "{deep}/leaf?2": "{embed}/holder",
	}
	for url, parent := range parents {
		b.at(t, url, func(t *testing.T) {
			var f *frameInfo
			for _, one := range x.frames {
				if one.url == b.url(url) {
					f = one
				}
			}
			if f == nil {
				t.Fatal("no such frame")
			}
			unnamed := &frameTarget{TargetTargetInfo: proto.TargetTargetInfo{TargetID: proto.TargetTargetID(f.id)}}
			got, found := x.parentOf(unnamed, x.frames)
			if !found || got != f.parent || x.frames[got].url != b.url(parent) {
				t.Fatalf("the parent is %q (%v), want %q, in %q", got, found, f.parent, parent)
			}
			b.calls.taken()
			if again, _ := x.parentOf(unnamed, x.frames); again != got || len(b.calls.taken()) != 0 {
				t.Errorf("looked up again: %q", again)
			}
		})
	}

	b.at(t, "a frame of another tab", func(t *testing.T) {
		stranger := &frameTarget{TargetTargetInfo: proto.TargetTargetInfo{TargetID: "0123456789ABCDEF0123456789ABCDEF"}}
		if parent, found := x.parentOf(stranger, x.frames); found {
			t.Fatalf("its parent is %q", parent)
		}
		b.calls.taken()
		if _, found := x.parentOf(stranger, x.frames); found || len(b.calls.taken()) != 0 {
			t.Error("the sessions were asked again")
		}
	})
}

// Without the parents' names a read asks each frame of a session once, not
// once for each frame in a process of its own, and a busy frame holds up none
// of it.
func TestFrameIndex_LooksUpManyParents(t *testing.T) {
	const local, far = 12, 10
	b := newFrameBrowser(t, true)
	b.serve("/leaf", "leaf")
	b.serve("/idle", `<script>onmessage = () => { for (const end = Date.now() + 4000; Date.now() < end;); }</script>`)
	b.open(strings.Repeat(`<iframe src="/leaf"></iframe>`, local) + strings.Repeat(`<iframe src="{embed}/leaf"></iframe>`, far-1) + `<iframe id="busy" src="{deep}/idle"></iframe>`)
	x := newFrameIndex(b.page.GetContext(), b.browser, b.page)
	defer x.close()
	b.eventually("the index holds every frame", func() bool {
		if err := x.read(); err != nil {
			t.Fatal(err)
		}
		return len(x.frames) == local+far && len(x.ready) == far+1
	})
	top := proto.PageFrameID(b.page.TargetID)
	x.frames[top] = &frameInfo{id: top}
	b.calls.taken()
	busy := ""
	for id, f := range x.frames {
		if f.host == nil {
			continue
		}
		if f.url == b.url("{deep}/idle") {
			busy = f.host.id
		}
		if parent, _ := x.parentOf(&frameTarget{TargetTargetInfo: proto.TargetTargetInfo{TargetID: proto.TargetTargetID(id)}}, x.frames); parent != top {
			t.Errorf("the parent of %s is %q", f.url, parent)
		}
	}
	if n := len(b.calls.taken()); n > 4*far+2*local {
		t.Errorf("%d calls, want at most %d", n, 4*far+2*local)
	}

	b.inPage(`() => { document.getElementById('busy').contentWindow.postMessage(1, '*') }`)
	time.Sleep(300 * time.Millisecond)
	start := time.Now()
	for _, id := range []proto.PageFrameID{"0123456789ABCDEF0123456789ABCDEF", "1123456789ABCDEF0123456789ABCDEF"} {
		if parent := x.findParent(id, x.frames); parent != "" {
			t.Errorf("the parent of a frame of another tab is %q", parent)
		}
		if x.elsewhere[busy+" "+string(id)] || !x.elsewhere[string(b.page.SessionID)+" "+string(id)] {
			t.Error("the sessions that said they do not hold the frame are not the ones that answered")
		}
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("the busy frame held the lookups up for %s", took)
	}
}

// A timeout names the error of the last look, not one that a later look got
// past.
func TestSwitchFrame_TimeoutNamesTheLastError(t *testing.T) {
	b := newFrameBrowser(t, false)
	b.open("no frames")
	once := func(always bool) func(cdpCall) error {
		seen := 0
		return func(call cdpCall) error {
			if call.method == "Target.getTargets" {
				if seen++; seen == 1 || always {
					return errors.New("refused by the test")
				}
			}
			return nil
		}
	}
	for _, always := range []bool{false, true} {
		b.calls.set(func() { b.calls.fail = once(always) })
		msg := b.failure(b.SwitchFrame(within(b.byURL("{embed}/none"), 500)), "no frame matches")
		b.calls.set(func() { b.calls.fail = nil })
		if strings.Contains(msg, "refused by the test") != always {
			t.Errorf("refused always: %v, but the error says %s", always, msg)
		}
	}
}

// A selection makes up for one refused call, whichever it is. While the
// browser refuses a kind of call for good, the step selects the frame asked
// for or fails with the tab's document still selected.
func TestSwitchFrame_WhenACallFails(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/leaf", "leaf")
		b.serve("/nest", `<iframe src="{deep}/leaf?a"></iframe><iframe src="{deep}/leaf?b"></iframe>`)
		b.open(`<iframe src="{embed}/leaf"></iframe><iframe id="nest" src="{embed}/nest"></iframe>`)
		b.eventually("every frame is there", func() bool { return len(b.urls("*/leaf*"))+len(b.urls("{embed}/nest")) == 4 })
		refused := errors.New("refused by the test")
		for _, c := range []struct {
			name, want string
			step       *flow.SwitchFrameStep
		}{
			{"by URL", "{deep}/leaf?b", b.byURL("{deep}/leaf?b")},
			{"by index", "{deep}/leaf?b", withIndex(b.byURL("{deep}/leaf*"), 1)},
			{"by selector", "{embed}/nest", bySelector(flow.Selector{ID: "nest"})},
		} {
			b.at(t, c.name, func(t *testing.T) {
				ok(t, b.SwitchFrame(toTop()))
				b.calls.taken()
				ok(t, b.SwitchFrame(c.step))
				b.isAt(c.want)
				ok(t, b.SwitchFrame(toTop()))
				calls := b.calls.taken()
				for n := range calls {
					seen, method := 0, ""
					b.calls.set(func() {
						b.calls.fail = func(call cdpCall) error {
							if seen++; seen == n+1 {
								method = call.method
								return refused
							}
							return nil
						}
					})
					r := b.SwitchFrame(c.step)
					b.calls.set(func() { b.calls.fail = nil })
					if !r.Success {
						t.Errorf("with call %d (%s) refused: %v", n+1, method, r.Error)
					} else {
						b.isAt(c.want)
					}
					ok(t, b.SwitchFrame(toTop()))
				}

				methods, failed := map[string]bool{}, 0
				for _, call := range calls {
					methods[call.method] = true
				}
				for method := range methods {
					b.calls.set(func() { b.calls.refuse = map[string]error{method: refused} })
					start := time.Now()
					r := b.SwitchFrame(within(c.step, 500))
					took := time.Since(start)
					b.calls.set(func() { b.calls.refuse = nil })
					if took > 5*time.Second {
						t.Errorf("with every %s refused it took %v", method, took)
					}
					if r.Success {
						b.isAt(c.want)
					} else if failed++; b.frame != nil {
						t.Errorf("with every %s refused it failed and left a frame selected: %v", method, r.Error)
					}
					ok(t, b.SwitchFrame(toTop()))
				}
				within(c.step, 0)
				if failed == 0 {
					t.Error("no kind of call matters")
				}
			})
		}
	})
}
