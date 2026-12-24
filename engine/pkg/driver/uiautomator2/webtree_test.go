package uiautomator2

// A web page in the page source (U6): which views are a page's, where the page
// is on the screen, and what the source has once the page is added to it.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func box(x1, y1, x2, y2 int) core.Bounds {
	return core.Bounds{X: x1, Y: y1, Width: x2 - x1, Height: y2 - y1}
}

func captured(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile("fixtures/" + name + "-source.xml")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// answered is a DevTools answer with a value of the page.
func answered(value any) string {
	data, _ := json.Marshal(value)
	return `{"id":$ID,"result":{"result":{"type":"object","value":` + string(data) + `}}}`
}

// reads has a fake page answer webpage.js with what read gives.
func reads(read func() pageRead) func(string) string {
	return func(expression string) string {
		if !strings.Contains(expression, webPageScript) {
			return `{"id":$ID,"result":{"result":{"type":"undefined"}}}`
		}
		return answered(read())
	}
}

// pageOf is a page as wide as w and as high as h, at no zoom.
func pageOf(w, h float64, elements ...pageElement) pageRead {
	return pageRead{InnerWidth: w, InnerHeight: h, Width: w, Height: h, Elements: elements}
}

func textAt(text string, box ...float64) pageElement {
	return pageElement{Class: "android.view.View", Text: text, Box: [4]float64(box)}
}

func TestEmptyPageViews(t *testing.T) {
	const attrs = `package="com.example.shop" displayed="true" bounds=`
	webView := func(bounds, inside string) string {
		return `<android.webkit.WebView ` + attrs + `"` + bounds + `">` + inside + `</android.webkit.WebView>`
	}
	holder := func(inside string) string {
		return `<hierarchy><a class="android.widget.FrameLayout" package="b" resource-id="b:id/compositor_view_holder" bounds="[0,0][100,200]">` + inside + `</a></hierarchy>`
	}
	for _, c := range []struct {
		name, source string
		want         []core.Bounds
	}{
		{"none", `<hierarchy><android.widget.TextView ` + attrs + `"[0,0][9,9]"/></hierarchy>`, nil},
		{"self-closed and open", `<hierarchy><android.webkit.WebView ` + attrs + `"[0,0][10,10]"/>` + webView("[0,20][10,40]", "") + `</hierarchy>`,
			[]core.Bounds{box(0, 20, 10, 40), box(0, 0, 10, 10)}},
		{"filled", `<hierarchy>` + webView("[0,0][10,10]", `<android.view.View/>`) + `</hierarchy>`, nil},
		{"the page's own element is filled, or not", `<hierarchy>` + webView("[0,0][10,10]", webView("[0,0][10,10]", "")) + `</hierarchy>`, []core.Bounds{box(0, 0, 10, 10)}},
		{"no size", `<hierarchy>` + webView("[0,0][0,10]", "") + `</hierarchy>`, nil},
		{"broken", `<hierarchy>` + webView("[0,0][5,10]", "") + `</b>`, []core.Bounds{box(0, 0, 5, 10)}},
		{"a class that is no tag", `<hierarchy><node class="android.webkit.WebView" bounds="[0,0][7,7]"/></hierarchy>`, []core.Bounds{box(0, 0, 7, 7)}},
		{"a browser's surface", holder(`<b class="android.view.SurfaceView" package="b" bounds="[0,0][100,200]"/><c class="android.widget.FrameLayout" package="b" bounds="[0,0][100,190]"/>`),
			[]core.Bounds{box(0, 0, 100, 190)}},
		{"a texture and nothing else", holder(`<b class="android.view.TextureView" package="b" bounds="[0,0][100,200]"/>`), nil},
		{"a small view in the holder", holder(`<c class="android.widget.FrameLayout" package="b" bounds="[0,0][100,90]"/>`), nil},
		{"two levels down", holder(`<b package="b" bounds="[0,0][100,200]"><c class="x.FrameLayout" package="b" bounds="[0,0][100,200]"/></b>`), []core.Bounds{box(0, 0, 100, 200)}},
		{"three levels down", holder(`<b package="b"><b package="b"><c class="x.FrameLayout" package="b" bounds="[0,0][100,200]"/></b></b>`), nil},
		{"a page an accessibility service filled", holder(`<b class="android.view.SurfaceView" package="b" bounds="[0,0][100,200]"/><c class="android.webkit.WebView" package="b" bounds="[0,0][100,200]"><d/></c>`), nil},
	} {
		var got []core.Bounds
		for _, v := range emptyPageViews(c.source) {
			got = append(got, v.box)
		}
		if fmt.Sprint(got) != fmt.Sprint(c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// The sources and the visual viewports Chrome 159 gave, and where its page
// was in the screenshots of them.
func TestPagePlace_Captured(t *testing.T) {
	const wide = 411.4285583496094
	for _, c := range []struct {
		name string
		page pageRead
		view core.Bounds
		top  int
		// A button's box in CSS pixels and on the screen.
		css  [4]float64
		want core.Bounds
	}{
		{"pixel6Pro-toolbarShown", pageRead{InnerWidth: 411, InnerHeight: 770, Width: wide, Height: 770},
			box(0, 145, 1440, 3120), 341, [4]float64{24, 272.116, 152.817, 327.116}, box(84, 1293, 535, 1486)},
		{"pixel6Pro-toolbarHidden", pageRead{InnerWidth: 411, InnerHeight: 850, Width: wide, Height: 850},
			box(0, 145, 1440, 3120), 145, [4]float64{24, 699.6876, 124.201, 754.6876}, box(84, 2594, 435, 2786)},
		// The page keeps its height under the keyboard and is scrolled in it.
		{"pixel6Pro-keyboard", pageRead{InnerWidth: 411, InnerHeight: 770, Top: 248.857, Width: wide, Height: 438},
			box(0, 145, 1440, 2098), 341, [4]float64{24, 272.116, 152.817, 327.116}, box(84, 422, 535, 615)},
		{"pixel6Pro-landscape", pageRead{InnerWidth: 850, InnerHeight: 303, Width: 850, Height: 303.4285},
			box(145, 98, 3120, 1440), 294, [4]float64{24, 218.116, 152.817, 273.116}, box(229, 1057, 680, 1250)},
		// Its bottom bar takes the page's end; the geometry is worked out.
		{"galaxyS23", pageRead{InnerWidth: 360, InnerHeight: 587, Width: 360, Height: 587.33},
			box(0, 98, 1080, 2196), 266, [4]float64{10, 10, 20, 20}, box(30, 296, 60, 326)},
	} {
		views := emptyPageViews(captured(t, "chrome159-"+c.name))
		if len(views) != 1 || views[0].box != c.view || !views[0].browser {
			t.Errorf("%s: views %+v", c.name, views)
			continue
		}
		if top := views[0].pageTop(&c.page); top != c.top {
			t.Errorf("%s: the page starts at %d, want %d", c.name, top, c.top)
		}
		if got := views[0].place(&c.page).onScreen(c.css, views[0].box); got != c.want {
			t.Errorf("%s: the button is at %v, want %v", c.name, got, c.want)
		}
	}
}

func TestPagePlace(t *testing.T) {
	// A view from 100 to 3100, 1500 wide, with a toolbar of 200; the page is
	// 500 CSS pixels wide.
	shown := pageView{box: box(0, 100, 1500, 3100), browser: true, toolbar: 300, end: 3100}
	bottomBar := shown
	bottomBar.end = 2900
	noToolbar := shown
	noToolbar.toolbar = 0
	keyboard := shown
	keyboard.box, keyboard.end = box(0, 100, 1500, 2000), 2000
	app := pageView{box: box(100, 500, 1100, 1500)}
	for _, c := range []struct {
		name string
		view pageView
		page pageRead
		top  int
		at   [2]float64 // a CSS point
		want [2]int     // and where it is on the screen
	}{
		{"toolbar shown", shown, pageRead{InnerWidth: 500, InnerHeight: 933, Width: 500, Height: 933.3}, 300, [2]float64{10, 10}, [2]int{30, 330}},
		{"toolbar hidden", shown, pageRead{InnerWidth: 500, InnerHeight: 1000, Width: 500, Height: 1000}, 100, [2]float64{10, 10}, [2]int{30, 130}},
		{"toolbar at the bottom, or full screen", noToolbar, pageRead{InnerWidth: 500, InnerHeight: 933, Width: 500, Height: 933}, 100, [2]float64{10, 10}, [2]int{30, 130}},
		{"bottom bar and toolbar", bottomBar, pageRead{InnerWidth: 500, InnerHeight: 866, Width: 500, Height: 866.6}, 300, [2]float64{10, 10}, [2]int{30, 330}},
		{"bottom bar, toolbar hidden", bottomBar, pageRead{InnerWidth: 500, InnerHeight: 933, Width: 500, Height: 933.3}, 100, [2]float64{10, 10}, [2]int{30, 130}},
		{"keyboard up", keyboard, pageRead{InnerWidth: 500, InnerHeight: 933, Top: 100, Width: 500, Height: 566}, 300, [2]float64{10, 110}, [2]int{30, 330}},
		{"zoomed twice", shown, pageRead{InnerWidth: 500, InnerHeight: 933, Width: 250, Height: 466.7}, 300, [2]float64{10, 10}, [2]int{60, 360}},
		{"zoomed, toolbar hidden", shown, pageRead{InnerWidth: 500, InnerHeight: 1000, Width: 250, Height: 500}, 100, [2]float64{10, 10}, [2]int{60, 160}},
		{"scrolled in the zoom", shown, pageRead{InnerWidth: 500, InnerHeight: 933, Left: 200, Top: 300, Width: 250, Height: 466.7}, 300, [2]float64{210, 310}, [2]int{60, 360}},
		{"zoomed with the keyboard up", keyboard, pageRead{InnerWidth: 500, InnerHeight: 933, Left: 200, Top: 300, Width: 250, Height: 283}, 300, [2]float64{210, 310}, [2]int{60, 360}},
		{"laid out wider than the screen", shown, pageRead{InnerWidth: 1000, InnerHeight: 1866, Width: 1000, Height: 1866.6}, 300, [2]float64{100, 100}, [2]int{150, 450}},
		{"wider and zoomed", shown, pageRead{InnerWidth: 1000, InnerHeight: 2000, Width: 500, Height: 1000}, 100, [2]float64{100, 100}, [2]int{300, 400}},
		{"an app's view", app, pageRead{InnerWidth: 400, InnerHeight: 300, Width: 400, Height: 300}, 500, [2]float64{10, 10}, [2]int{125, 525}},
	} {
		if top := c.view.pageTop(&c.page); top != c.top {
			t.Errorf("%s: the page starts at %d, want %d", c.name, top, c.top)
		}
		at := c.view.place(&c.page)
		got := at.onScreen([4]float64{c.at[0], c.at[1], c.at[0] + 20, c.at[1] + 20}, c.view.box)
		if got.X != c.want[0] || got.Y != c.want[1] {
			t.Errorf("%s: %v is at %d,%d, want %v", c.name, c.at, got.X, got.Y, c.want)
		}
		if x, y := at.inPage(got.X, got.Y); math.Abs(x-c.at[0]) > 1 || math.Abs(y-c.at[1]) > 1 {
			t.Errorf("%s: back in the page it is at %g,%g", c.name, x, y)
		}
	}
	// What is outside the view is cut.
	if got := app.place(&pageRead{InnerWidth: 400, InnerHeight: 400, Width: 400, Height: 400}).onScreen([4]float64{-5, -5, 500, 10}, app.box); got != box(100, 500, 1100, 525) {
		t.Errorf("cut to %v", got)
	}
}

// An app's WebView of which its parents or the screen leave only a part: the
// page starts where DevTools says, and is as wide as it says.
func TestPagePlace_ClippedWebView(t *testing.T) {
	for _, c := range []struct {
		name         string
		whole, shown core.Bounds
		want         core.Bounds // of the element at 100,400 to 200,440, or none
	}{
		{"whole", box(0, 200, 1000, 2000), box(0, 200, 1000, 2000), box(200, 1000, 400, 1080)},
		{"scrolled off the top", box(0, -300, 1000, 4700), box(0, 200, 1000, 2000), box(200, 500, 400, 580)},
		{"it is above the screen", box(0, -1000, 1000, 4000), box(0, 0, 1000, 2000), core.Bounds{}},
		{"cut by the top", box(0, -700, 1000, 4300), box(0, 120, 1000, 2000), box(200, 120, 400, 180)},
		{"scrolled off the left", box(-300, 200, 700, 2000), box(0, 200, 700, 2000), box(0, 1000, 100, 1080)},
		{"cut at the right", box(500, 200, 1500, 2000), box(500, 200, 1000, 2000), box(700, 1000, 900, 1080)},
		// What DevTools says of another place is not of this view.
		{"it has moved", box(0, 900, 1000, 2700), box(0, 200, 1000, 2000), box(200, 1000, 400, 1080)},
	} {
		page := viewAt("1", c.whole)
		page.answer = reads(func() pageRead { return pageOf(500, 2500, textAt("Pay", 100, 400, 200, 440)) })
		p, _ := shopPhone(t, page)
		d := p.driver(t)
		client := d.client.(*MockUIA2Client)
		client.sourceData = `<hierarchy>` + emptyWebView(c.shown) + `</hierarchy>`
		info, err := d.searchScreen(flow.Selector{Text: "Pay"}, false)
		if c.want == (core.Bounds{}) {
			if err == nil {
				t.Errorf("%s: found at %v", c.name, info.Bounds)
			}
			continue
		}
		if err != nil || info.Bounds != c.want {
			t.Errorf("%s: %+v, %v, want %v", c.name, info, err, c.want)
		}
	}
}

func TestSplice_ChromePage(t *testing.T) {
	const wide = 411.4285583496094
	page := pageRead{InnerWidth: 411, InnerHeight: 770, Width: wide, Height: 770, Scrollable: true, Elements: []pageElement{
		{Class: "android.widget.Button", Text: `Press <me> & "you"` + "\n😀", Name: "Tap 'it'", ID: "a&b", Hint: "<h>", Box: [4]float64{24, 272.116, 152.817, 327.116},
			Clickable: true, Focused: true, Selected: true, Checked: true, Scrollable: true},
		{Class: "android.widget.EditText", Disabled: true, Box: [4]float64{0, 400, 100, 440}},
		textAt("out", 0, 5000, 100, 5040),
	}}
	p, socket := chromePhone(t, &fakePage{id: "1", state: "visible", answer: reads(func() pageRead { return page })})
	d := p.driver(t)
	source := captured(t, "chrome159-pixel6Pro-toolbarShown")
	d.client.(*MockUIA2Client).sourceData = source
	out, err := d.Hierarchy()
	if err != nil {
		t.Fatal(err)
	}
	// Every byte of the server's stays, but the end of the view's tag.
	view := strings.Index(source, `content-desc="Web View"`)
	end := view + strings.Index(source[view:], "/>")
	if got := string(out); !strings.HasPrefix(got, source[:end]+"><android.webkit.WebView ") ||
		!strings.HasSuffix(got, "</android.webkit.WebView></android.widget.FrameLayout>"+source[end+2:]) {
		t.Errorf("the source around the page has changed:\n%s", got)
	}
	elements, err := ParsePageSource(string(out))
	if err != nil {
		t.Fatal(err)
	}
	var inPage []*ParsedElement
	for _, e := range elements {
		if e.WebPage {
			inPage = append(inPage, e)
		}
	}
	if len(inPage) != 3 {
		t.Fatalf("%d elements of the page", len(inPage))
	}
	root, button, field := inPage[0], inPage[1], inPage[2]
	if root.ClassName != webViewClass || root.Text != "" || !root.Displayed || !root.Scrollable || root.Bounds != box(0, 341, 1440, 3036) {
		t.Errorf("the page: %+v", root)
	}
	if button.Text != page.Elements[0].Text || button.ContentDesc != "Tap 'it'" || button.ResourceID != "a&b" || button.HintText != "<h>" ||
		!button.Displayed || !button.Enabled || !button.Clickable || !button.Focused || !button.Selected || !button.Checked || !button.Scrollable ||
		button.Parent != root || button.Bounds != box(84, 1293, 535, 1486) {
		t.Errorf("the button: %+v", button)
	}
	if field.Enabled || field.Clickable || field.Focused || !field.Displayed {
		t.Errorf("the field: %+v", field)
	}
	for _, script := range socket.seen(&socket.scripts) {
		if !strings.HasSuffix(script, `({"ms":1000,"elements":5000,"text":20000,"total":1000000})`) {
			t.Errorf("limits: %s", script[max(len(script)-100, 0):])
		}
	}
}

// A view with children, or none at all, is no reason to ask for a page.
func TestSplice_NothingToRead(t *testing.T) {
	p, socket := chromePhone(t, tab("1", "visible"))
	d := p.driver(t)
	client := d.client.(*MockUIA2Client)
	for _, source := range []string{
		`<hierarchy><android.widget.TextView text="a" bounds="[0,0][9,9]"/></hierarchy>`,
		`<hierarchy><android.webkit.WebView package="com.android.chrome" bounds="[0,0][9,9]"><android.view.View text="a" bounds="[0,0][9,9]"/></android.webkit.WebView></hierarchy>`,
	} {
		client.sourceData = source
		out, err := d.Hierarchy()
		if err != nil || string(out) != source {
			t.Errorf("%v: %s", err, out)
		}
	}
	if len(p.opened) > 0 || len(socket.seen(&socket.paths)) > 0 {
		t.Errorf("DevTools was asked: %v", p.opened)
	}
	// With no way to a page, and with none that answers, the hierarchy is
	// the native one.
	client.sourceData = captured(t, "chrome159-pixel6Pro-toolbarShown")
	socket.update(func() { socket.silent = true })
	if out, err := d.Hierarchy(); err != nil || string(out) != client.sourceData {
		t.Errorf("with a silent socket: %v", err)
	}
	bare := New(client, nil, p)
	if out, err := bare.Hierarchy(); err != nil || string(out) != client.sourceData {
		t.Errorf("without an opener: %v", err)
	}
	client.sourceErr = fmt.Errorf("no session")
	if _, err := d.Hierarchy(); err == nil {
		t.Error("a source that cannot be read passes")
	}
}

// viewAt is an app's WebView at a place on the screen.
func viewAt(id string, at core.Bounds, texts ...string) *fakePage {
	description, _ := json.Marshal(webViewBox{Visible: true, Width: at.Width, Height: at.Height, ScreenX: at.X, ScreenY: at.Y})
	return &fakePage{id: id, box: string(description), state: "visible", answer: reads(func() pageRead {
		page := pageOf(float64(at.Width)/2, float64(at.Height)/2)
		for i, text := range texts {
			top := float64(i * 50)
			page.Elements = append(page.Elements, textAt(text, 0, top, 100, top+40))
		}
		return page
	})}
}

// The hierarchy of uiautomator dump, read when UiAutomator2 gives up on its
// own, gets the page too.
func TestSplice_IntoADump(t *testing.T) {
	p, _ := shopPhone(t, viewAt("1", webScreenView, "Welcome"))
	shell := &countingShell{phone: p, answer: func(cmd string) string {
		if strings.HasPrefix(cmd, "cat ") {
			return `<hierarchy><node class="android.webkit.WebView" package="com.example.shop" bounds="[0,200][1000,2000]"/></hierarchy>`
		}
		return "UI hierchary dumped to: /sdcard/window_dump.xml"
	}}
	d := New(&MockUIA2Client{sourceErr: sealedErr()}, nil, shell)
	d.SetWebPages(p.openForward)
	defer d.CloseWebPages()
	out, err := d.Hierarchy()
	if err != nil || !strings.Contains(string(out), `text="Welcome"`) {
		t.Errorf("%v: %s", err, out)
	}
}

func emptyWebView(at core.Bounds) string {
	return fmt.Sprintf(`<android.webkit.WebView package=%q bounds="[%d,%d][%d,%d]" displayed="true"/>`,
		shopPkg, at.X, at.Y, at.X+at.Width, at.Y+at.Height)
}

// shopPhone has an app in front with the given WebViews.
func shopPhone(t *testing.T, views ...*fakePage) (*fakePhone, *fakeSocket) {
	s := newFakeSocket(t, shopPkg, views...)
	p := &fakePhone{front: shopPkg, ps: " 41 " + shopPkg + "\n"}
	p.add("webview_devtools_remote_41", s)
	return p, s
}

func TestSplice_TwoWebViews(t *testing.T) {
	banner, content := box(0, 0, 1000, 200), box(0, 200, 1000, 2000)
	p, socket := shopPhone(t, viewAt("banner", banner, "Buy now"), viewAt("content", content, "Welcome"))
	d := p.driver(t)
	d.client.(*MockUIA2Client).sourceData = `<hierarchy>` + emptyWebView(banner) + emptyWebView(content) + `</hierarchy>`
	screen, err := d.screenSource()
	if err != nil || screen.unread != nil {
		t.Fatal(err, screen.unread)
	}
	for text, want := range map[string]core.Bounds{"Buy now": box(0, 0, 200, 80), "Welcome": box(0, 200, 200, 280)} {
		if info, err := d.matchSource(screen.source, flow.Selector{Text: text}); err != nil || info.Bounds != want {
			t.Errorf("%s: %v %+v", text, err, info)
		}
	}
	// The sessions are kept, and one that is no longer needed is closed.
	socket.takeAsked()
	if _, err := d.screenSource(); err != nil || len(socket.takeAsked()) > 0 {
		t.Error("the sessions were opened again")
	}

	// With a page for only one, the other view stays empty and says so.
	socket.update(func() { socket.pages = socket.pages[1:] })
	screen, _ = d.screenSource()
	if len(screen.pages) != 1 || screen.unread == nil || !strings.Contains(screen.unread.Error(), "no page belongs to the view at [0,0][1000,200]") {
		t.Errorf("%d pages, unread: %v", len(screen.pages), screen.unread)
	}
	if len(d.webPages.sessions) != 1 {
		t.Errorf("%d sessions are kept", len(d.webPages.sessions))
	}

	// Of more views than are read, the smallest are left out.
	source := `<hierarchy>`
	var pages []*fakePage
	for i := range 4 {
		at := box(0, i*500, 1000-i*100, i*500+400)
		source += emptyWebView(at)
		pages = append(pages, viewAt(fmt.Sprint("v", i), at, fmt.Sprint("Text ", i)))
	}
	socket.update(func() { socket.pages = pages })
	d.client.(*MockUIA2Client).sourceData = source + `</hierarchy>`
	screen, _ = d.screenSource()
	if len(screen.pages) != 3 || screen.unread == nil || !strings.Contains(screen.unread.Error(), "[0,1500][700,1900]") {
		t.Errorf("%d pages, unread: %v", len(screen.pages), screen.unread)
	}
}

// Each row of the plan's table of outcomes: what the source has then, and
// whether something that is not found may still be there.
func TestReadPages_Outcomes(t *testing.T) {
	at := box(0, 200, 1000, 2000)
	source := `<hierarchy>` + emptyWebView(at) + `</hierarchy>`
	for _, c := range []struct {
		name   string
		change func(*fakePhone, *fakeSocket)
		pages  int
		unread string // "" when what is not found is not there
	}{
		{"read", func(*fakePhone, *fakeSocket) {}, 1, ""},
		{"another app in front", func(p *fakePhone, _ *fakeSocket) { p.front = chromePkg }, 0, ""},
		{"app in front unread", func(p *fakePhone, _ *fakeSocket) { p.front = "" }, 0, "app in front could not be read"},
		{"no socket", func(p *fakePhone, _ *fakeSocket) { p.names = nil }, 0, ""},
		{"a browser's socket is not the app's", func(p *fakePhone, s *fakeSocket) {
			p.names, p.sockets = []string{"chrome_devtools_remote"}, map[string]*fakeSocket{"chrome_devtools_remote": s}
			s.silent = true
		}, 0, ""},
		{"silent socket", func(_ *fakePhone, s *fakeSocket) { s.silent = true }, 0, "did not answer"},
		{"no page visible", func(_ *fakePhone, s *fakeSocket) { s.pages = []*fakePage{webView("1", false, 9, 9)} }, 0, ""},
		{"a page that does not answer", func(_ *fakePhone, s *fakeSocket) { s.pages[0].state = "" }, 0, "did not answer"},
		{"a page that breaks off", func(_ *fakePhone, s *fakeSocket) { s.pages[0].answer = func(string) string { return "" } }, 0, "did not answer"},
		{"a page that throws", func(_ *fakePhone, s *fakeSocket) {
			s.pages[0].answer = func(string) string {
				return `{"id":$ID,"result":{"result":{"type":"object"},"exceptionDetails":{"text":"Uncaught","exception":{"type":"object","description":"TypeError: odd"}}}}`
			}
		}, 0, "TypeError: odd"},
		{"a page that answers something else", func(_ *fakePhone, s *fakeSocket) {
			s.pages[0].answer = func(string) string { return answered("text") }
		}, 0, "the page's answer"},
		{"a page with no size", func(_ *fakePhone, s *fakeSocket) { s.pages[0].answer = reads(func() pageRead { return pageRead{} }) }, 0, "no size"},
		{"a partial page", func(_ *fakePhone, s *fakeSocket) {
			s.pages[0].answer = reads(func() pageRead { p := pageOf(500, 900, textAt("Welcome", 0, 0, 9, 9)); p.Partial = true; return p })
		}, 1, "too large"},
		{"an element that throws", func(_ *fakePhone, s *fakeSocket) {
			s.pages[0].answer = reads(func() pageRead {
				p := pageOf(500, 900, textAt("Welcome", 0, 0, 9, 9))
				p.Partial, p.Failure = true, "Error: mine"
				return p
			})
		}, 1, "an element of the page could not be read: Error: mine"},
	} {
		p, socket := shopPhone(t, viewAt("1", at, "Welcome"))
		c.change(p, socket)
		d := p.driver(t)
		screen := d.withPages(source, false)
		switch {
		case len(screen.pages) != c.pages || strings.Contains(screen.source, "Welcome") != (c.pages > 0):
			t.Errorf("%s: %d pages in %s", c.name, len(screen.pages), screen.source)
		case (screen.unread != nil) != (c.unread != ""):
			t.Errorf("%s: unread is %v", c.name, screen.unread)
		case screen.unread != nil && !strings.Contains(screen.unread.Error(), c.unread):
			t.Errorf("%s: %q does not say %q", c.name, screen.unread, c.unread)
		}
	}
}

// slowShell takes its time over every command.
type slowShell struct {
	phone core.Shell
	takes time.Duration
}

func (s slowShell) Shell(cmd string) (string, error) {
	time.Sleep(s.takes)
	return s.phone.Shell(cmd)
}

// A slow look-up leaves the walk less time, so that it ends itself and can
// still answer. A page that ends it with an error has a connection that works.
func TestReadPages_LateWalk(t *testing.T) {
	at := box(0, 200, 1000, 2000)
	page := viewAt("1", at, "Welcome")
	read, walkMs, fails := page.answer, 0, false
	page.answer = func(expression string) string {
		if _, options, ok := strings.Cut(expression, webPageScript+")("); ok {
			var limits readLimits
			if err := json.Unmarshal([]byte(strings.TrimSuffix(options, ")")), &limits); err != nil {
				t.Errorf("%v: %s", err, options)
			}
			walkMs = limits.Ms
			if fails {
				return `{"id":$ID,"error":{"code":-32000,"message":"Execution was terminated"}}`
			}
		}
		return read(expression)
	}
	p, socket := shopPhone(t, page)
	const lookUp = 550 * time.Millisecond // of two commands
	d := New(&MockUIA2Client{}, nil, slowShell{p, lookUp})
	d.SetWebPages(p.openForward)
	defer d.CloseWebPages()
	views := []pageView{{box: at, pkg: shopPkg}}
	late := d.webPages.readPages(context.Background(), views, true)
	most := int((pagesReadLimit - 2*lookUp - readEndMargin - walkEndMargin).Milliseconds())
	if len(late.pages) != 1 || walkMs < minWalkMs || walkMs > most {
		t.Errorf("%d pages, unread: %v, a walk of %d ms, want at most %d", len(late.pages), late.unread, walkMs, most)
	}
	socket.update(func() { fails = true })
	if ended := d.webPages.readPages(context.Background(), views, true); len(ended.pages) != 0 || ended.unread == nil || len(d.webPages.sessions) != 1 {
		t.Errorf("a walk the page ended: %d pages, unread: %v, %d sessions", len(ended.pages), ended.unread, len(d.webPages.sessions))
	}
}

func TestReadPages_KeptMiss(t *testing.T) {
	at := box(0, 200, 1000, 2000)
	source := `<hierarchy>` + emptyWebView(at) + `</hierarchy>`
	p, socket := shopPhone(t, webView("1", false, 1000, 1800))
	counter := &countingShell{phone: p}
	d := New(&MockUIA2Client{}, nil, counter)
	d.SetWebPages(p.openForward)
	defer d.CloseWebPages()
	for range 5 {
		if screen := d.withPages(source, false); len(screen.pages) > 0 || screen.unread != nil {
			t.Fatalf("%+v", screen)
		}
	}
	if counter.calls != 2 || len(p.opened) != 1 {
		t.Errorf("%d shell calls and %d forwards in five polls", counter.calls, len(p.opened))
	}
	// Another package is looked up at once, and so is a caller that asks for
	// a fresh answer.
	p.update(func() { p.front = chromePkg })
	d.withPages(strings.ReplaceAll(source, shopPkg, chromePkg), false)
	if counter.calls != 4 {
		t.Errorf("%d shell calls after another package", counter.calls)
	}
	p.update(func() { p.front = shopPkg })
	d.withPages(source, false)
	socket.update(func() { socket.pages = []*fakePage{viewAt("1", at, "Welcome")} })
	if screen := d.withPages(source, false); !screen.kept || len(screen.pages) > 0 {
		t.Error("the outcome was not kept")
	}
	if screen := d.withPages(source, true); len(screen.pages) != 1 {
		t.Error("a fresh look-up did not read the page")
	}

	// A cancelled call keeps nothing.
	socket.update(func() { socket.pages[0].answer = nil })
	ctx, cancel := context.WithCancel(context.Background())
	d.SetContext(ctx)
	time.AfterFunc(100*time.Millisecond, cancel)
	started := time.Now()
	d.client.(*MockUIA2Client).sourceData = source
	if _, err := d.screenSource(); !errors.Is(err, context.Canceled) {
		t.Errorf("a cancelled read: %v", err)
	}
	if took := time.Since(started); took > time.Second {
		t.Errorf("the cancelled read took %v", took)
	}
	d.SetContext(context.Background())
	socket.update(func() { socket.pages = []*fakePage{viewAt("1", at, "Welcome")} })
	if screen := d.withPages(source, false); len(screen.pages) != 1 {
		t.Errorf("the next read: %+v", screen.unread)
	}
}

// countingShell counts a phone's shell calls that look for a page, and takes
// its swipes.
type countingShell struct {
	phone  *fakePhone
	calls  int
	swipes int
	others []string
	answer func(cmd string) string // to the other commands
}

func (c *countingShell) Shell(cmd string) (string, error) {
	return c.ShellContext(context.Background(), cmd)
}

func (c *countingShell) ShellContext(ctx context.Context, cmd string) (string, error) {
	switch {
	case strings.HasPrefix(cmd, "input swipe"):
		c.swipes++
		return "", nil
	case cmd == core.ForegroundDumpsysCommand || cmd == devToolsSocketsCommand:
		c.calls++
		return c.phone.ShellContext(ctx, cmd)
	}
	c.others = append(c.others, cmd)
	if c.answer != nil {
		return c.answer(cmd), nil
	}
	return "", nil
}

func TestRestAfterPageRead(t *testing.T) {
	d := New(&MockUIA2Client{}, nil, nil)
	rest := func(ctx context.Context, took time.Duration) time.Duration {
		d.pageReadTook = took
		started := time.Now()
		d.restAfterPageRead(ctx)
		return time.Since(started)
	}
	if got := rest(context.Background(), 60*time.Millisecond); got < 60*time.Millisecond || d.pageReadTook != 0 {
		t.Errorf("rested %v", got)
	}
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	if got := rest(ended, time.Hour); got > 500*time.Millisecond {
		t.Errorf("rested %v after the end", got)
	}
}
