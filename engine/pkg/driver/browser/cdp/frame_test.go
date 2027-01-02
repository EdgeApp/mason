//go:build !windows

package cdp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

func TestMatchFrameURL(t *testing.T) {
	for _, c := range []struct {
		url, pattern string
		want         bool
	}{
		{"https://a.test/x", "https://a.test/x", true},
		{"https://a.test/x?y=1", "https://a.test/x", false},
		{"https://a.test/x", "a.test", false},
		{"https://a.test/x", "*a.test*", true},
		{"https://a.test/x", "https://a.test/*", true},
		{"https://a.test/x", "*/x", true},
		{"https://a.test/x", "*/y", false},
		{"https://a.test/x/y/z", "https://*/y/*", true},
		{"https://a.test/x/y/z", "https://*/z/*/y*", false},
		{"https://a.test/x", "https://a.test/x*x", false}, // the ends never overlap
		{"https://a.test/ab", "https://a.test/?b", false},
		{"https://a.test/x?q=1", "https://a.test/x?q=*", true},
		{"https://axtest/x", "https://a.test/*", false},
		{"https://b.test/x", "https://a*", false},
		{"anything", "*", true},
	} {
		if got := matchFrameURL(c.url, c.pattern); got != c.want {
			t.Errorf("matchFrameURL(%q, %q) = %v", c.url, c.pattern, got)
		}
	}
}

func TestFrameURL(t *testing.T) {
	for raw, want := range map[string]string{
		"https://me:secret@a.test/x?token=t#f": "https://a.test/x",
		"data:text/html,<p>secret":             "data:…",
		"about:srcdoc":                         "about:srcdoc",
		"":                                     "no URL yet",
		"https://a.test/" + strings.Repeat("x", 300): "https://a.test/" + strings.Repeat("x", 185) + "…",
	} {
		if got := frameURL(raw); got != want {
			t.Errorf("frameURL(%q) = %q, want %q", raw, got, want)
		}
	}
}

// Every step type is known to work in the selected frame or on the page.
func TestUsesFrame(t *testing.T) {
	el := flow.Selector{ID: "x"}
	point := flow.Selector{Point: "10,10"}
	inFrame := []flow.Step{
		&flow.TapOnStep{Selector: el}, &flow.DoubleTapOnStep{Selector: el}, &flow.LongPressOnStep{Selector: el},
		&flow.HoverOnStep{Selector: el}, &flow.HoldOnStep{Selector: el}, &flow.InputTextStep{Text: "t", Selector: el},
		&flow.AssertVisibleStep{}, &flow.AssertNotVisibleStep{}, &flow.WaitUntilStep{}, &flow.CopyTextFromStep{},
		&flow.WaitForAnimationToEndStep{}, &flow.UploadFileStep{}, &flow.ScrollStep{}, &flow.ScrollUntilVisibleStep{},
		&flow.EvalBrowserScriptStep{}, &flow.RunBrowserScriptStep{},
		&flow.SwipeStep{Direction: "UP"}, &flow.SwipeStep{Selector: &el, Start: "1,1"},
		&flow.DragAndDropStep{From: el, To: point}, &flow.DragAndDropStep{From: point, To: el},
	}
	onPage := []flow.Step{
		&flow.TapOnStep{Selector: point}, &flow.DoubleTapOnStep{Selector: point}, &flow.LongPressOnStep{Selector: point},
		&flow.HoverOnStep{Selector: point}, &flow.HoldOnStep{Selector: point}, &flow.InputTextStep{Text: "t"},
		&flow.SwipeStep{Start: "1,1", End: "2,2"}, &flow.SwipeStep{EndY: 4},
		&flow.DragAndDropStep{From: point, To: point}, &flow.TapOnPointStep{},
	}
	covered := map[string]bool{}
	for want, steps := range map[bool][]flow.Step{true: inFrame, false: onPage} {
		for _, s := range steps {
			covered[fmt.Sprintf("%T", s)] = true
			if usesFrame(s) != want {
				t.Errorf("usesFrame(%T %+v) = %v", s, s, !want)
			}
		}
	}
	// The rest of the step types, by name: a new one is added here once it
	// is decided.
	page := strings.Fields(`tapOnPoint back hideKeyboard openNotifications acceptAlert dismissAlert inputRandom
		inputRandomEmail inputRandomNumber inputRandomPersonName inputRandomText eraseText pasteText setClipboard
		assertTrue assertCondition assertNoDefectsWithAI assertWithAI extractTextWithAI launchApp stopApp killApp
		clearState clearKeychain setPermissions setLocation setOrientation setAirplaneMode toggleAirplaneMode
		setDarkMode toggleDarkMode assertDarkMode assertLightMode travel openLink openBrowser repeat retry runFlow
		runScript runShell evalScript evalWebViewScript runWebViewScript getConsoleLogs clearConsoleLogs
		assertNoJSErrors setCookies getCookies saveAuthState loadAuthState waitForDownload grantPermissions
		resetPermissions openTab switchTab closeTab mockNetwork blockNetwork setNetworkConditions waitForRequest
		clearNetworkMocks takeScreenshot assertScreenshot startRecording stopRecording addMedia removeMedia pressKey
		defineVariables setTrafficShape resetTrafficShape setStatusBar keyboardVisible startSampler stopSampler getMemory startMemorySampler getMemorySamples stopMemorySampler
		setDisplayDensity resetDisplayDensity setTextSize resetTextSize setDeviceEmulation resetDeviceEmulation
		getDeviceEmulation dragPath pointerDown pointerMove pointerUp keyDown keyUp moveMouse clickOn scrollAt
		javascriptDialog answerJavascriptDialog switchFrame setViewport getNetworkLog clearNetworkLog waitForResponse
		waitForNetworkIdle addInitScript removeInitScript`)
	either := strings.Fields(`tapOn doubleTapOn longPressOn hoverOn holdOn inputText dragAndDrop swipe assertVisible
		assertNotVisible extendedWaitUntil waitUntil copyTextFrom waitForAnimationToEnd uploadFile scroll
		scrollUntilVisible evalBrowserScript runBrowserScript`)
	for _, st := range flow.StepTypes() {
		if !slices.Contains(page, string(st)) && !slices.Contains(either, string(st)) {
			t.Errorf("%s is neither a frame step nor a page step", st)
		}
	}
}

func TestStepWait_SwitchFrame(t *testing.T) {
	d := &Driver{findTimeoutMs: 7000, recorder: &networkRecorder{scripts: newInitScripts(nil, nil)}}
	for _, c := range []struct {
		step *flow.SwitchFrameStep
		want time.Duration
	}{
		{bySelector(flow.Selector{CSS: "iframe"}), 9 * time.Second},
		{within(frameStep(func(s *flow.SwitchFrameStep) { s.URL = "x" }), 1500), 3500 * time.Millisecond},
		{toTop(), 0},
	} {
		if got := d.stepWait(c.step); got != c.want {
			t.Errorf("stepWait(%s) = %s, want %s", c.step.Describe(), got, c.want)
		}
	}
	d.recorder.scripts.list = []*initScript{newInitScript(markerNamed("a", "a"))}
	if got, want := d.stepWait(bySelector(flow.Selector{CSS: "iframe"})), 9*time.Second+maxLoadWait; got != want {
		t.Errorf("with init scripts %s, want %s", got, want)
	}
}

const embedPage = `<h1>Embed</h1><button id="b" onclick="this.textContent='pressed'">Press</button>`

func TestSwitchFrame_Selects(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/embed", embedPage)
		b.serve("/nest", `nest<iframe id="inner" src="{deep}/embed?deep"></iframe><iframe src="/embed?sibling"></iframe>`)

		b.at(t, "by URL", func(t *testing.T) {
			b.open(`<iframe src="/embed?mine"></iframe><iframe sandbox="allow-scripts" src="{embed}/embed?x=1#h"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{embed}/embed?x=1#h")))
			b.isAt("{embed}/embed?x=1#h")
			if b.ownsProcess() != b.isolated {
				t.Fatalf("own process = %v", b.ownsProcess())
			}
			if got := b.value(`return window.origin + ' ' + typeof window.__maestro`); got != "null object" {
				t.Errorf("sandboxed frame: %q", got)
			}
			ok(t, b.SwitchFrame(b.byURL("{embed}/*?x=*")))
			b.isAt("{embed}/embed?x=1#h")
			ok(t, b.SwitchFrame(b.byURL("{top}/embed?mine"))) // from inside another
			b.isAt("{top}/embed?mine")
			ok(t, b.SwitchFrame(toTop()))
			b.isAt("{top}/page")
			b.holdsSessions(0)
		})

		b.at(t, "nested", func(t *testing.T) {
			b.open(`<iframe name="outer" src="{embed}/nest"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{deep}/embed?deep")))
			b.isAt("{deep}/embed?deep")
			if n := len(b.frame.levels); n != 2 {
				t.Errorf("%d levels", n)
			}
			ok(t, b.SwitchFrame(b.byURL("{embed}/embed?sibling"))) // in the embed's own process
			b.isAt("{embed}/embed?sibling")
			ok(t, b.SwitchFrame(toTop()))
			ok(t, b.SwitchFrame(bySelector(flow.Selector{Name: "outer"})))
			b.isAt("{embed}/nest")
			ok(t, b.SwitchFrame(bySelector(flow.Selector{ID: "inner"})))
			b.isAt("{deep}/embed?deep")
			b.failure(b.SwitchFrame(within(bySelector(flow.Selector{Name: "outer"}), 300)), "no frame matches", "{embed}/nest")
			b.isAt("{deep}/embed?deep")
		})

		b.at(t, "by selector", func(t *testing.T) {
			b.open(`<iframe src="/embed?no"></iframe>
				<iframe class="c" id="i" name="n" title="Card form" data-testid="t" src="{embed}/embed?yes"></iframe>
				<iframe aria-label="Seat map" title="Card form too" src="{embed}/embed?label"></iframe>`)
			for _, sel := range []flow.Selector{{CSS: "body > iframe.c"}, {ID: "i"}, {Name: "n"}, {Title: "Card form"}, {TestID: "t"}, {Text: "card FORM"}} {
				ok(t, b.SwitchFrame(toTop()))
				ok(t, b.SwitchFrame(bySelector(sel)))
				b.isAt("{embed}/embed?yes")
			}
			ok(t, b.SwitchFrame(toTop()))
			ok(t, b.SwitchFrame(bySelector(flow.Selector{Text: "seat map"})))
			b.isAt("{embed}/embed?label")
			ok(t, b.SwitchFrame(toTop()))
			b.failure(b.SwitchFrame(bySelector(flow.Selector{CSS: "iframe["})), `"iframe[" is not a CSS selector`)
			b.failure(b.SwitchFrame(within(withIndex(bySelector(flow.Selector{CSS: "iframe"}), 3), 300)), "index 3 is out of range: 3 frames match")

			// Names that hide the properties of a form, and of the document.
			b.open(`<form name="querySelectorAll"><input name="children"><input name="shadowRoot"><iframe id="pay" src="{embed}/embed?pay"></iframe></form><form name="documentElement"></form>`)
			for _, sel := range []flow.Selector{{CSS: "#pay"}, {ID: "pay"}} {
				ok(t, b.SwitchFrame(toTop()))
				ok(t, b.SwitchFrame(bySelector(sel)))
				b.isAt("{embed}/embed?pay")
			}
		})

		b.at(t, "srcdoc, sandbox and shadow root", func(t *testing.T) {
			b.open(`<iframe id="doc" srcdoc="<title>inline</title><p>hi"></iframe><iframe id="still" sandbox="" src="{embed}/embed"></iframe><div id="host"></div>
				<script>document.getElementById('host').attachShadow({mode: 'open'}).innerHTML = '<iframe id="shadowed" src="{embed}/embed?shadow"></iframe>'</script>`)
			ok(t, b.SwitchFrame(b.byURL("about:srcdoc")))
			if got := b.value(`return document.title`); got != "inline" {
				t.Errorf("srcdoc title %q", got)
			}
			ok(t, b.SwitchFrame(toTop()))
			ok(t, b.SwitchFrame(bySelector(flow.Selector{ID: "still"})))
			if got := b.value(`return await 1 + document.querySelector('h1').textContent + typeof window.__maestro`); got != "1Embedobject" {
				t.Errorf("a frame without scripts: %q", got)
			}
			ok(t, b.SwitchFrame(toTop()))
			ok(t, b.SwitchFrame(bySelector(flow.Selector{ID: "shadowed"})))
			b.isAt("{embed}/embed?shadow")
		})

		b.at(t, "lazy", func(t *testing.T) {
			b.open(`<div style="height:9000px"></div><iframe id="lazy" loading="lazy" src="{embed}/embed?lazy"></iframe>`)
			ok(t, b.SwitchFrame(bySelector(flow.Selector{ID: "lazy"})))
			b.isAt("{embed}/embed?lazy")

			far := `<div style="height:9000px"></div><iframe loading="lazy" src="{embed}/embed?%s"></iframe>`
			b.serve("/far", fmt.Sprintf(far, "inner"))
			b.open(fmt.Sprintf(far, "one") + fmt.Sprintf(far, "two") + `<iframe src="{embed}/far"></iframe>`)
			for _, want := range []string{"two", "inner", "one"} {
				ok(t, b.SwitchFrame(b.byURL("{embed}/embed?"+want)))
				b.isAt("{embed}/embed?" + want)
			}
			b.open(fmt.Sprintf(far, "other"))
			b.failure(b.SwitchFrame(within(b.byURL("{embed}/none"), 500)), "no frame matches")
			if got := b.value(`return String(scrollY)`); got != "0" {
				t.Errorf("the page scrolled to %s for a frame that does not fit", got)
			}
			// * fits a frame that has no URL yet.
			for _, step := range []*flow.SwitchFrameStep{b.byURL("*"), withIndex(b.byURL("*"), 0)} {
				b.open(fmt.Sprintf(far, "any"))
				ok(t, b.SwitchFrame(within(step, 5000)))
				b.isAt("{embed}/embed?any")
			}
			// Its src is set after the page loaded, and changed once more.
			b.open(`<div style="height:6000px"></div><iframe id="later" loading="lazy"></iframe><script>
				const set = (src, ms) => setTimeout(() => { document.getElementById('later').src = src }, ms);
				set('{embed}/embed?placeholder', 300); set('{embed}/embed?later', 1500)</script>`)
			ok(t, b.SwitchFrame(within(b.byURL("{embed}/embed?later"), 8000)))
			b.isAt("{embed}/embed?later")
		})

		b.at(t, "without a src", func(t *testing.T) {
			for _, src := range []string{``, ` src="about:blank"`, ` src=""`, ` src=" "`} {
				b.open(`<iframe id="editor"` + src + `></iframe><script>const doc = document.getElementById('editor').contentDocument; doc.body.textContent = 'filled'</script>`)
				for _, step := range []*flow.SwitchFrameStep{bySelector(flow.Selector{ID: "editor"}), b.byURL("about:blank")} {
					ok(t, b.SwitchFrame(within(step, 2000)))
					if got := b.value(`return document.body.textContent`); got != "filled" {
						t.Errorf("%s: %q", step.Describe(), got)
					}
					ok(t, b.SwitchFrame(toTop()))
				}
			}
		})

		b.at(t, "late and slow", func(t *testing.T) {
			b.handle("/slow", func(w http.ResponseWriter, _ *http.Request) {
				fmt.Fprint(w, "<title>slow</title><p>first")
				w.(http.Flusher).Flush()
				time.Sleep(700 * time.Millisecond)
				fmt.Fprint(w, `<p id="end">end`)
			})
			late := `<script>setTimeout(() => { const f = document.createElement('iframe'); f.id = 'late'; f.src = '{embed}/slow'; document.body.append(f) }, 500)</script>`
			for _, step := range []*flow.SwitchFrameStep{b.byURL("{embed}/slow"), bySelector(flow.Selector{ID: "late"})} {
				b.open(late)
				ok(t, b.SwitchFrame(step))
				if got := b.value(`return document.readyState + !!document.getElementById('end')`); got != "completetrue" {
					t.Errorf("%s: %q", step.Describe(), got)
				}
			}
			b.handle("/endless", func(w http.ResponseWriter, r *http.Request) {
				fmt.Fprint(w, "<p>start")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
			})
			b.serve("/host", `<script>onload = () => { const f = document.createElement('iframe'); f.src = '{embed}/endless'; document.body.append(f) }</script>`)
			ok(t, b.Execute(b.link("{top}/host")))
			b.failure(b.SwitchFrame(within(b.byURL("{embed}/endless"), 1000)), "the frame {embed}/endless did not finish loading within 1s (loading)")
			b.isAt("{top}/host")
		})

		b.at(t, "several matches", func(t *testing.T) {
			b.serve("/two", `<iframe src="/embed?a"></iframe><iframe src="/embed?b"></iframe>`)
			b.open(`<div id="host"><iframe src="/embed?4"></iframe></div><iframe src="{embed}/two?token=secret"></iframe>
				<iframe src="/embed?5"></iframe>
				<script>document.getElementById('host').attachShadow({mode: 'open'}).innerHTML = '<iframe src="{deep}/embed?0"></iframe><slot></slot>'</script>`)
			// Depth first, across processes and a shadow root.
			for i, want := range []string{"{deep}/embed?0", "{top}/embed?4", "{embed}/two?token=secret", "{embed}/embed?a", "{embed}/embed?b", "{top}/embed?5"} {
				ok(t, b.SwitchFrame(withIndex(b.byURL("*"), i)))
				b.isAt(want)
			}
			msg := b.failure(b.SwitchFrame(b.byURL("*")), "6 frames match", "0: {deep}/embed", "2: {embed}/two", "5: {top}/embed")
			if strings.Contains(msg, "secret") {
				t.Errorf("a token in %s", msg)
			}
			b.isAt("{top}/embed?5") // a failed switch keeps the selection
			b.failure(b.SwitchFrame(within(withIndex(b.byURL("{embed}/embed*"), 2), 300)), "index 2 is out of range: 2 frames match")
			ok(t, b.SwitchFrame(toTop()))
			b.failure(b.SwitchFrame(bySelector(flow.Selector{CSS: "iframe"})), "4 frames match", "0: {deep}/embed", "3: {top}/embed")
			ok(t, b.SwitchFrame(withIndex(bySelector(flow.Selector{CSS: "iframe"}), 1)))
			b.isAt("{top}/embed?4")
		})

		b.at(t, "several matches beside a form named host", func(t *testing.T) {
			b.open(`<form name="host"></form><img name="host"><iframe src="{embed}/embed?a"></iframe><iframe src="{embed}/embed?b"></iframe>`)
			for i, want := range []string{"{embed}/embed?a", "{embed}/embed?b"} {
				ok(t, b.SwitchFrame(within(withIndex(b.byURL("{embed}/embed*"), i), 3000)))
				b.isAt(want)
			}
		})

		b.at(t, "timeouts", func(t *testing.T) {
			b.open("no frames")
			b.failure(b.SwitchFrame(within(b.byURL("{embed}/none?token=secret"), 300)), "no frame matches URL {embed}/none within 300ms; the page has no frames")
			many := strings.Repeat(`<iframe src="/embed?token=secret"></iframe>`, 23)
			b.open(many)
			msg := b.failure(b.SwitchFrame(within(b.byURL(strings.Replace(b.url("{embed}/x"), "://", "://me:secret@", 1)), 500)), "the page's frames are:\n  {top}/embed\n", "and 3 more")
			if strings.Contains(msg, "secret") {
				t.Errorf("a secret in %s", msg)
			}
			b.failure(b.SwitchFrame(within(b.byURL("http://localhost:*/embed?token=secret"), 300)), "no frame matches URL http://localhost:*/embed within")
			b.failure(b.SwitchFrame(bySelector(flow.Selector{CSS: "iframe"})), "23 frames match", "19: {top}/embed\n  and 3 more")
		})

		b.at(t, "another tab", func(t *testing.T) {
			b.open(`<iframe src="{embed}/embed?both"></iframe><iframe src="{embed}/embed?first"></iframe>`)
			first := b.page
			b.serve("/second", `<iframe src="{embed}/embed?both"></iframe>`)
			openTab(t, b.Driver, b.url("{top}/second"), "")
			ok(t, b.SwitchFrame(b.byURL("{embed}/embed?both"))) // one match, this tab's
			b.failure(b.SwitchFrame(within(b.byURL("{embed}/embed?first"), 500)), "no frame matches")
			ok(t, b.Execute(closeStep()))
			if b.page != first {
				t.Fatal("not back on the first tab")
			}
		})

		b.at(t, "dialogs", func(t *testing.T) {
			b.open(`<iframe src="{embed}/embed"></iframe>`)
			b.holdAlert()
			ok(t, b.SwitchFrame(b.byURL("{embed}/embed")))
			b.isAt("{embed}/embed")
			b.handle("/late", func(w http.ResponseWriter, _ *http.Request) {
				fmt.Fprint(w, "<p>start")
				w.(http.Flusher).Flush()
				time.Sleep(600 * time.Millisecond)
				fmt.Fprint(w, "<script>alert('from the frame')</script><p>end")
			})
			b.serve("/host", `<script>onload = () => { setTimeout(() => alert('from the page'), 300); const f = document.createElement('iframe'); f.src = '{embed}/late'; document.body.append(f) }</script>`)
			ok(t, b.Execute(b.link("{top}/host")))
			ok(t, b.SwitchFrame(b.byURL("{embed}/late")))
			b.isAt("{embed}/late")
		})

		b.at(t, "inside a busy frame", func(t *testing.T) {
			b.serve("/works", `<iframe id="in" src="/embed"></iframe><script>setTimeout(() => { for (const end = Date.now() + 5000; Date.now() < end;); }, 700)</script>`)
			b.open(`<iframe src="{embed}/works"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{embed}/works")))
			time.Sleep(time.Second)
			start := time.Now()
			b.failure(b.SwitchFrame(within(bySelector(flow.Selector{ID: "in"}), 1000)))
			if took := time.Since(start); b.isolated && took > 3*time.Second {
				t.Errorf("a wait of 1s took %s", took)
			}
			b.eventually("the frame answers again", func() bool { return b.script(`return 1`).Success })
		})

		if b.isolated {
			b.at(t, "a match inside a busy frame", func(t *testing.T) {
				b.serve("/holds", `<iframe src="/embed?inner"></iframe><script>onmessage = () => { for (const end = Date.now() + 1200; Date.now() < end;); }</script>`)
				b.open(`<iframe id="holds" src="{embed}/holds"></iframe><iframe src="{deep}/embed?outer"></iframe>`)
				b.eventually("every frame has its URL", func() bool { return len(b.urls("*/embed?*")) == 2 })
				busy := func() {
					b.inPage(`() => { document.getElementById('holds').contentWindow.postMessage(1, '*') }`)
					time.Sleep(50 * time.Millisecond)
				}
				busy()
				b.failure(b.SwitchFrame(b.byURL("*/embed?*")), "2 frames match")
				busy()
				ok(t, b.SwitchFrame(withIndex(b.byURL("*/embed?*"), 0)))
				b.isAt("{embed}/embed?inner")
				ok(t, b.SwitchFrame(toTop()))
			})
			b.at(t, "a busy frame", func(t *testing.T) {
				b.serve("/busy", `<script>setTimeout(() => { for (const end = Date.now() + 8000; Date.now() < end;); }, 50)</script>`)
				b.open(`<iframe src="{deep}/busy"></iframe><iframe src="{embed}/embed"></iframe>`)
				time.Sleep(200 * time.Millisecond)
				start := time.Now()
				ok(t, b.SwitchFrame(b.byURL("{embed}/embed")))
				if took := time.Since(start); took > 4*time.Second {
					t.Errorf("the busy frame held the step up for %s", took)
				}
			})
		}
	})
}

// What a timeout says of a look that failed after one that read the document,
// and of a tab whose frames were never read.
func TestSwitchFrame_TimedOutSaysWhy(t *testing.T) {
	s := &frameSearch{step: &flow.SwitchFrameStep{URL: "https://a.test/*"}, wait: 5 * time.Second,
		matched: 1, state: "interactive", loading: "https://a.test/x", last: errFrameCrashed}
	if got, want := s.timedOut().Error(), "the frame https://a.test/x did not finish loading within 5s (interactive) (last: its page crashed)"; got != want {
		t.Errorf("%q, want %q", got, want)
	}
	s = &frameSearch{step: s.step, wait: s.wait, index: &frameIndex{}, last: context.DeadlineExceeded}
	if got, want := s.timedOut().Error(), "no frame matches URL https://a.test/* within 5s (last: context deadline exceeded)"; got != want {
		t.Errorf("%q, want %q", got, want)
	}
}

func TestSwitchFrame_Follows(t *testing.T) {
	quickSteps(t)
	setWait(t, &heldDialogReadTimeout, 500*time.Millisecond)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/a", "a")
		b.serve("/b", "b")
		b.serve("/nest", `<iframe src="{deep}/a"></iframe>`)

		b.at(t, "navigations", func(t *testing.T) {
			b.open(`<iframe id="f" src="{embed}/a"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{embed}/a")))
			for i, to := range []string{"{embed}/b", "{deep}/a", "{top}/b", "{top}/a", "{embed}/b", "{embed}/a?again", "{top}/b"} {
				if i%2 == 0 { // itself, else by the page
					ok(t, b.script(b.url(`setTimeout(() => { location.href = '`+to+`' }, 0)`)))
				} else {
					b.inPage(b.url(`() => { document.getElementById('f').src = '` + to + `' }`))
				}
				b.eventually("the frame is followed to "+to, func() bool {
					r := b.script(`return location.href + ' ' + typeof window.__maestro`)
					return r.Success && r.Data == b.url(to)+" object"
				})
			}
			ok(t, b.SwitchFrame(toTop()))
			b.holdsSessions(0)
		})

		b.at(t, "removed", func(t *testing.T) {
			for _, url := range []string{"{embed}/nest", "{deep}/a"} { // it, and the one around it
				b.open(`page text<iframe id="f" src="{embed}/nest"></iframe>`)
				ok(t, b.SwitchFrame(b.byURL(url)))
				b.inPage(`() => document.getElementById('f').remove()`)
				r := b.script(`return 1`)
				b.failure(r, "the selected frame ("+url+") is gone: the page removed it; select another with switchFrame, or return to the page with switchFrame: {top: true}")
				if !errors.Is(r.Error, core.ErrFrameGone) {
					t.Errorf("not ErrFrameGone: %v", r.Error)
				}
				if _, err := b.Hierarchy(); !errors.Is(err, core.ErrFrameGone) {
					t.Errorf("Hierarchy: %v", err)
				}
				if text := treeText(t, b.PageHierarchy); !strings.Contains(text, "page text") {
					t.Errorf("PageHierarchy without the frame: %s", text)
				}
				b.failure(b.SwitchFrame(bySelector(flow.Selector{CSS: "iframe"})), "is gone")
				ok(t, b.SwitchFrame(toTop()))
				b.isAt("{top}/page")
			}
			// Removed by the step itself.
			b.open(`<iframe id="f" src="{embed}/a"></iframe><script>onmessage = () => document.getElementById('f').remove()</script>`)
			ok(t, b.SwitchFrame(b.byURL("{embed}/a")))
			if r := b.script(`parent.postMessage(1, '*'); await new Promise(() => {})`); r.Success {
				t.Error("a script outlived its frame")
			}
			b.failure(b.script(`return 1`), "is gone")
		})

		// The step has found its frame by then, and asks for its document.
		b.at(t, "loses the page around it as a step asks", func(t *testing.T) {
			for _, step := range []flow.Step{
				&flow.EvalBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepEvalBrowserScript}, Script: `return 1`},
				assertVisible(flow.Selector{Text: "a"}, 3000),
			} {
				for _, js := range []string{`location.href = '{embed}/b'; new Promise(() => {})`,
					`new Promise((r) => { const f = document.getElementById('f'); f.onload = r; f.src = '{embed}/b' })`} {
					b.open(`<iframe id="f" src="{embed}/nest"></iframe>`)
					ok(t, b.SwitchFrame(b.byURL("{deep}/a")))
					end, top, ended := proto.RuntimeEvaluate{Expression: b.url(js), AwaitPromise: true}, string(b.page.SessionID), false
					b.calls.set(func() {
						b.calls.fail = func(call cdpCall) error {
							if ended || call.method != "Runtime.callFunctionOn" {
								return nil
							}
							ended = true
							_, _ = b.calls.Browser.Call(b.page.GetContext(), top, end.ProtoReq(), end)
							return nil
						}
					})
					result := make(chan *core.CommandResult, 1)
					go func() { result <- b.Execute(step) }()
					select {
					case r := <-result:
						// A process of its own hears of the page's end a moment later, and
						// may answer before that.
						if !r.Success || !b.isolated {
							b.failure(r, "the selected frame ({deep}/a) is gone")
						}
					case <-time.After(15 * time.Second):
						t.Fatalf("%s goes on without its frame", step.Type())
					}
					b.calls.set(func() { b.calls.fail = nil })
					if !ended {
						t.Fatalf("%s asked nothing", step.Type())
					}
					ok(t, b.SwitchFrame(toTop()))
				}
			}
		})

		b.at(t, "removed during a read of the hierarchy", func(t *testing.T) {
			b.open(`page text<iframe id="f" src="{embed}/nest"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{deep}/a")))
			trees := 0
			b.calls.set(func() {
				b.calls.after = func(call cdpCall) {
					if call.method != "Accessibility.getFullAXTree" {
						return
					}
					if trees++; trees == 1 { // the tab's
						b.inPage(`() => document.getElementById('f').remove()`)
					}
				}
			})
			text := treeText(t, b.PageHierarchy)
			b.calls.set(func() { b.calls.after = nil })
			if trees == 0 || !strings.Contains(text, "page text") {
				t.Errorf("%d trees: %s", trees, text)
			}
			ok(t, b.SwitchFrame(toTop()))
		})

		b.at(t, "ends", func(t *testing.T) {
			b.serve("/other", "other")
			step := func(st flow.StepType) flow.BaseStep { return flow.BaseStep{StepType: st} }
			enter := func() {
				t.Helper()
				b.open(`<iframe src="{embed}/a"></iframe>`)
				ok(t, b.SwitchFrame(b.byURL("{embed}/a")))
			}
			for _, c := range []struct {
				step flow.Step
				at   string
			}{
				{b.link("{top}/other"), "{top}/other"},
				{&flow.OpenBrowserStep{BaseStep: step(flow.StepOpenBrowser), URL: b.url("{top}/other")}, "{top}/other"},
				{&flow.LaunchAppStep{BaseStep: step(flow.StepLaunchApp), AppID: b.url("{top}/other")}, "{top}/other"},
				{&flow.BackStep{BaseStep: step(flow.StepBack)}, ""},
				{&flow.StopAppStep{BaseStep: step(flow.StepStopApp)}, "about:blank"},
				{&flow.KillAppStep{BaseStep: step(flow.StepKillApp)}, "about:blank"},
			} {
				enter()
				ok(t, b.Execute(c.step))
				if b.frame != nil {
					t.Fatalf("%s left the frame selected", c.step.Type())
				}
				if c.at != "" {
					b.isAt(c.at)
				}
			}
			enter()
			openTab(t, b.Driver, b.url("{top}/other"), "second")
			b.isAt("{top}/other")
			enter()
			ok(t, b.Execute(&flow.SwitchTabStep{BaseStep: step(flow.StepSwitchTab), Index: 0}))
			if b.frame != nil {
				t.Error("switchTab left the frame selected")
			}
			enter()
			ok(t, b.Execute(closeStep()))
			if b.frame != nil {
				t.Error("closeTab left the frame selected")
			}
			if b.isolated {
				enter()
				if r := b.Execute(b.link("file:///etc/hosts")); r.Success {
					t.Fatal("a web-only browser opened a file")
				}
				b.isAt("{embed}/a") // a refused step changes nothing
			}
		})

		b.at(t, "hierarchy", func(t *testing.T) {
			b.serve("/words", "frame words")
			b.open(`page words<iframe src="{embed}/words"></iframe>`)
			if both, err := b.PageHierarchy(); err != nil || len(both) != len(must(b.Hierarchy())) {
				t.Errorf("with no frame selected the two differ (%v)", err)
			}
			ok(t, b.SwitchFrame(b.byURL("{embed}/words")))
			read := func() {
				t.Helper()
				if text := treeText(t, b.Hierarchy); !strings.Contains(text, "frame words") || strings.Contains(text, "page words") {
					t.Errorf("Hierarchy: %s", text)
				}
				if text := treeText(t, b.PageHierarchy); !strings.Contains(text, "frame words") || !strings.Contains(text, "page words") {
					t.Errorf("PageHierarchy: %s", text)
				}
			}
			read()
			// While a dialog is held the read is bounded: it answers, or
			// says which dialog holds the page.
			b.holdAlert()
			start := time.Now()
			if data, err := b.Hierarchy(); err != nil && !strings.Contains(err.Error(), "while a alert dialog is open") || err == nil && len(data) == 0 {
				t.Errorf("held: %d bytes, %v", len(data), err)
			}
			if took := time.Since(start); took > 4*time.Second {
				t.Errorf("held: %s", took)
			}
			ok(t, b.AnswerJavascriptDialog(answerStep(true, "")))
			read()
		})
	})
}

// A read of the hierarchy with a frame selected ends when the tab crashes, as it
// follows the frame or as it reads the frame's own tree, long before the stall
// limit.
func TestFrame_HierarchyEndsWithACrash(t *testing.T) {
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/still", `<p>Still</p>`)
		reads := []string{"DOM.getFrameOwner"}
		if !b.isolated { // a frame in a process of its own goes on answering
			reads = append(reads, "Accessibility.getFullAXTree")
		}
		for _, method := range reads {
			ok(t, b.Execute(b.link("{top}/still"))) // the tab works again
			b.open(`<iframe src="{embed}/still"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{embed}/still")))
			tab, sent := b.page, false
			b.calls.set(func() {
				b.calls.fail = func(call cdpCall) error {
					if call.method == method && !sent && (method == "DOM.getFrameOwner" || strings.Contains(call.params, "frameId")) {
						sent = true
						go func() { // past the recorder, which holds the read back meanwhile
							ctx, cancel := context.WithTimeout(tab.GetContext(), 5*time.Second)
							defer cancel()
							_, _ = b.calls.Browser.Call(ctx, string(tab.SessionID), "Page.crash", nil)
						}()
						time.Sleep(100 * time.Millisecond)
					}
					return nil
				}
			})
			start := time.Now()
			_, err := b.PageHierarchy()
			took := time.Since(start)
			b.calls.set(func() { b.calls.fail = nil })
			if !sent || !errors.Is(err, errTabCrashed) || took > crashTold {
				t.Errorf("a crash at %s (sent: %v): %v after %s", method, sent, err, took)
			}
		}
	})
}

// A frame at work answers no step, which says so once the step's time is over.
func TestSwitchFrame_NoAnswer(t *testing.T) {
	setWait(t, &viewportReadWait, 200*time.Millisecond) // before each step
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/a", "a")
		b.at(t, "no answer", func(t *testing.T) {
			b.open(`<iframe src="{embed}/a"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{embed}/a")))
			b.config.StallTimeout = 700 * time.Millisecond
			defer func() { b.config.StallTimeout = 0 }()
			ok(t, b.script(`setTimeout(() => { for (const end = Date.now() + 4000; Date.now() < end;); }, 50)`))
			time.Sleep(200 * time.Millisecond)
			start := time.Now()
			b.failure(b.script(`return 1`), "the selected frame ({embed}/a): no answer within 700ms")
			if _, err := b.Hierarchy(); err == nil || !strings.Contains(err.Error(), "no answer within 700ms") {
				t.Errorf("Hierarchy: %v", err)
			}
			if took := time.Since(start); took > 3*time.Second {
				t.Errorf("took %s", took)
			}
			b.eventually("the frame answers again", func() bool { return b.script(`return 1`).Success })
		})
	})
}

func must(data []byte, err error) []byte {
	if err != nil {
		panic(err)
	}
	return data
}

// treeText is the names in an accessibility tree.
func treeText(t *testing.T, read func() ([]byte, error)) string {
	t.Helper()
	data, err := read()
	if err != nil {
		t.Fatal(err)
	}
	var nodes []*proto.AccessibilityAXNode
	if err := json.Unmarshal(data, &nodes); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, n := range nodes {
		if n.Name != nil {
			names = append(names, n.Name.Value.Str())
		}
	}
	return strings.Join(names, "|")
}
