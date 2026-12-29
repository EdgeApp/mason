//go:build !windows

package cdp

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// ticks splits calls at each read of the tab's frame tree, which starts one
// look of a switchFrame by URL.
func (b *frameBrowser) ticks(calls []cdpCall) [][]string {
	var out [][]string
	for _, c := range calls {
		if c.method == "Page.getFrameTree" && c.session == string(b.page.SessionID) {
			out = append(out, nil)
		}
		if len(out) > 0 {
			out[len(out)-1] = append(out[len(out)-1], c.method)
		}
	}
	return out
}

func callsTo(calls []cdpCall, method string) (n int) {
	for _, c := range calls {
		if strings.HasPrefix(c.method, method) {
			n++
		}
	}
	return n
}

// urls reads the URLs of the tab's frames that fit pattern.
func (b *frameBrowser) urls(pattern string) (urls []string) {
	b.t.Helper()
	x := newFrameIndex(b.page.GetContext(), b.browser, b.page)
	defer x.close()
	if err := x.read(); err != nil {
		b.t.Fatal(err)
	}
	for _, f := range x.frames {
		if matchFrameURL(f.url, b.url(pattern)) {
			urls = append(urls, f.url)
		}
	}
	return urls
}

// A wait for a frame costs two calls a look, however many other frames the
// page has, and runs nothing in them.
func TestSwitchFrame_CallsWhileWaiting(t *testing.T) {
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/other", "other")
		b.serve("/wanted", "wanted")
		for _, frames := range []int{2, 50} {
			b.at(t, fmt.Sprint(frames), func(t *testing.T) {
				b.open(strings.Repeat(`<iframe src="{embed}/other"></iframe>`, frames))
				b.inPage(b.url(`() => { setTimeout(() => { const f = document.createElement('iframe'); f.src = '{embed}/wanted'; document.body.append(f) }, 1500) }`))
				b.calls.taken()
				ok(t, b.SwitchFrame(b.byURL("{embed}/wanted")))
				calls := b.calls.taken()
				ticks := b.ticks(calls)
				if len(ticks) < 10 {
					t.Fatalf("%d looks", len(ticks))
				}
				// The frames' own sessions are opened in the first looks.
				waiting := ticks[:len(ticks)-3]
				for i, tick := range waiting[len(waiting)-4:] {
					if !slices.Equal(tick, []string{"Page.getFrameTree", "Target.getTargets"}) {
						t.Errorf("a waiting look made %v (%d)", tick, i)
					}
				}
				total, most := 0, 0
				if b.isolated {
					most = 3 * frames
				}
				for _, tick := range waiting {
					total += len(tick) - 2
					for _, m := range tick {
						if strings.HasPrefix(m, "Runtime.") || strings.HasPrefix(m, "DOM.") {
							t.Errorf("%s while no frame matched", m)
						}
					}
				}
				if total > most {
					t.Errorf("%d calls beside the looks', want at most %d", total, most)
				}
				selected := 0
				if b.isolated {
					selected = 1
				}
				b.holdsSessions(selected)
				b.failure(b.SwitchFrame(within(b.byURL("{embed}/none"), 300)), "no frame matches")
				ok(t, b.SwitchFrame(toTop()))
				b.holdsSessions(0)
			})
		}
	})
}

// While the frame index names loads, the order of the matches is worked out
// once, and again only when they change.
func TestSwitchFrame_CallsWhileLoading(t *testing.T) {
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		perTick := map[int][]string{}
		for _, frames := range []int{2, 50} {
			for _, added := range []bool{false, true} {
				b.at(t, fmt.Sprintf("%d frames, one added %v", frames, added), func(t *testing.T) {
					release := make(chan struct{})
					b.handle("/m", func(w http.ResponseWriter, r *http.Request) {
						fmt.Fprint(w, "<p>start")
						if r.URL.RawQuery == "1" {
							w.(http.Flusher).Flush()
							<-release
						}
					})
					b.open("")
					b.inPage(b.url(fmt.Sprintf(`() => { for (let i = 0; i < %d; i++) { const f = document.createElement('iframe'); f.src = '{embed}/m?' + i; document.body.append(f) } }`, frames)))
					b.eventually("every frame has its URL", func() bool { return len(b.urls("{embed}/m*")) == frames })

					ctx, cancel := context.WithTimeout(b.page.GetContext(), 15*time.Second)
					defer cancel()
					step := withIndex(b.byURL("{embed}/m*"), 1)
					s := &frameSearch{d: b.Driver, step: step, ctx: ctx, wait: 15 * time.Second, index: newFrameIndex(ctx, b.browser, b.page)}
					defer s.index.close()
					b.calls.taken()
					looks := func() int {
						b.calls.mu.Lock()
						defer b.calls.mu.Unlock()
						return len(b.ticks(b.calls.calls))
					}
					// after runs do once the search has looked n times.
					after := func(n int, do func()) {
						go func() {
							for looks() < n && ctx.Err() == nil {
								time.Sleep(5 * time.Millisecond)
							}
							do()
						}()
					}
					want, orders := "{embed}/m?1", 1
					if added {
						want, orders = "{embed}/m?0", 2
						after(5, func() {
							_, _ = b.page.Eval(b.url(`() => { const f = document.createElement('iframe'); f.src = '{embed}/m?new'; document.body.prepend(f) }`))
						})
					}
					after(12, func() { close(release) })
					url, err := s.run()
					calls := b.calls.taken()
					if err != nil || url != b.url(want) {
						t.Fatalf("selected %s, %v", url, err)
					}
					b.selectFrame(s.levels, url)
					b.isAt(want)
					if s.index.orders != orders {
						t.Errorf("ordered %d times, want %d", s.index.orders, orders)
					}
					if !added {
						ticks := b.ticks(calls)
						if len(ticks) < 8 {
							t.Fatalf("%d looks", len(ticks))
						}
						perTick[frames] = ticks[len(ticks)-3]
						for _, tick := range ticks[len(ticks)-5 : len(ticks)-2] {
							if !slices.Equal(tick, perTick[frames]) {
								t.Errorf("waiting looks differ: %v and %v", tick, perTick[frames])
							}
						}
					}
				})
			}
		}
		if !slices.Equal(perTick[2], perTick[50]) {
			t.Errorf("a look makes %v with 2 frames and %v with 50", perTick[2], perTick[50])
		}
	})
}

// A frame inside the selected one, chosen by selector, is opened once however
// long it loads.
func TestSwitchFrame_OpensASlowNestedFrameOnce(t *testing.T) {
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.handle("/slow", func(w http.ResponseWriter, _ *http.Request) {
			fmt.Fprint(w, "<p>start")
			w.(http.Flusher).Flush()
			time.Sleep(1500 * time.Millisecond)
			fmt.Fprint(w, "<p>end")
		})
		b.serve("/nest", `<button onclick="const f = document.createElement('iframe'); f.id = 'slow'; f.src = '{deep}/slow'; document.body.append(f)">Add</button>`)
		b.open(`<iframe src="{embed}/nest"></iframe>`)
		ok(t, b.SwitchFrame(b.byURL("{embed}/nest")))
		b.value(`return document.querySelector('button').click(), ''`)
		b.calls.taken()
		ok(t, b.SwitchFrame(bySelector(flow.Selector{ID: "slow"})))
		calls := b.calls.taken()
		b.isAt("{deep}/slow")
		if looks := callsTo(calls, "DOM.describeNode"); looks < 10 {
			t.Fatalf("too few looks for the test: %d", looks)
		}
		// The first document of the frame may be opened before the slow one.
		if n := callsTo(calls, "Target.attachToTarget"); b.isolated && n != 1 || !b.isolated && n != 0 {
			t.Errorf("%d attaches", n)
		}
		if n := callsTo(calls, "Page.addScriptToEvaluateOnNewDocument"); n > 1 {
			t.Errorf("the helper was registered %d times", n)
		}
	})
}

// The number of calls depends on neither the page's frames nor the steps
// before, and with no frame selected a step makes none of them.
func TestSwitchFrame_CallsPerStep(t *testing.T) {
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/leaf", "leaf")
		b.serve("/nest", `<iframe src="{deep}/leaf"></iframe>`)

		bySize := map[int]int{}
		for _, frames := range []int{2, 50} {
			b.open(strings.Repeat(`<iframe src="{embed}/leaf"></iframe>`, frames) + `<iframe id="me" src="{embed}/leaf?me"></iframe>`)
			b.calls.taken()
			ok(t, b.SwitchFrame(bySelector(flow.Selector{ID: "me"})))
			bySize[frames] = len(b.calls.taken())
		}
		if bySize[2] != bySize[50] {
			t.Errorf("by selector: calls by frames %v", bySize)
		}

		b.open(`<iframe src="{embed}/nest"></iframe>`)
		b.calls.taken()
		b.value(`return 1`)
		onPage := b.calls.taken()
		plain := len(onPage)
		for _, call := range onPage {
			if strings.HasPrefix(call.method, "DOM.") || strings.HasPrefix(call.method, "Target.") || call.session != string(b.page.SessionID) && call.session != "" {
				t.Errorf("a step on the page makes a call for a frame: %s", call.method)
			}
		}

		for depth, url := range []string{"{embed}/nest", "{deep}/leaf"} {
			registered := 0
			for range 2 { // the second time on sessions opened anew
				ok(t, b.SwitchFrame(toTop()))
				b.calls.taken()
				ok(t, b.SwitchFrame(b.byURL(url)))
				first := 0
				for i := range 30 {
					if i == 0 {
						registered += callsTo(b.calls.taken(), "Page.addScriptToEvaluateOnNewDocument")
					}
					b.value(`return 1`)
					calls := b.calls.taken()
					registered += callsTo(calls, "Page.addScriptToEvaluateOnNewDocument")
					if i == 0 {
						first = len(calls)
					}
					if len(calls) != first {
						t.Fatalf("step %d in %s makes %d calls, the first %d", i, url, len(calls), first)
					}
				}
				if most := plain + 4*(depth+1); first > most {
					t.Errorf("a step in %s makes %d calls, want at most %d", url, first, most)
				}
			}
			want := 0
			if b.isolated {
				want = 2 * (depth + 1)
			}
			if registered != want {
				t.Errorf("%s: the helper was registered %d times, want %d", url, registered, want)
			}
		}
	})
}
