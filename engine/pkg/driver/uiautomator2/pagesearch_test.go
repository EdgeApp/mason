package uiautomator2

// Steps on a screen with a web page (U7), and what a native search costs
// beside it (U8). The page is scripted: webpage_test.go has the real ones.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

// webScreen is a screen with one WebView whose page a test sets, and native
// views beside it.
type webScreen struct {
	*testing.T
	d      *Driver
	client *MockUIA2Client
	phone  *countingShell
	socket *fakeSocket
	view   core.Bounds

	mu       sync.Mutex
	elements []pageElement
	partial  bool
	reads    int
	native   string            // the native views in the source
	found    map[string]string // what native queries find: a part of the query, and the text
	sources  []time.Time       // when the source was asked for
	finds    []time.Time       // when a native query was made
	sourceIn time.Duration
}

var webScreenView = box(0, 200, 1000, 2000)

// newWebScreen is a screen whose page is 500 CSS pixels wide, 2 pixels each.
func newWebScreen(t *testing.T, elements ...pageElement) *webScreen {
	t.Helper()
	s := &webScreen{T: t, view: webScreenView, elements: elements}
	page := viewAt("1", s.view)
	page.answer = reads(func() pageRead {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.reads++
		read := pageOf(500, 900, s.elements...)
		read.Partial = s.partial
		return read
	})
	var p *fakePhone
	p, s.socket = shopPhone(t, page)
	s.phone = &countingShell{phone: p}
	s.client = &MockUIA2Client{}
	s.d = New(s.client, &core.PlatformInfo{ScreenWidth: 1000, ScreenHeight: 2000}, s.phone)
	s.d.SetWebPages(p.openForward)
	t.Cleanup(s.d.CloseWebPages)
	s.client.sourceFunc = func() (string, error) { return s.client.sourceOnceFunc(context.Background()) }
	s.client.sourceOnceFunc = func(ctx context.Context) (string, error) {
		s.mu.Lock()
		s.sources = append(s.sources, time.Now())
		wait := s.sourceIn
		s.mu.Unlock()
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return "", ctx.Err()
		}
		return s.source(), nil
	}
	s.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) {
		if strings.Contains(selector, anyWebView) || strings.Contains(selector, compositorID) {
			return webViewShown(selector)
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		s.finds = append(s.finds, time.Now())
		for part, text := range s.found {
			if strings.Contains(selector, part) {
				return uiautomator2.NewCachedElement("native", text, uiautomator2.ElementRect{X: 10, Y: 20, Width: 30, Height: 40}), nil
			}
		}
		time.Sleep(5 * time.Millisecond) // a query's round trip
		return nil, errors.New("element not found")
	}
	return s
}

func (s *webScreen) source() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return `<hierarchy>` + s.native + emptyWebView(s.view) + `</hierarchy>`
}

func (s *webScreen) set(change func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	change()
}

// unread makes the page stop answering, or answer again.
func (s *webScreen) unread(on bool) {
	s.socket.update(func() { s.socket.silent = on })
	s.d.CloseWebPages()
	s.d.webPages.missPkg = ""
}

func (s *webScreen) run(step flow.Step) *core.CommandResult { return s.d.Execute(step) }

func within(ms int) flow.BaseStep { return flow.BaseStep{TimeoutMs: ms} }

func (s *webScreen) mustPass(step flow.Step) *core.CommandResult {
	s.Helper()
	res := s.run(step)
	if !res.Success {
		s.Errorf("%T: %v", step, res.Error)
	}
	return res
}

func (s *webScreen) mustFail(step flow.Step, words ...string) {
	s.Helper()
	res := s.run(step)
	if res.Success {
		s.Errorf("%T passes, want %q", step, words)
		return
	}
	for _, w := range words {
		if !strings.Contains(res.Message, w) {
			s.Errorf("%T: %q (%q) does not say %q", step, res.Error, res.Message, w)
		}
	}
}

// mustTap taps sel and checks that the tap is on the page's element at box.
func (s *webScreen) mustTap(sel flow.Selector, box ...float64) {
	s.Helper()
	s.client.clickCalls = nil
	s.mustPass(&flow.TapOnStep{Selector: sel, BaseStep: within(3000)})
	if len(s.client.clickCalls) != 1 {
		s.Errorf("tapOn %s: taps %v", sel.Describe(), s.client.clickCalls)
		return
	}
	at := s.client.clickCalls[0]
	x, y := float64(at.X-s.view.X)/2, float64(at.Y-s.view.Y)/2
	if x <= box[0] || y <= box[1] || x >= box[2] || y >= box[3] {
		s.Errorf("tapOn %s taps the page at %g,%g, want in %v", sel.Describe(), x, y, box)
	}
}

const unreadWords = "web page on screen could not be read"

func button(text string, box ...float64) pageElement {
	return pageElement{Class: "android.widget.Button", Text: text, Clickable: true, Box: [4]float64(box)}
}

func withID(id string, e pageElement) pageElement { e.ID = id; return e }

func TestPageSteps(t *testing.T) {
	s := newWebScreen(t,
		withID("heading", textAt("Welcome", 0, 0, 200, 40)),
		withID("go", button("Go", 0, 50, 100, 90)),
		button("More", 0, 100, 100, 140), button("More", 0, 150, 100, 190),
		pageElement{Class: "android.widget.Image", Name: "Chart", ID: "chart", Box: [4]float64{0, 200, 100, 240}},
		pageElement{Class: "android.widget.Button", Text: "OK", Name: "Accept", Box: [4]float64{0, 250, 100, 290}},
	)
	text, id := flow.Selector{Text: "Welcome"}, flow.Selector{ID: "go"}
	started := time.Now()
	s.mustPass(&flow.AssertVisibleStep{Selector: text, BaseStep: within(8000)})
	s.mustPass(&flow.AssertVisibleStep{Selector: id, BaseStep: within(8000)})
	s.mustTap(text, 0, 0, 200, 40)
	s.mustTap(id, 0, 50, 100, 90)
	s.mustPass(&flow.WaitUntilStep{Visible: &text, BaseStep: within(8000)})
	s.mustPass(&flow.WaitUntilStep{Visible: &id, BaseStep: within(8000)})
	if took := time.Since(started); took > 6*time.Second {
		t.Errorf("a match in the page took %v for six steps", took)
	}
	s.mustTap(flow.Selector{Text: "More", Index: "1"}, 0, 150, 100, 190)
	s.mustTap(flow.Selector{Text: "More", Below: &flow.Selector{Text: "Go"}}, 0, 100, 100, 140)
	s.mustTap(flow.Selector{Text: "Go", Above: &flow.Selector{ID: "chart"}}, 0, 50, 100, 90)
	s.mustPass(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "More"}, Count: "2", BaseStep: within(3000)})

	s.mustPass(&flow.DoubleTapOnStep{Selector: id, BaseStep: within(3000)})
	s.mustPass(&flow.LongPressOnStep{Selector: text, BaseStep: within(3000)})
	if len(s.client.doubleClickCalls) != 1 || s.client.doubleClickCalls[0].Y != 340 || len(s.client.longClickCalls) != 1 || s.client.longClickCalls[0].Y != 240 {
		t.Errorf("double tap %v, long press %v", s.client.doubleClickCalls, s.client.longClickCalls)
	}
	if info, err := s.d.LocateElement(text); err != nil || info.Bounds != box(0, 200, 400, 280) {
		t.Errorf("LocateElement: %+v, %v", info, err)
	}

	// The name is copied where there is no text.
	for _, c := range []struct {
		sel  flow.Selector
		want string
	}{
		{text, "Welcome"}, {id, "Go"}, {flow.Selector{Text: "Chart"}, "Chart"}, {flow.Selector{ID: "chart"}, "Chart"},
		{flow.Selector{Text: "Chart", Below: &flow.Selector{Text: "Go"}}, "Chart"}, {flow.Selector{Text: "Accept"}, "OK"},
	} {
		s.client.setClipboardCalls = nil
		s.mustPass(&flow.CopyTextFromStep{Selector: c.sel, BaseStep: within(3000)})
		if got := fmt.Sprint(s.client.setClipboardCalls); got != "["+c.want+"]" {
			t.Errorf("copyTextFrom %s: %s", c.sel.Describe(), got)
		}
	}
	// The same for a native match found only in the source.
	s.set(func() {
		s.native = `<android.widget.ImageView content-desc="Avatar" bounds="[0,0][100,100]" displayed="true" enabled="true"/>`
	})
	s.client.setClipboardCalls = nil
	s.mustPass(&flow.CopyTextFromStep{Selector: flow.Selector{Text: "Avatar"}, BaseStep: within(1000)})
	if got := fmt.Sprint(s.client.setClipboardCalls); got != "[Avatar]" {
		t.Errorf("copyTextFrom a native name: %s", got)
	}

	for _, sel := range []flow.Selector{text, id} {
		s.mustFail(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(1)}, "visible but was found")
		s.mustFail(&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(300)})
	}
	for _, sel := range []flow.Selector{{Text: "Nowhere"}, {ID: "nowhere"}} {
		s.mustPass(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(1)})
		s.mustPass(&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(1000)})
		for _, step := range []flow.Step{
			&flow.AssertVisibleStep{Selector: sel, BaseStep: within(700)},
			&flow.CopyTextFromStep{Selector: sel, BaseStep: within(700)},
			&flow.TapOnStep{Selector: sel, BaseStep: within(700)},
		} {
			if res := s.run(step); res.Success || errors.As(res.Error, new(*pageUnreadError)) {
				t.Errorf("%T of %s: %v", step, sel.Describe(), res.Error)
			}
		}
	}
	out, err := s.d.Hierarchy()
	if err != nil || !strings.Contains(string(out), `text="Welcome"`) {
		t.Errorf("Hierarchy: %v %s", err, out)
	}
}

// A page in landscape while the cached screen size is a portrait one.
func TestPageSteps_TurnedScreen(t *testing.T) {
	s := newWebScreen(t, withID("far", button("Far", 1250, 100, 1300, 140)), button("Out", 1600, 0, 1700, 40))
	s.view = box(0, 100, 3120, 1440)
	s.socket.update(func() { s.socket.pages[0].box = viewAt("1", s.view).box })
	s.socket.update(func() {
		s.socket.pages[0].answer = reads(func() pageRead { return pageOf(1560, 670, s.elements...) })
	})
	s.set(func() {
		s.native = `<android.widget.TextView text="Native" bounds="[2400,0][2600,90]" displayed="true"/>`
	})
	s.mustTap(flow.Selector{Text: "Far"}, 1250, 100, 1300, 140)
	s.mustTap(flow.Selector{ID: "far"}, 1250, 100, 1300, 140)
	s.mustPass(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "Far"}, Count: "1", BaseStep: within(1000)})
	s.mustFail(&flow.AssertNotVisibleStep{Selector: flow.Selector{Text: "Far"}, BaseStep: within(1)}, "visible but was found")
	for _, text := range []string{"Native", "Out"} {
		if _, err := s.d.searchScreen(flow.Selector{Text: text}, false); err == nil {
			t.Errorf("%s is found", text)
		}
	}
	// P25: it is wholly on the screen, whatever size was cached at attach.
	s.mustPass(&flow.ScrollUntilVisibleStep{Element: flow.Selector{Text: "Far"}, MaxScrolls: 1, BaseStep: within(5000)})
	if s.phone.swipes > 0 {
		t.Error("it scrolled past an element that was in view")
	}
}

func TestPageMatch_NativeFirst(t *testing.T) {
	s := newWebScreen(t, button("Delete", 0, 0, 100, 40), withID("exact", textAt("Page", 0, 50, 100, 90)))
	const title = `<android.widget.FrameLayout resource-id="dialog" bounds="[100,900][900,1300]" displayed="true"><android.widget.TextView text="Delete" bounds="[100,900][300,960]" displayed="true"/></android.widget.FrameLayout>`
	s.set(func() {
		s.native = title + `<android.widget.TextView resource-id="app:id/exact_title" text="Native" bounds="[0,100][300,180]" displayed="true"/>`
	})
	onTitle := func(sel flow.Selector) {
		t.Helper()
		info, err := s.d.searchScreen(sel, false)
		if err != nil || info.InWebPage || info.Bounds != box(100, 900, 300, 960) {
			t.Errorf("%s: %+v, %v", sel.Describe(), info, err)
		}
	}
	onTitle(flow.Selector{Text: "Delete"})
	onTitle(flow.Selector{Text: "Delete", ChildOf: &flow.Selector{ID: "dialog"}})
	onTitle(flow.Selector{Text: "Delete", Index: "0"})
	s.mustTap(flow.Selector{Text: "Delete", Index: "1"}, 0, 0, 100, 40)
	if info, err := s.d.searchScreen(flow.Selector{ID: "exact"}, false); err != nil || info.Text != "Native" {
		t.Errorf("a native part of an id: %+v, %v", info, err)
	}
	// Text in a page never taps the native view around it.
	s.set(func() {
		s.native = `<a clickable="true" bounds="[0,0][1000,2000]" displayed="true">`
		s.elements = []pageElement{textAt("Plain", 0, 0, 100, 40)}
	})
	source := strings.Replace(s.source(), `</hierarchy>`, `</a></hierarchy>`, 1)
	info, err := s.d.matchSource(s.d.withPages(source, true).source, flow.Selector{Text: "Plain"})
	if err != nil || info.Bounds != box(0, 200, 200, 280) {
		t.Errorf("text in a page: %+v, %v", info, err)
	}
}

func TestPageMatch_ExactID(t *testing.T) {
	at := func(id, text string, top float64) pageElement { return withID(id, button(text, 0, top, 100, top+20)) }
	s := newWebScreen(t,
		at("username", "wrong", 0), at("name", "right", 30),
		at("email-label", "wrong", 60), at("email", "right", 90),
		withID("login-form", button("wrong", 0, 120, 400, 200)), at("login", "right", 150),
		withID("header", textAt("right", 0, 300, 400, 360)), at("header-logo", "wrong", 310),
		at("under", "Under", 380),
		at("prefix-1", "one", 420), at("prefix-2", "two", 450),
	)
	find := func(sel flow.Selector) string {
		info, err := s.d.searchScreen(sel, false)
		if err != nil {
			return err.Error()
		}
		return info.Text
	}
	for _, id := range []string{"name", "email", "login", "header"} {
		if got := find(flow.Selector{ID: id}); got != "right" {
			t.Errorf("id %s is the %s one", id, got)
		}
	}
	s.mustPass(&flow.CopyTextFromStep{Selector: flow.Selector{ID: "email"}, BaseStep: within(2000)})
	if got := fmt.Sprint(s.client.setClipboardCalls); got != "[right]" {
		t.Errorf("copied %s", got)
	}
	header := &flow.Selector{ID: "header"}
	for _, c := range []struct {
		sel  flow.Selector
		want string
	}{
		{flow.Selector{Text: ".*", Below: header}, "Under"},
		{flow.Selector{Text: ".*", Below: &flow.Selector{ID: "under", Below: header}}, "one"},
		{flow.Selector{ID: "prefix"}, "one"},
		{flow.Selector{ID: "prefix", Index: "1"}, "two"},
		{flow.Selector{ID: "name", Index: "1"}, "right"},
		// Only the partial match meets the relation.
		{flow.Selector{ID: "name", Above: &flow.Selector{ID: "name"}}, "wrong"},
	} {
		if got := find(c.sel); got != c.want {
			t.Errorf("%s: %q, want %q", c.sel.Describe(), got, c.want)
		}
	}
	if n, err := s.d.countVisibleMatches(flow.Selector{ID: "name"}); n != 2 || err != nil {
		t.Errorf("%d matches of the id (%v), want 2", n, err)
	}
	s.set(func() { s.elements = s.elements[6:8] })
	if got := find(flow.Selector{Text: ".*", Below: header}); !strings.Contains(got, "no elements") {
		t.Errorf("below the last: %q", got)
	}
}

// P24: an anchor in the page is held by the page's own containers before the
// native views around the whole page.
func TestPageMatch_Containers(t *testing.T) {
	s := newWebScreen(t,
		withID("card-1", pageElement{Class: "android.view.View", Box: [4]float64{0, 0, 400, 100}}), textAt("Shoes", 10, 10, 100, 40), button("Buy", 10, 50, 100, 90),
		withID("card-2", pageElement{Class: "android.view.View", Box: [4]float64{0, 200, 400, 300}}), textAt("Hats", 10, 210, 100, 240), button("Buy", 10, 250, 100, 290),
	)
	s.set(func() {
		s.native = `<android.widget.LinearLayout resource-id="bar" bounds="[0,0][1000,190]" displayed="true"><android.widget.TextView text="Shoes" bounds="[0,0][300,100]" displayed="true"/></android.widget.LinearLayout>` +
			`<android.widget.FrameLayout resource-id="around" bounds="[0,0][1000,2000]" displayed="true" clickable="true"/>`
	})
	hats, shoes, buy := &flow.Selector{Text: "Hats"}, &flow.Selector{Text: "Shoes"}, &flow.Selector{Text: "Buy"}
	card2 := box(0, 600, 800, 800)
	for _, c := range []struct {
		name string
		sel  flow.Selector
		want core.Bounds
	}{
		{"containsChild", flow.Selector{ID: ".*", ContainsChild: hats}, card2},
		{"containsDescendants", flow.Selector{ID: ".*", ContainsDescendants: []*flow.Selector{hats, buy}}, card2},
		{"a native anchor keeps its native holder", flow.Selector{ID: "bar", ContainsChild: shoes}, box(0, 0, 1000, 190)},
		{"native descendants too", flow.Selector{ID: "bar", ContainsDescendants: []*flow.Selector{shoes}}, box(0, 0, 1000, 190)},
		// With no container in the page the native one is the answer.
		{"only a native holder", flow.Selector{ID: "around", ContainsChild: hats}, box(0, 0, 1000, 2000)},
		{"only a native holder of descendants", flow.Selector{ID: "around", ContainsDescendants: []*flow.Selector{hats}}, box(0, 0, 1000, 2000)},
	} {
		info, err := s.d.searchScreen(c.sel, false)
		if err != nil || info.Bounds != c.want {
			t.Errorf("%s: %+v, %v, want %v", c.name, info, err, c.want)
		}
	}
}

func TestPageUnread(t *testing.T) {
	s := newWebScreen(t, textAt("In the page", 0, 0, 100, 40))
	s.set(func() {
		s.native = `<android.widget.EditText hint="Search here" bounds="[0,0][400,50]" displayed="true" enabled="true"/>` +
			`<android.widget.Button text="Item" bounds="[0,60][100,90]" displayed="true" clickable="true"/><android.widget.Button text="Item" bounds="[0,100][100,130]" displayed="true" clickable="true"/>`
	})
	s.unread(true)
	item := flow.Selector{Text: "Item"}
	s.mustPass(&flow.TapOnStep{Selector: flow.Selector{Text: "Item", Index: "1"}, BaseStep: within(5000)})
	s.mustPass(&flow.TapOnStep{Selector: flow.Selector{Text: "Item", Below: &flow.Selector{Text: "Search here"}}, BaseStep: within(5000)})
	s.mustPass(&flow.TapOnStep{Selector: flow.Selector{Text: "Search here"}, BaseStep: within(5000)})
	if got := fmt.Sprint(s.client.clickCalls); got != "[{50 115} {50 75} {200 25}]" {
		t.Errorf("taps at %s", got)
	}
	s.mustPass(&flow.AssertVisibleStep{Selector: item, Count: "2", BaseStep: within(5000)})
	s.mustFail(&flow.AssertVisibleStep{Selector: item, Count: "3", BaseStep: within(1500)}, "last observed 2", unreadWords)

	gone, goneID := flow.Selector{Text: "Nowhere"}, flow.Selector{ID: "nowhere"}
	relative := flow.Selector{Text: "Nowhere", Below: &item}
	for _, sel := range []flow.Selector{gone, goneID, relative} {
		s.mustFail(&flow.AssertVisibleStep{Selector: sel, BaseStep: within(1500)}, unreadWords)
		s.mustFail(&flow.TapOnStep{Selector: sel, BaseStep: within(1500)}, unreadWords)
		s.mustFail(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(700)}, unreadWords)
		s.mustFail(&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(700)}, unreadWords)
		s.mustFail(&flow.WaitUntilStep{Visible: &sel, BaseStep: within(1500)}, unreadWords)
	}
	s.mustFail(&flow.ScrollUntilVisibleStep{Element: gone, MaxScrolls: 2, BaseStep: within(8000)}, unreadWords)
	if n := s.phone.swipes; n != 2 {
		t.Errorf("%d scrolls with the page unread", n)
	}

	// Once the page answers without the text, the checks pass.
	s.unread(false)
	for _, sel := range []flow.Selector{gone, goneID, relative} {
		s.mustPass(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(3000)})
		s.mustPass(&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(3000)})
	}

	// A page read in part gives its matches, and proves nothing gone.
	s.set(func() { s.partial = true })
	s.mustPass(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "In the page"}, BaseStep: within(3000)})
	s.mustFail(&flow.AssertNotVisibleStep{Selector: gone, BaseStep: within(1)}, unreadWords, "too large")
	s.mustFail(&flow.ScrollUntilVisibleStep{Element: gone, MaxScrolls: 1, BaseStep: within(5000)}, unreadWords, "too large")
}

// An outcome kept from a moment ago does not prove that something is gone.
func TestPageGone_LooksAgain(t *testing.T) {
	hidden := func(s *webScreen) {
		s.socket.update(func() { s.socket.pages[0].box = webView("1", false, 1000, 1800).box })
	}
	noSocket := func(s *webScreen) { s.phone.phone.names = nil }
	for name, hide := range map[string]func(*webScreen){"none visible": hidden, "no socket": noSocket} {
		for _, sel := range []flow.Selector{{Text: "Error"}, {ID: "error"}} {
			s := newWebScreen(t, withID("error", textAt("Error", 0, 0, 100, 40)))
			shown, names := s.socket.pages[0].box, s.phone.phone.names
			hide(s)
			s.d.withPages(s.source(), false) // the step before keeps it
			before := s.phone.calls
			s.mustPass(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(2000)})
			if got := s.phone.calls - before; got != 2 {
				t.Errorf("%s: %d shell calls for the check, want one look-up's 2", name, got)
			}
			s.socket.update(func() { s.socket.pages[0].box = shown })
			s.phone.phone.names = names
			s.mustFail(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(600)}, "visible but was found")
			hide(s)
			s.d.CloseWebPages()
			s.d.withPages(s.source(), true)
			s.socket.update(func() { s.socket.pages[0].box = shown })
			s.phone.phone.names = names
			s.mustFail(&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(600)})
		}
	}
}

func TestPageSearch_AppearsLate(t *testing.T) {
	// The source takes so long that the text comes after the last search.
	s := newWebScreen(t)
	s.set(func() { s.sourceIn = 300 * time.Millisecond })
	time.AfterFunc(900*time.Millisecond, func() { s.set(func() { s.elements = []pageElement{textAt("Late", 0, 0, 100, 40)} }) })
	s.mustPass(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "Late"}, BaseStep: within(1000)})
}

func TestPageSearch_Cancelled(t *testing.T) {
	for _, step := range []flow.Step{
		&flow.AssertVisibleStep{Selector: flow.Selector{Text: "Nowhere"}, BaseStep: within(20_000)},
		&flow.AssertVisibleStep{Selector: flow.Selector{ID: "nowhere"}, BaseStep: within(20_000)},
		&flow.TapOnStep{Selector: flow.Selector{Text: "Nowhere"}, BaseStep: within(20_000)},
		&flow.AssertNotVisibleStep{Selector: flow.Selector{Text: "Nowhere"}, BaseStep: within(20_000)},
		&flow.AssertNotVisibleStep{Selector: flow.Selector{ID: "nowhere"}, BaseStep: within(20_000)},
	} {
		s := newWebScreen(t, textAt("Next", 0, 0, 100, 40))
		answer := s.socket.pages[0].answer
		s.socket.update(func() { s.socket.pages[0].answer = nil }) // a read that takes its time
		ctx, cancel := context.WithCancel(context.Background())
		s.d.SetContext(ctx)
		time.AfterFunc(200*time.Millisecond, cancel)
		started := time.Now()
		if res := s.run(step); res.Success {
			t.Errorf("%T passes when cancelled", step)
		}
		if took := time.Since(started); took > 1500*time.Millisecond {
			t.Errorf("%T ended %v after its call was cancelled", step, took)
		}
		s.d.SetContext(context.Background())
		s.socket.update(func() { s.socket.pages[0].answer = answer })
		started = time.Now()
		s.mustPass(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "Next"}, BaseStep: within(5000)})
		if took := time.Since(started); took > 1500*time.Millisecond {
			t.Errorf("the next step took %v", took)
		}
	}
}

// The time of the runFlow around a step ends before the step's own: what only
// the source has, such as a hint, is still found, beside a web page or not.
func TestPageSearch_ParentDeadline(t *testing.T) {
	const field = `<android.widget.EditText hint="Search here" bounds="[0,0][400,50]" displayed="true" enabled="true"/>`
	for _, withPage := range []bool{false, true} {
		s := newWebScreen(t, textAt("Row", 0, 0, 100, 40))
		s.set(func() { s.native = field })
		if !withPage {
			s.client.findElementFunc = func(string, string) (*uiautomator2.Element, error) {
				time.Sleep(5 * time.Millisecond)
				return nil, errors.New("no such element: none")
			}
			s.client.sourceFunc = func() (string, error) { return "<hierarchy>" + field + "</hierarchy>", nil }
		} else { // the search beside the native polls never gets a source
			s.client.sourceFunc = func() (string, error) { return s.source(), nil }
			s.client.sourceOnceFunc = func(context.Context) (string, error) { return "", sealedErr() }
		}
		ctx, cancel := context.WithTimeout(context.Background(), 700*time.Millisecond)
		s.d.SetContext(ctx)
		started := time.Now()
		s.mustPass(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "Search here"}, BaseStep: within(3000)})
		if took := time.Since(started); took > 1500*time.Millisecond {
			t.Errorf("with a page %t: found after %v", withPage, took)
		}
		if res := s.run(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "Nowhere"}, BaseStep: within(3000)}); res.Success {
			t.Errorf("with a page %t: found what is nowhere", withPage)
		}
		cancel()
	}
}

func TestPageScrollUntilVisible(t *testing.T) {
	// Each row comes into view with the second scroll; the source is slow.
	for _, sel := range []flow.Selector{{Text: "Row 9"}, {ID: "row-9"}} {
		s := newWebScreen(t, textAt("Row 1", 0, 0, 100, 40))
		s.set(func() { s.sourceIn = 800 * time.Millisecond })
		scrolls := 0
		s.client.findElementFunc = wrapFind(s, func() {
			if n := s.phone.swipes; n > scrolls {
				scrolls = n
				if n == 2 {
					s.set(func() { s.elements = []pageElement{withID("row-9", textAt("Row 9", 0, 100, 100, 140))} })
				}
			}
		})
		s.mustPass(&flow.ScrollUntilVisibleStep{Element: sel, MaxScrolls: 5, BaseStep: within(30_000)})
		if scrolls != 2 {
			t.Errorf("%s: found after %d scrolls, want 2", sel.Describe(), scrolls)
		}
	}

	// It is in view after the first scroll only, and a read of the screen
	// takes longer than a find.
	for _, sel := range []flow.Selector{{Text: "Row 9"}, {ID: "row-9"}} {
		for _, filled := range []bool{false, true} { // before the scroll
			s := newWebScreen(t, textAt("Row 1", 0, 0, 100, 40))
			s.set(func() { s.sourceIn = 1500 * time.Millisecond })
			if filled {
				s.filledWhile(func() bool { return s.phone.swipes == 0 })
			}
			s.client.findElementFunc = wrapFind(s, func() {
				s.set(func() {
					s.elements = nil
					if s.phone.swipes == 1 {
						s.elements = []pageElement{withID("row-9", textAt("Row 9", 0, 100, 100, 140))}
					}
				})
			})
			s.mustPass(&flow.ScrollUntilVisibleStep{Element: sel, MaxScrolls: 4, BaseStep: within(30_000)})
			if s.phone.swipes != 1 {
				t.Errorf("%s, filled %t: %d scrolls, want 1", sel.Describe(), filled, s.phone.swipes)
			}
		}
	}

	// At the fold: cut by the page's end, it gets a scroll to grow by.
	s := newWebScreen(t, textAt("Fold", 0, 890, 100, 930))
	s.socket.update(func() {
		s.socket.pages[0].answer = reads(func() pageRead {
			page := pageOf(500, 900, textAt("Fold", 0, 890, 100, 930))
			page.Scrollable = true
			if s.phone.swipes > 0 {
				page.Elements[0] = textAt("Fold", 0, 500, 100, 540)
			}
			return page
		})
	})
	res := s.mustPass(&flow.ScrollUntilVisibleStep{Element: flow.Selector{Text: "Fold"}, MaxScrolls: 5, BaseStep: within(30_000)})
	if info, ok := res.Element, true; !ok || info == nil || info.Bounds.Height != 80 {
		t.Errorf("stopped at %+v", res.Element)
	}
}

// wrapFind runs before ahead of each of the screen's native queries.
func wrapFind(s *webScreen, before func()) func(string, string) (*uiautomator2.Element, error) {
	find := s.client.findElementFunc
	return func(strategy, selector string) (*uiautomator2.Element, error) {
		before()
		return find(strategy, selector)
	}
}

func TestInputText_NoElement(t *testing.T) {
	s := newWebScreen(t, withID("field", pageElement{Class: "android.widget.EditText", Box: [4]float64{0, 0, 200, 40}, Clickable: true}))
	focuses, held := true, true
	var asked []string
	page := s.socket.pages[0]
	read := page.answer
	s.socket.update(func() {
		page.answer = func(expression string) string {
			switch {
			case strings.HasPrefix(expression, holdPointScript):
				asked = append(asked, strings.TrimPrefix(expression, holdPointScript))
				if !held {
					return answered(nil)
				}
				return `{"id":$ID,"result":{"result":{"type":"object","objectId":"7"}}}`
			case expression == focusedScript:
				return fmt.Sprintf(`{"id":$ID,"result":{"result":{"type":"boolean","value":%t}}}`, focuses)
			}
			return read(expression)
		}
	})
	var typed []string
	s.client.sendKeyActionsFunc = func(text string) error { typed = append(typed, text); return nil }
	step := &flow.InputTextStep{Selector: flow.Selector{ID: "field"}, Text: "hi", BaseStep: within(3000)}
	s.mustPass(step)
	if fmt.Sprint(s.client.clickCalls) != "[{200 240}]" || strings.Join(typed, "") != "hi" || fmt.Sprint(asked) != "[(100.25, 20.25)]" {
		t.Errorf("taps %v, typed %q, asked the page at %v", s.client.clickCalls, typed, asked)
	}
	typed, focuses = nil, false
	s.mustFail(step, "did not take focus")
	held = false
	s.mustFail(step, "did not say what is at the field")
	held, focuses = true, true
	s.client.clickErr = errors.New("no session")
	s.mustFail(step, "failed to tap")
	s.client.clickErr = nil
	if len(typed) > 0 {
		t.Errorf("typed %q without the focus", typed)
	}

	// A native match found only in the source, by its hint.
	s.set(func() {
		s.native = `<android.widget.EditText hint="Search here" bounds="[0,0][400,50]" displayed="true" enabled="true"/>`
	})
	step = &flow.InputTextStep{Selector: flow.Selector{Text: "Search here"}, Text: "yo", BaseStep: within(700)}
	field := func(id string, x int) func() (*uiautomator2.Element, error) {
		return func() (*uiautomator2.Element, error) {
			e := uiautomator2.NewCachedElement(id, "", uiautomator2.ElementRect{X: x, Y: 0, Width: 400, Height: 50})
			e.SetSendKeysFunc(func(text string) error { typed = append(typed, text); return nil })
			return e, nil
		}
	}
	s.client.activeElementFunc = field("other", 5000)
	s.mustFail(step, "did not take focus")
	s.client.activeElementFunc = nil
	s.mustFail(step, "did not take focus")
	if len(typed) > 0 {
		t.Errorf("typed %q into another field", typed)
	}
	s.client.clickFunc = func(int, int) error { s.client.activeElementFunc = field("search", 0); return nil }
	s.mustPass(step)
	if fmt.Sprint(typed) != "[yo]" {
		t.Errorf("typed %q", typed)
	}
	// A cancelled wait ends.
	s.client.activeElementFunc, s.client.clickFunc = nil, nil
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	s.d.SetContext(ctx)
	if err := s.d.focusByTap(&core.ElementInfo{}); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
	if err := s.d.focusByTap(nil); err == nil {
		t.Error("no match passes")
	}
}

// Of two pages at the point, the one with the match is asked, wherever its view
// is in the source: Android orders sibling views by their place.
func TestInputText_OverlappingViews(t *testing.T) {
	for _, c := range []struct {
		name        string
		under, over core.Bounds
		overFirst   bool
		tap         string
	}{
		{"a sheet", box(0, 200, 1000, 2000), box(100, 800, 900, 1400), false, "[{300 840}]"},
		{"a full-screen overlay", box(0, 200, 1000, 2000), box(0, 0, 1000, 2000), true, "[{250 50}]"},
	} {
		focusing := func(page *fakePage, field string, focuses bool) *fakePage {
			read := page.answer
			if field != "" {
				read = reads(func() pageRead {
					return pageOf(400, 300, withID(field, pageElement{Class: "android.widget.EditText", Box: [4]float64{0, 0, 200, 40}, Clickable: true}))
				})
			}
			page.answer = func(expression string) string {
				switch {
				case strings.HasPrefix(expression, holdPointScript):
					return `{"id":$ID,"result":{"result":{"type":"object","objectId":"7"}}}`
				case expression == focusedScript:
					return fmt.Sprintf(`{"id":$ID,"result":{"result":{"type":"boolean","value":%t}}}`, focuses)
				}
				return read(expression)
			}
			return page
		}
		p, _ := shopPhone(t, focusing(viewAt("under", c.under, "Shop"), "", false), focusing(viewAt("over", c.over), "card", true))
		views := emptyWebView(c.under) + emptyWebView(c.over)
		if c.overFirst {
			views = emptyWebView(c.over) + emptyWebView(c.under)
		}
		typed := ""
		client := &MockUIA2Client{
			sourceData:         `<hierarchy>` + views + `</hierarchy>`,
			findElementFunc:    func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) },
			sendKeyActionsFunc: func(text string) error { typed += text; return nil },
		}
		d := New(client, &core.PlatformInfo{ScreenWidth: 1000, ScreenHeight: 2000}, p)
		d.SetWebPages(p.openForward)
		res := d.Execute(&flow.InputTextStep{Selector: flow.Selector{ID: "card"}, Text: "42", BaseStep: within(5000)})
		if !res.Success || typed != "42" || fmt.Sprint(client.clickCalls) != c.tap {
			t.Errorf("%s: %v, typed %q, taps %v", c.name, res.Error, typed, client.clickCalls)
		}
		d.CloseWebPages()
	}
}

// focusAt has the page say where the focus is, as pageFocusScript does.
func focusAt(page *fakePage, at string) *fakePage {
	read := page.answer
	page.answer = func(expression string) string {
		if expression == pageFocusScript {
			return answered(at)
		}
		return read(expression)
	}
	return page
}

// Every page on screen is asked where the focus is, whichever the last read
// had, and all must answer.
func TestFocusedOffField(t *testing.T) {
	ask := func(d *Driver, want, known bool, name string) {
		t.Helper()
		if got, err := d.webPages.focusedOffField(context.Background()); got != want || (err == nil) != known {
			t.Errorf("%s: %t, %v", name, got, err)
		}
	}
	for at, want := range map[string]bool{"page": true, "field": false, "elsewhere": false} {
		p, _ := chromePhone(t, focusAt(tab("1", "visible"), at))
		ask(p.driver(t), want, true, "Chrome, "+at)
	}

	under, over := box(0, 0, 1000, 2000), box(100, 800, 900, 1400)
	for _, c := range []struct {
		under, over string
		want        bool
	}{
		{"elsewhere", "field", false}, {"elsewhere", "page", true}, {"page", "elsewhere", true},
		{"page", "field", false}, {"elsewhere", "elsewhere", false},
	} {
		sheet := focusAt(viewAt("over", over), c.over)
		p, s := shopPhone(t, focusAt(viewAt("under", under), c.under))
		d := p.driver(t)
		// Only the page underneath was read before the sheet came up.
		d.client.(*MockUIA2Client).sourceData = `<hierarchy>` + emptyWebView(under) + `</hierarchy>`
		if screen, err := d.screenSource(); err != nil || screen.views != 1 {
			t.Fatalf("%v, %d views", err, screen.views)
		}
		s.update(func() { s.pages = append(s.pages, sheet) })
		ask(d, c.want, true, "a sheet: "+c.under+", "+c.over)
	}

	p, s := shopPhone(t, focusAt(viewAt("under", under), "page"), focusAt(viewAt("over", over), "elsewhere"))
	d := p.driver(t)
	s.update(func() { s.pages[1].state = "" })
	ask(d, false, false, "a silent sheet")
	p.update(func() { p.sockets, p.names = nil, nil })
	d.CloseWebPages()
	ask(d, false, false, "no socket")
	p.update(func() { p.front = "" })
	ask(d, false, false, "no app in front")
}

// --- U8 ------------------------------------------------------------------

func TestNativeCost_NoWebView(t *testing.T) {
	s := newWebScreen(t)
	looks := 0
	s.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) {
		if strings.HasPrefix(selector, anyWebView) {
			looks++
		}
		time.Sleep(5 * time.Millisecond)
		return nil, errors.New("element not found")
	}
	s.mustFail(&flow.AssertVisibleStep{Selector: flow.Selector{ID: "nowhere"}, BaseStep: within(2000)})
	if looks < 2 || looks > 5 || len(s.sources) > 0 || s.phone.calls > 0 {
		t.Errorf("%d looks, %d sources, %d shell calls in 2 s", looks, len(s.sources), s.phone.calls)
	}
	sel := flow.Selector{ID: "nowhere"}
	s.mustPass(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(1000)})
	s.mustPass(&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(1000)})
	if len(s.sources) > 0 {
		t.Errorf("%d sources to see that there is no web view", len(s.sources))
	}
	// Without a way to pages, nothing is looked for.
	s.d.webPages, looks = nil, 0
	s.mustFail(&flow.AssertVisibleStep{Selector: flow.Selector{ID: "nowhere"}, BaseStep: within(100)})
	if looks > 0 {
		t.Errorf("%d looks without an opener", looks)
	}
}

// filled makes the screen's WebView one that UiAutomator shows the page in.
func (s *webScreen) filled() { s.filledWhile(func() bool { return true }) }

// filledWhile is filled for as long as is says so.
func (s *webScreen) filledWhile(is func() bool) {
	find := s.client.findElementFunc
	s.client.findElementFunc = func(strategy, selector string) (*uiautomator2.Element, error) {
		if is() && strings.HasPrefix(selector, anyWebView) && !strings.Contains(selector, "instance(1)") {
			return uiautomator2.NewCachedElement("view", "", uiautomator2.ElementRect{}), nil
		}
		return find(strategy, selector)
	}
	source := s.client.sourceOnceFunc
	s.client.sourceOnceFunc = func(ctx context.Context) (string, error) {
		out, err := source(ctx)
		if !is() {
			return out, err
		}
		return strings.Replace(out, `displayed="true"/>`, `displayed="true"><android.view.View text="Shown" bounds="[0,200][100,300]" displayed="true"/></android.webkit.WebView>`, 1), err
	}
}

func TestNativeCost_FilledWebView(t *testing.T) {
	gone := flow.Selector{ID: "nowhere"}
	for name, step := range map[string]flow.Step{
		"assertVisible": &flow.AssertVisibleStep{Selector: gone, BaseStep: within(6000)},
		"waitUntil":     &flow.WaitUntilStep{Visible: &gone, BaseStep: within(6000)},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newWebScreen(t)
			s.filled()
			s.set(func() { s.sourceIn = 800 * time.Millisecond })
			s.mustFail(step)
			// The third is the look at the deadline.
			if len(s.sources) != 3 || s.sources[1].Sub(s.sources[0]) < filledPause {
				t.Errorf("sources at %v", s.sources)
			}
			between := 0
			for _, at := range s.finds {
				if len(s.sources) == 3 && at.After(s.sources[0]) && at.Before(s.sources[1]) {
					between++
				}
			}
			if between < 20 || s.phone.calls > 0 {
				t.Errorf("%d native queries between the sources, %d shell calls", between, s.phone.calls)
			}
		})
	}
	t.Run("appears", func(t *testing.T) {
		t.Parallel()
		s := newWebScreen(t)
		s.filled()
		s.set(func() { s.sourceIn = 800 * time.Millisecond })
		started := time.Now()
		time.AfterFunc(2*time.Second, func() { s.set(func() { s.found = map[string]string{"soon": "Soon"} }) })
		s.mustPass(&flow.AssertVisibleStep{Selector: flow.Selector{ID: "soon"}, BaseStep: within(6000)})
		if took := time.Since(started); took > 2700*time.Millisecond {
			t.Errorf("found after %v", took)
		}
	})
	t.Run("gone", func(t *testing.T) {
		t.Parallel()
		s := newWebScreen(t)
		s.filled()
		s.mustPass(&flow.AssertNotVisibleStep{Selector: gone, BaseStep: within(3000)})
		s.mustPass(&flow.WaitUntilStep{NotVisible: &gone, BaseStep: within(3000)})
		if len(s.sources) != 2 || s.phone.calls > 0 {
			t.Errorf("%d sources, %d shell calls for two checks", len(s.sources), s.phone.calls)
		}
	})
}

// An app that gives no way to its page: the native queries are all there is.
func TestNativeCost_NoSocket(t *testing.T) {
	s := newWebScreen(t)
	s.phone.phone.names = nil
	s.set(func() { s.sourceIn = 300 * time.Millisecond })
	s.mustFail(&flow.AssertVisibleStep{Selector: flow.Selector{ID: "nowhere"}, BaseStep: within(5000)})
	if len(s.sources) != 3 || s.sources[1].Sub(s.sources[0]) < filledPause {
		t.Errorf("sources at %v", s.sources)
	}
}

// Each scroll reads a page once, and a native screen costs one look for an id.
func TestNativeCost_Scrolls(t *testing.T) {
	const scrolls = 4
	scroll := func(s *webScreen, sel flow.Selector) {
		s.client.findElementsCalls = 0
		s.set(func() { s.sources, s.reads = nil, 0 })
		s.mustFail(&flow.ScrollUntilVisibleStep{Element: sel, MaxScrolls: scrolls, BaseStep: within(30_000)})
	}
	text, id := flow.Selector{Text: "Nowhere"}, flow.Selector{ID: "nowhere"}
	s := newWebScreen(t, textAt("Row", 0, 0, 100, 40))
	s.set(func() { s.sourceIn = 400 * time.Millisecond })
	scroll(s, text)
	if len(s.sources) != scrolls || s.reads != scrolls {
		t.Errorf("a text in a page: %d sources and %d reads in %d scrolls", len(s.sources), s.reads, scrolls)
	}
	scroll(s, id)
	if len(s.sources) > scrolls+1 || s.reads > scrolls+1 {
		t.Errorf("an id in a page: %d sources and %d reads in %d scrolls", len(s.sources), s.reads, scrolls)
	}

	// Where the native queries cover the screen, an id costs one source, and
	// a text the one at the end of its find.
	s = newWebScreen(t)
	s.filled()
	scroll(s, id)
	if len(s.sources) != 1 || s.phone.calls > 0 {
		t.Errorf("an id over a filled view: %d sources and %d shell calls in %d scrolls", len(s.sources), s.phone.calls, scrolls)
	}
	scroll(s, text)
	if len(s.sources) != scrolls {
		t.Errorf("a text over a filled view: %d sources in %d scrolls", len(s.sources), scrolls)
	}
	// Each find is 1 s, so the pause of 3 s ends once at most.
	s = newWebScreen(t)
	s.phone.phone.names = nil
	scroll(s, id)
	if len(s.sources) > 2 || s.phone.calls > 2*2 {
		t.Errorf("an id with no socket: %d sources and %d shell calls in %d scrolls", len(s.sources), s.phone.calls, scrolls)
	}

	s = newWebScreen(t)
	find := s.client.findElementFunc
	s.client.findElementFunc = func(strategy, selector string) (*uiautomator2.Element, error) {
		if strings.Contains(selector, anyWebView) {
			return nil, errors.New("no such element: none")
		}
		return find(strategy, selector)
	}
	s.client.sourceFunc = func() (string, error) {
		s.set(func() { s.sources = append(s.sources, time.Now()) })
		return `<hierarchy><android.widget.TextView text="Row" bounds="[0,0][100,40]" displayed="true"/></hierarchy>`, nil
	}
	scroll(s, id)
	if s.client.findElementsCalls != scrolls || len(s.sources) > 0 {
		t.Errorf("a native id: %d looks and %d sources in %d scrolls", s.client.findElementsCalls, len(s.sources), scrolls)
	}
	scroll(s, text)
	if s.client.findElementsCalls != 1 || len(s.sources) != scrolls {
		t.Errorf("a native text: %d looks and %d sources in %d scrolls", s.client.findElementsCalls, len(s.sources), scrolls)
	}

	s.client.findElementsCalls = 0
	s.mustPass(&flow.AssertNotVisibleStep{Selector: id, BaseStep: within(1000)})
	if s.client.findElementsCalls != 1 {
		t.Errorf("assertNotVisible looked %d times", s.client.findElementsCalls)
	}
}

func TestNativeCost_EmptyWebView(t *testing.T) {
	s := newWebScreen(t)
	s.set(func() { s.sourceIn = 800 * time.Millisecond })
	s.mustFail(&flow.AssertVisibleStep{Selector: flow.Selector{ID: "nowhere"}, BaseStep: within(5000)})
	if len(s.sources) < 2 || len(s.sources) > 4 {
		t.Fatalf("%d sources in 5 s", len(s.sources))
	}
	for i := 1; i < len(s.sources); i++ {
		if gap := s.sources[i].Sub(s.sources[i-1]); gap < 1600*time.Millisecond {
			t.Errorf("a search began %v after the last one did", gap)
		}
	}
}

// A server that gives up on every source.
func TestNativeCost_Sealed(t *testing.T) {
	gone := flow.Selector{ID: "nowhere"}
	sealed := func(s *webScreen) {
		s.client.sourceOnceFunc = func(context.Context) (string, error) {
			s.set(func() { s.sources = append(s.sources, time.Now()) })
			return "", sealedErr()
		}
		s.client.sourceFunc = func() (string, error) {
			t.Error("the source is asked for with retries")
			return "", sealedErr()
		}
	}
	s := newWebScreen(t)
	sealed(s)
	s.mustFail(&flow.AssertVisibleStep{Selector: gone, BaseStep: within(1800)})
	if n := len(s.sources); n < 3 || n > 5 { // the last is the look at the deadline
		t.Errorf("%d sources in 1.8 s", n)
	}
	for _, step := range []flow.Step{
		&flow.AssertNotVisibleStep{Selector: gone, BaseStep: within(1300)},
		&flow.WaitUntilStep{NotVisible: &gone, BaseStep: within(1300)},
	} {
		s.mustFail(step, "source could not be read")
	}
	for _, cmd := range s.phone.others {
		if strings.Contains(cmd, "uiautomator") {
			t.Errorf("the device was asked to %s", cmd)
		}
	}

	// Over a filled view the native queries have the answer.
	s = newWebScreen(t)
	s.filled()
	sealed(s)
	s.mustFail(&flow.WaitUntilStep{Visible: &gone, BaseStep: within(1300)})
	s.set(func() { s.sources = nil })
	s.mustPass(&flow.AssertNotVisibleStep{Selector: gone, BaseStep: within(1300)})
	s.mustPass(&flow.WaitUntilStep{NotVisible: &gone, BaseStep: within(1300)})
	if len(s.sources) != 2 || s.phone.calls > 0 {
		t.Errorf("%d sources, %d shell calls for two checks", len(s.sources), s.phone.calls)
	}
}

func TestWebViewsFilled(t *testing.T) {
	for _, c := range []struct {
		name  string
		shown []string
		want  bool
	}{
		{"none", nil, true},
		{"one filled", []string{"instance(0)", "instance(0).child"}, true},
		{"one empty", []string{"instance(0)"}, false},
		{"the second empty", []string{"instance(0)", "instance(0).child", "instance(1)"}, false},
		{"four filled", []string{"instance(0)", "instance(0).child", "instance(1)", "instance(1).child", "instance(2)", "instance(2).child", "instance(3)", "instance(3).child"}, false},
		{"a browser's empty view", []string{"holder"}, false},
		{"a browser's filled view", []string{"holder", "holder.child", "instance(0)", "instance(0).child"}, true},
	} {
		d := New(&MockUIA2Client{findElementFunc: func(_, selector string) (*uiautomator2.Element, error) {
			key := "holder"
			if !strings.HasPrefix(selector, anyCompositor) {
				key = strings.TrimPrefix(selector, anyWebView+".")
				key, _, _ = strings.Cut(key, ".")
			}
			if strings.Contains(selector, "childSelector") {
				key += ".child"
			}
			for _, name := range c.shown {
				if name == key {
					return nil, nil
				}
			}
			return nil, errors.New("not found")
		}}, nil, nil)
		if got, err := d.webViewsFilled(); got != c.want || err != nil {
			t.Errorf("%s: %t, %v", c.name, got, err)
		}
	}
}

// A server that does not answer proves nothing gone, whatever it is asked.
func TestPageGone_DeadServer(t *testing.T) {
	for _, dead := range []error{context.DeadlineExceeded, errors.New("send request: EOF"), errors.New("server error 404: page not found")} {
		for _, sel := range []flow.Selector{{Text: "Hello"}, {ID: "hello"}, {Text: "Hello", Index: "1"}} {
			s := newWebScreen(t, withID("hello", textAt("Hello", 0, 0, 100, 40)))
			s.client.findElementFunc = func(string, string) (*uiautomator2.Element, error) { return nil, dead }
			s.client.sourceFunc = func() (string, error) { return "", dead }
			s.client.sourceOnceFunc = func(context.Context) (string, error) { return "", dead }
			s.mustFail(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(300)})
			s.mustFail(&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(300)})
		}
	}
	// It dies between two of the questions.
	for after := range 5 {
		asked := 0
		d := New(&MockUIA2Client{findElementFunc: func(_, selector string) (*uiautomator2.Element, error) {
			if asked++; asked > after {
				return nil, context.DeadlineExceeded
			}
			if strings.HasPrefix(selector, anyCompositor) || strings.HasPrefix(selector, anyWebView+".instance(0)") {
				return nil, nil
			}
			return nil, errors.New("no such element: none")
		}}, nil, nil)
		if d.isCoveredNatively() {
			t.Errorf("a server that died after %d answers covers the screen", after)
		}
	}
}

// A server that fails at once is asked at a pace, up to the deadline.
func TestPageGone_DeadServerPace(t *testing.T) {
	for _, sel := range []flow.Selector{{Text: "Hello"}, {ID: "hello"}, {Text: "Hello", Index: "1"}} {
		s := newWebScreen(t)
		var mu sync.Mutex
		asked, dead := 0, true
		ask := func() error {
			mu.Lock()
			defer mu.Unlock()
			asked++
			if dead {
				return errors.New("send request: EOF")
			}
			return errors.New("no such element: none")
		}
		s.client.findElementFunc = func(string, string) (*uiautomator2.Element, error) { return nil, ask() }
		s.client.sourceFunc = func() (string, error) {
			if err := ask(); strings.HasPrefix(err.Error(), "send request") {
				return "", err
			}
			return "<hierarchy></hierarchy>", nil
		}
		step := &flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(1700)}
		started := time.Now()
		s.mustFail(step)
		// Five polls: at 0, 0.5, 1 and 1.5 s and at the deadline.
		if took := time.Since(started); asked > 5*8 || took > 2200*time.Millisecond {
			t.Errorf("%s: %d requests in %v", sel.Describe(), asked, took)
		}
		// It is back between the last poll and the deadline.
		mu.Lock()
		asked = 0
		mu.Unlock()
		time.AfterFunc(1600*time.Millisecond, func() { mu.Lock(); defer mu.Unlock(); dead = false })
		s.mustPass(step)
	}
}

// Only the element's own queries fail, on a screen with no web view.
func TestPageGone_FailedQueries(t *testing.T) {
	for _, gone := range []bool{true, false} {
		sel := flow.Selector{ID: "x"}
		for _, step := range []flow.Step{
			&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(1200)},
			&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(1200)},
		} {
			s := newWebScreen(t)
			failures := 0
			s.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) {
				switch {
				case strings.Contains(selector, anyWebView) || strings.Contains(selector, compositorID):
					return nil, errors.New("no such element: none")
				case !gone || failures < 2:
					failures++
					return nil, errors.New("send request: context deadline exceeded")
				}
				return nil, errors.New("no such element: none")
			}
			if gone { // the server answers again
				s.mustPass(step)
				if failures != 2 {
					t.Errorf("%T: %d failed queries", step, failures)
				}
			} else {
				s.mustFail(step, "could not be searched", "send request")
			}
		}
	}
	// A text's poll reads the source, which has the answer.
	s := newWebScreen(t, textAt("Hello", 0, 0, 100, 40))
	find := s.client.findElementFunc
	s.client.findElementFunc = func(strategy, selector string) (*uiautomator2.Element, error) {
		if strings.Contains(selector, anyWebView) {
			return find(strategy, selector)
		}
		return nil, errors.New("invalid selector: Unclosed group")
	}
	s.mustPass(&flow.AssertNotVisibleStep{Selector: flow.Selector{Text: "Bye"}, BaseStep: within(1)})
	s.mustFail(&flow.AssertNotVisibleStep{Selector: flow.Selector{Text: "Hello"}, BaseStep: within(1)}, "was found")
}

// A source that arrives empty or cut off is one that was not read.
func TestPageGone_BrokenSource(t *testing.T) {
	for name, broken := range map[string]func(string) string{
		"empty":     func(string) string { return "" },
		"truncated": func(source string) string { return source[:len(source)-len("</hierarchy>")] },
	} {
		for _, sel := range []flow.Selector{{Text: "Hello"}, {ID: "hello"}, {Text: "Hello", Index: "1"}} {
			for _, filled := range []bool{false, true} {
				s := newWebScreen(t, withID("hello", textAt("Hello", 0, 0, 100, 40)))
				if filled {
					s.filled()
				}
				source := s.client.sourceOnceFunc
				s.client.sourceOnceFunc = func(ctx context.Context) (string, error) {
					out, err := source(ctx)
					return broken(out), err
				}
				for _, step := range []flow.Step{
					&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(300)},
					&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(300)},
				} {
					// Over a filled view the native queries have the answer,
					// when they were made: none can be for an index.
					if res := s.run(step); res.Success != (filled && !needsSource(sel)) {
						t.Errorf("%s, %s, filled %t: %T: %v", name, sel.Describe(), filled, step, res.Error)
					}
				}
			}
		}
	}
}

// A native screen whose source fails: no query was made for these selectors.
func TestPageGone_NeedsSource(t *testing.T) {
	for _, sel := range []flow.Selector{
		{Text: "Delete", Index: "1"},
		{Text: "Delete", Below: &flow.Selector{Text: "Header"}},
		{ID: "del", Width: 100},
	} {
		s := newWebScreen(t)
		s.client.findElementFunc = func(string, string) (*uiautomator2.Element, error) {
			return nil, errors.New("no such element: none")
		}
		var fails error = errors.New("send request: context deadline exceeded")
		s.client.sourceFunc = func() (string, error) { return "<hierarchy></hierarchy>", fails }
		steps := []flow.Step{
			&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(300)},
			&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(300)},
		}
		for _, step := range steps {
			s.mustFail(step, "failed to get page source")
		}
		fails = nil
		for _, step := range steps {
			s.mustPass(step)
		}
	}
}

// The page comes up just after a step that found none, and stays within what
// the next short step waits.
func TestPageSearch_NextStepLooksAgain(t *testing.T) {
	for _, sel := range []flow.Selector{{Text: "Error"}, {ID: "error"}} {
		s := newWebScreen(t, withID("error", textAt("Error", 0, 0, 100, 40)))
		shown := s.socket.pages[0].box
		s.socket.update(func() { s.socket.pages[0].box = webView("1", false, 1000, 1800).box })
		s.mustFail(&flow.AssertVisibleStep{Selector: sel, BaseStep: within(1000)})
		s.socket.update(func() { s.socket.pages[0].box = shown })
		s.mustPass(&flow.AssertVisibleStep{Selector: sel, BaseStep: within(1000)})

		// The same for a page that answers again.
		gone := flow.Selector{Text: sel.Text + "s", ID: sel.ID}
		if sel.ID != "" {
			gone = flow.Selector{ID: "nowhere"}
		}
		s.unread(true)
		s.mustFail(&flow.AssertNotVisibleStep{Selector: gone, BaseStep: within(1)}, unreadWords)
		s.socket.update(func() { s.socket.silent = false })
		s.mustPass(&flow.AssertNotVisibleStep{Selector: gone, BaseStep: within(1000)})
	}
	// Within one step, a text that comes up after its first look.
	s := newWebScreen(t, textAt("Error", 0, 0, 100, 40))
	shown := s.socket.pages[0].box
	s.socket.update(func() { s.socket.pages[0].box = webView("1", false, 1000, 1800).box })
	time.AfterFunc(400*time.Millisecond, func() { s.socket.update(func() { s.socket.pages[0].box = shown }) })
	s.mustPass(&flow.AssertVisibleStep{Selector: flow.Selector{Text: "Error"}, BaseStep: within(1000)})
}

// A page that replaces a filled view while the search pauses.
func TestPageSearch_LastLookForAnID(t *testing.T) {
	late := flow.Selector{ID: "late"}
	for name, step := range map[string]flow.Step{
		"assertVisible": &flow.AssertVisibleStep{Selector: late, BaseStep: within(2000)},
		"waitUntil":     &flow.WaitUntilStep{Visible: &late, BaseStep: within(2000)},
		"tapOn":         &flow.TapOnStep{Selector: late, BaseStep: within(2000)},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newWebScreen(t, withID("late", textAt("Late", 0, 0, 100, 40)))
			empty := s.client.sourceOnceFunc
			s.filled()
			filled := s.client.sourceOnceFunc
			started := time.Now()
			s.client.sourceOnceFunc = func(ctx context.Context) (string, error) {
				if time.Since(started) > 500*time.Millisecond {
					return empty(ctx)
				}
				return filled(ctx)
			}
			s.mustPass(step)
		})
	}
}

// What is asked for goes away while the search pauses.
func TestPageGone_LastPollLooks(t *testing.T) {
	for _, gone := range []bool{true, false} {
		sel := flow.Selector{ID: "x"}
		for _, step := range []flow.Step{
			&flow.AssertNotVisibleStep{Selector: sel, BaseStep: within(1000)},
			&flow.WaitUntilStep{NotVisible: &sel, BaseStep: within(1000)},
		} {
			s := newWebScreen(t, withID("x", textAt("X", 0, 0, 100, 40)))
			s.set(func() { s.sourceIn = 800 * time.Millisecond })
			if gone {
				time.AfterFunc(950*time.Millisecond, func() { s.set(func() { s.elements = nil }) })
				s.mustPass(step)
				continue
			}
			res := s.run(step)
			if res.Success || strings.Contains(res.Message, "again yet") {
				t.Errorf("%T: %+v", step, res)
			}
		}
	}
}

// A call that ends over a page keeps the native tree it has.
func TestHierarchy_Cancelled(t *testing.T) {
	s := newWebScreen(t)
	s.socket.update(func() { s.socket.pages[0].answer = nil })
	ctx, cancel := context.WithCancel(context.Background())
	s.d.SetContext(ctx)
	time.AfterFunc(200*time.Millisecond, cancel)
	if out, err := s.d.Hierarchy(); err != nil || string(out) != s.source() {
		t.Errorf("%v: %q", err, out)
	}
}
