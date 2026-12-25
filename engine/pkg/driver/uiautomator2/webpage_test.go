package uiautomator2

// What webpage.js reads from a page (U5), in Chromium, and its answers
// searched as the driver searches them.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

// pageBench is a driver on an app whose WebView is a Chromium page. The view
// is twice as wide as the page and starts at 100 on the screen.
type pageBench struct {
	*testing.T
	d      *Driver
	client *MockUIA2Client
	view   pageView
}

const pageTop = 100

func newPageBench(t *testing.T) *pageBench {
	t.Helper()
	d := chromiumDriver(t, `<!doctype html><title>Fixture</title><body>`)
	b := &pageBench{T: t, d: d, client: d.client.(*MockUIA2Client)}
	b.evaluate(`document.body.style.margin = 0`)
	var size [2]int
	b.answer(`return [innerWidth, innerHeight]`, &size)
	b.view = pageView{pkg: shopPkg, box: core.Bounds{Y: pageTop, Width: 2 * size[0], Height: 2 * size[1]}}
	b.client.sourceData = fmt.Sprintf(`<hierarchy><android.webkit.WebView package=%q bounds="[0,%d][%d,%d]" displayed="true"/></hierarchy>`,
		shopPkg, pageTop, 2*size[0], pageTop+2*size[1])
	b.client.findElementFunc = nil
	return b
}

func (b *pageBench) evaluate(script string) string {
	b.Helper()
	res := eval(b.d, script)
	if !res.Success {
		b.Fatalf("%s: %v", script, res.Error)
	}
	return res.Data.(string)
}

func (b *pageBench) answer(script string, into any) {
	b.Helper()
	if err := json.Unmarshal([]byte(b.evaluate(script)), into); err != nil {
		b.Fatal(err)
	}
}

// show makes html the page's body.
func (b *pageBench) show(html string) {
	b.Helper()
	quoted, _ := json.Marshal(html)
	b.evaluate(`document.documentElement.scrollTop = 0; document.body.innerHTML = ` + string(quoted) + `; await new Promise(r => requestAnimationFrame(r))`)
}

func (b *pageBench) read() *pageRead {
	b.Helper()
	read := b.d.webPages.readPages(context.Background(), []pageView{b.view}, true)
	for tries := 0; len(read.pages) == 0 && tries < 5; tries++ { // a busy machine
		read = b.d.webPages.readPages(context.Background(), []pageView{b.view}, true)
	}
	if len(read.pages) != 1 {
		b.Fatalf("no page was read: %v", read.unread)
	}
	return read.pages[0].page
}

// line is an element as the tables below write it: its class, text, name,
// placeholder and id, and a letter for each of its states.
func (e pageElement) line() string {
	states := ""
	for _, s := range []struct {
		on   bool
		name string
	}{{e.Clickable, "c"}, {e.Disabled, "d"}, {e.Checked, "k"}, {e.Selected, "s"}, {e.Focused, "f"}, {e.Scrollable, "r"}} {
		if s.on {
			states += s.name
		}
	}
	class := e.Class[strings.LastIndex(e.Class, ".")+1:]
	return strings.TrimRight(strings.Join([]string{class, e.Text, e.Name, e.Hint, e.ID, states}, "|"), "|")
}

func lines(page *pageRead) []string {
	out := []string{}
	for _, e := range page.Elements {
		out = append(out, e.line())
	}
	return out
}

func TestWebPage(t *testing.T) {
	b := newPageBench(t)
	for _, part := range []struct {
		name string
		run  func(*testing.T, *pageBench)
	}{
		{"elements", testPageElements},
		{"boxes", testPageBoxes},
		{"cuts", testPageCuts},
		{"frames", testPageFrames},
		{"secrets", testPageSecrets},
		{"search", testPageSearched},
		{"ids", testPageIDs},
		{"focus", testPageFocus},
		{"caret", testPageCaret},
		{"late focus", testPageLateFocus},
		{"where the focus is", testPageWhereFocus},
		{"no field to type into", testPageNoField},
		{"modal", testPageModal},
		{"throws", testPageThrows},
		{"cost", testPageCost},
		{"cost of runs", testPageCostOfRuns},
		{"cost of skipped sections", testPageCostOfSkipped},
		{"limits", testPageLimits},
	} {
		t.Run(part.name, func(t *testing.T) {
			b.T = t
			part.run(t, b)
		})
	}
}

func testPageElements(t *testing.T, b *pageBench) {
	const img = `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width=40 height=40 `
	for _, c := range []struct {
		name, html string
		want       []string
	}{
		{"inline text is one element", `<div>Hello <b>big</b> <i>world</i></div>`, []string{"View|Hello big world"}},
		{"blocks are one each", `<div><p>One</p><p>Two<br>lines</p></div>`, []string{"View|One", "View|Two lines"}},
		{"text beside a block", `<div>Loose <b>text</b><p>Block</p>more</div>`,
			[]string{"TextView|Loose text", "View|Block", "TextView|more"}},
		{"a span beside a block", `<div><span id=a>A</span> <p>B</p></div>`, []string{"View|A|||a", "View|B"}},
		{"flex items", `<div style="display:flex"><span>One</span><span>Two</span></div>`, []string{"View|One", "View|Two"}},
		{"drawn case", `<p style="text-transform:uppercase">sign in</p><p style="text-transform:capitalize">two words</p><p style="text-transform:lowercase">LOW</p>`,
			[]string{"View|SIGN IN", "View|Two Words", "View|low"}},
		{"kept lines", "<pre>a\n  b</pre>", []string{"View|a\nb"}},
		{"masked text", `<p style="-webkit-text-security:disc">secret</p>`, []string{"View|••••••"}},

		{"controls", `<a href="#">Link</a> <a>No link</a> <button disabled>Off</button> <div role=button aria-disabled=true>Role</div>`,
			[]string{"View|Link||||c", "Button|Off||||cd", "TextView|Link No link Off", "Button|Role||||cd"}},
		{"fields", `<input id=n value="Ann" placeholder="Name"><textarea>Two
lines</textarea><input type=submit><input type=reset value=Clear><input type=button value=Go><input type=hidden value=x>`,
			[]string{"EditText|Ann||Name|n|c", "EditText|Two\nlines||||c", "Button|Submit||||c", "Button|Clear||||c", "Button|Go||||c"}},
		{"more fields", `<input type=image alt=Search width=30 height=30><input type=file><input type=range value=3><input type=color value="#ff0000"><input type=reset>`,
			[]string{"Button||Search|||c", "Button|||||c", "SeekBar|3||||c", "Button|#ff0000||||c", "Button|Reset||||c"}},
		{"states", `<input type=checkbox checked><input type=radio><div role=checkbox aria-checked=true>On</div><div role=radio>R</div><div role=switch aria-checked=true>S</div><div role=tab aria-selected=true>T</div><div role=slider>L</div><div role=combobox>C</div><div role=searchbox>Q</div>`,
			[]string{"CheckBox|||||ck", "RadioButton|||||c", "CheckBox|On||||ck", "RadioButton|R||||c", "Switch|S||||ck", "View|T||||cs", "SeekBar|L||||c", "Spinner|C||||c", "EditText|Q||||c"}},
		{"a fieldset turns its fields off", `<fieldset disabled><button>B</button></fieldset>`, []string{"Button|B||||cd"}},
		{"a list to choose from", `<select><option>One</option><option selected>Two</option></select>`, []string{"Spinner|Two||||c"}},
		{"an open list", `<select size=3><option>One</option><option selected>Two</option></select>`,
			[]string{"Spinner|Two||||c", "View|One||||c", "View|Two||||cs"}},
		{"editable text", `<div contenteditable aria-placeholder="Write">Draft <button>x</button></div>`, []string{"Button|x||||c", "EditText|Draft x||Write||c"}},
		{"a password", `<input type=password value="hunter2">`, []string{"EditText|•••••••||||c"}},
		{"a masked field", `<input style="-webkit-text-security:disc" value="1234">`, []string{"EditText|••••||||c"}},

		{"a link in a paragraph", `<p>By signing up you agree to the <a href="#">Terms</a>.</p>`,
			[]string{"View|Terms||||c", "View|By signing up you agree to the Terms."}},
		{"a named link in a paragraph", `<p>Read <a href="#" aria-label="Our terms" id=t>this</a></p>`,
			[]string{"View|this|Our terms||t|c", "View|Read this"}},
		{"a heading that is a link", `<h3><a href="#">Short title</a></h3>`, []string{"View|Short title||||c"}},
		{"that heading with an id", `<h3 id=h><a href="#" title=Tip>Short title</a></h3>`, []string{"View|Short title|Tip|||c", "TextView||||h"}},
		{"a heading with blocks", `<h2><div>Two</div><div>parts</div></h2>`, []string{"TextView|Two parts"}},
		{"a heading by its role", `<div role=heading>Role</div>`, []string{"TextView|Role"}},
		{"a field in a label", `<label>Email <input id=e placeholder="you@example.com" value="a@b.c"></label>`,
			[]string{"EditText|a@b.c||you@example.com|e|c", "TextView|Email||||c"}},
		{"a checkbox in a label", `<label id=l><input type=checkbox checked title=Agree id=c> I agree to the <a href="#">Terms</a></label>`,
			[]string{"CheckBox||Agree||c|ck", "View|Terms||||c", "TextView|I agree to the Terms|||l|c"}},
		{"a label that is only a field", `<label><input></label>`, []string{"EditText|||||c"}},
		{"a label beside its field", `<div><label for=x>Name</label> <input id=x></div>`, []string{"TextView|Name||||c", "EditText||||x|c"}},
		{"a card", `<a href="#" id=card><div>Shoes</div><button id=buy>Buy</button></a>`,
			[]string{"View||||card|c", "View|Shoes||||c", "Button|Buy|||buy|c"}},
		{"text directly in a card (P27)", `<div role=tab id=t>Inbox <button aria-label="Close">×</button></div>`,
			[]string{"View||||t|c", "TextView|Inbox||||c", "Button|×|Close|||c"}},
		{"text on both sides of a card's control", `<div role=option>Apple <b>pie</b> <button>×</button> fresh</div>`,
			[]string{"View|||||c", "TextView|Apple pie||||c", "Button|×||||c", "TextView|fresh||||c"}},
		{"a summary with a link", `<details><summary>Details <a href="#">Edit</a></summary><p>Hidden</p></details>`,
			[]string{"Button|||||c", "TextView|Details||||c", "View|Edit||||c"}},
		{"an open one", `<details open><summary>More</summary><p>Shown</p></details>`, []string{"Button|More||||c", "View|Shown"}},

		{"a lone image", `<div>` + img + `alt=Chart></div>`, []string{"Image||Chart"}},
		{"a drawing", `<svg aria-label="Bars" width=20 height=20><title>t</title><rect width=9 height=9></rect></svg>`, []string{"View||Bars"}},
		{"an image by its role", `<div role=img aria-label=Map style="height:20px"></div>`, []string{"Image||Map"}},
		{"a named block", `<div aria-label=Total>12 €</div>`, []string{"View|12 €|Total"}},
		{"a named block of blocks", `<section aria-label=News id=n><p>One</p></section>`, []string{"View||News||n", "View|One"}},
		{"images with no name", img + `alt="">` + img + `>`, []string{}},
		{"a link that is an image", `<a href="#">` + img + `alt=Home></a>`, []string{"View||Home|||c"}},
		{"a button that is an icon", `<button><svg aria-label=Close width=9 height=9></svg></button>`, []string{"Button||Close|||c"}},
		{"a heading that is an image", `<h1>` + img + `alt=Acme></h1>`, []string{"TextView||Acme"}},
		{"a label that is an image", `<label>` + img + `alt=Phone></label>`, []string{"TextView||Phone|||c"}},
		{"an image and text in a link", `<a href="#">` + img + `alt=Logo>Acme</a>`, []string{"View|Acme|Logo Acme|||c"}},
		{"an own name wins", `<a href="#" aria-label=Start>` + img + `alt=Logo>Acme</a>`, []string{"View|Acme|Start|||c"}},
		{"a hidden icon has no name", `<button><svg aria-hidden=true aria-label=Icon width=9 height=9></svg>Send</button>`, []string{"Button|Send||||c"}},
		{"an image in a paragraph", `<p>Look: ` + img + `alt=Chart id=i></p>`, []string{"Image||Chart||i", "View|Look:"}},
		{"an image beside a heading's link", `<h3>` + img + `alt=New><a href="#">Sale</a></h3>`, []string{"View|Sale||||c", "TextView||New"}},
		{"an image and a link in a heading's text", `<h3>` + img + `alt=New> Big <a href="#" title=T>sale</a></h3>`,
			[]string{"View|sale|T|||c", "TextView|Big sale|New Big sale"}},

		{"a list item with an id", `<ul><li id=item-3><a href="#">Third</a></li></ul>`, []string{"View|Third||||c", "View||||item-3"}},
		{"a list item without", `<ul><li><a href="#">Third</a></li></ul>`, []string{"View|Third||||c"}},
		{"a table cell", `<table><tr><td id=cell><a href="#">Cell</a></td></tr></table>`, []string{"View|Cell||||c", "View||||cell"}},
		{"a banner and a form", `<div id=cookie-banner><p>Cookies</p><button>OK</button></div><form id=login><p>Log in</p></form>`,
			[]string{"View|Cookies", "Button|OK||||c", "View||||cookie-banner", "View|Log in", "View||||login"}},
		{"an empty box", `<div id=box style="height:20px"></div>`, []string{"View||||box"}},
		{"a span in a button", `<button><span id=caption>Save</span></button>`, []string{"View||||caption|c", "Button|Save||||c"}},
		{"an image with an id in a link", `<a href="#"><img id=pic alt=Home width=20 height=20></a>`, []string{"Image||||pic|c", "View||Home|||c"}},

		{"left out", `<p style="display:none" id=a>a</p><p style="visibility:hidden" id=b>b<span style="visibility:visible">seen</span></p><p aria-hidden=true id=c>c</p><p inert id=d>d</p><p style="margin-top:5000px" id=e>e</p><canvas>no canvas</canvas><script>x</script>`,
			[]string{"View|seen"}},
		{"clipped away", `<div style="height:50px;overflow:hidden;position:relative"><p style="margin:0;height:50px">in</p><p>out</p><div style="position:absolute;top:80px">out too</div></div>`,
			[]string{"View|in"}},
		{"not clipped", `<div style="height:20px;overflow:hidden"><p style="position:fixed;top:300px">fixed</p><p style="position:absolute;top:200px">absolute</p></div>`,
			[]string{"View|fixed", "View|absolute"}},
		{"a holder of fixed boxes clips them", `<div style="height:20px;overflow:hidden;transform:scale(1)"><p style="position:fixed;top:300px">fixed</p></div>`, []string{}},
		{"clipped one way", `<div style="width:50px;overflow-x:clip;overflow-y:visible;height:10px"><div style="width:20px;margin-top:30px">below</div><div style="margin-left:100px;width:20px">beside</div></div>`, []string{"View|below"}},
		{"fixed inside a box out of view", `<div style="position:absolute;top:-500px;height:20px;overflow:hidden"><p style="position:fixed;top:10px">still here</p></div>`, []string{"View|still here"}},
		{"no box of its own", `<div style="display:contents" id=x>contents</div><div style="display:contents"><button>In</button></div>`, []string{"View||||x", "Button|In||||c", "View|contents In"}},
		{"a scrolling list", `<div id=list style="height:60px;overflow:auto"><p style="height:200px;margin:0">Row</p></div>`,
			[]string{"View|Row", "View||||list|r"}},
		{"clicks reach what is inside", `<div onclick="1"><p>Tap <b id=in>me</b></p></div><p style="cursor:pointer">Me too</p>`,
			[]string{"View||||in|c", "View|Tap me||||c", "View|Me too||||c"}},
		{"a control named by another element", `<p><b id=t>Search</b> <b id=u>all</b></p><button aria-labelledby="t u none" aria-label=No><svg width=9 height=9></svg></button><div id=v style="display:none">Hidden <i>label</i></div><input aria-labelledby=v>`,
			[]string{"View||||t", "View||||u", "View|Search all", "Button||Search all|||c", "EditText||Hidden label|||c"}},
		{"labels that say it another way", `<img id=i alt=Cart src="data:," width=9 height=9><span id=s aria-label=Spoken>x</span><input id=f value=secret aria-label=Field><button aria-labelledby=i>1</button><button aria-labelledby=s>2</button><button aria-labelledby=f>3</button>`,
			[]string{"Image||Cart||i", "View||Spoken||s", "EditText|secret|Field||f|c", "Button|1|Cart|||c", "Button|2|Spoken|||c", "Button|3|Field|||c", "View|x 1 2 3"}},
		{"a region has its heading's name already", `<section aria-labelledby=h><h2 id=h>News</h2></section>`, []string{"TextView|News|||h"}},
		{"an SVG's title", `<button><svg width=9 height=9><title>Search</title><path d="M0 0h9v9z"></path></svg></button><svg width=9 height=9><rect width=9 height=9></rect><title>Bars</title></svg>`,
			[]string{"Button||Search|||c", "View||Bars"}},
		{"a form whose fields have the names of its properties", `<p>before</p><form><p>inside</p><input name=childNodes id=n></form><p>after</p>`,
			[]string{"View|before", "View|inside", "EditText||||n|c", "View|after"}},

		{"content skipped by its style", `<div style="content-visibility:hidden;height:30px" id=cv><p>skipped</p></div>`, []string{"View||||cv"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			b.T = t
			b.show(c.html)
			page := b.read()
			if got := lines(page); !slices.Equal(got, c.want) {
				t.Errorf("%s\n got %q\nwant %q", c.html, got, c.want)
			}
			if page.Partial {
				t.Error("partial")
			}
			// A still page gives the same answer again.
			again := b.read()
			page.Ms, again.Ms = 0, 0
			if fmt.Sprint(*page) != fmt.Sprint(*again) {
				t.Errorf("two reads differ:\n%v\n%v", page, again)
			}
		})
	}
}

// box is an element's box in whole CSS pixels.
func (e pageElement) box() [4]int {
	var out [4]int
	for i, v := range e.Box {
		out[i] = int(math.Round(v))
	}
	return out
}

func (b *pageBench) element(match func(pageElement) bool) pageElement {
	b.Helper()
	page := b.read()
	at := slices.IndexFunc(page.Elements, match)
	if at < 0 {
		b.Fatalf("not read: %q", lines(page))
	}
	return page.Elements[at]
}

func byText(text string) func(pageElement) bool {
	return func(e pageElement) bool { return e.Text == text }
}
func byID(id string) func(pageElement) bool { return func(e pageElement) bool { return e.ID == id } }

func testPageBoxes(t *testing.T, b *pageBench) {
	const at = `position:absolute;margin:0;`
	for _, c := range []struct {
		name, html string
		match      func(pageElement) bool
		want       [4]int
	}{
		{"an element", `<button style="` + at + `left:20px;top:30px;width:100px;height:40px">B</button>`, byText("B"), [4]int{20, 30, 120, 70}},
		{"clipped by its scroller's inside", `<div style="` + at + `left:10px;top:10px;width:100px;height:50px;border:5px solid;box-sizing:border-box;overflow:auto"><p id=p style="margin:0;height:300px;width:60px"></p></div>`,
			byID("p"), [4]int{15, 15, 75, 55}},
		{"through a scale", `<div style="` + at + `left:0;top:0;width:100px;height:100px;overflow:hidden;transform:scale(2);transform-origin:0 0"><p id=p style="margin:0;width:300px;height:40px"></p></div>`,
			byID("p"), [4]int{0, 0, 200, 80}},
		{"cut at the page's edge", `<p id=p style="` + at + `left:-50px;top:-20px;width:90px;height:60px">x</p>`, byID("p"), [4]int{0, 0, 40, 40}},
		// The run beside the block ends where its text does.
		{"a run of text", `<div style="` + at + `left:0;top:0;width:500px;font:10px/20px monospace"><span style="display:inline-block;vertical-align:top;width:50px;height:20px">ab</span><span style="display:inline-block;vertical-align:top;width:30px;height:20px">c</span><p style="margin:0">below</p></div>`,
			byText("ab c"), [4]int{0, 0, 80, 20}},
		{"an image in a paragraph", `<p style="` + at + `left:0;top:0;line-height:0">x<img alt=I style="position:absolute;left:200px;top:5px;width:30px;height:20px"></p>`,
			func(e pageElement) bool { return e.Name == "I" }, [4]int{200, 5, 230, 25}},
	} {
		t.Run(c.name, func(t *testing.T) {
			b.T = t
			b.show(c.html)
			if got := b.element(c.match).box(); got != c.want {
				t.Errorf("box %v, want %v", got, c.want)
			}
		})
	}
	b.T = t

	// A link over two lines is tapped on its longer one.
	b.show(`<p style="width:300px;font:20px monospace"><span id=pad style="display:inline-block;width:240px;height:10px"></span><a href="#" id=l>ab cdefghijkl</a></p>`)
	link := b.element(byID("l"))
	var lineCount, height int
	b.answer(`return document.getElementById('l').getClientRects().length`, &lineCount)
	b.answer(`return Math.round(document.getElementById('l').getBoundingClientRect().height)`, &height)
	if got := link.Box[3] - link.Box[1]; lineCount != 2 || got > float64(height)*0.7 {
		t.Errorf("%d lines, box %v of %d high", lineCount, link.Box, height)
	}
	if hit := b.evaluate(fmt.Sprintf(`return document.elementFromPoint(%g, %g).id`, (link.Box[0]+link.Box[2])/2, (link.Box[1]+link.Box[3])/2)); hit != "l" {
		t.Errorf("the middle of the link's box is on %q", hit)
	}
}

// How much of an element is out of sight, past which of its edges.
func testPageCuts(t *testing.T, b *pageBench) {
	list := func(scroll string) string {
		return `<div style="position:absolute;left:0;top:0;width:200px;` + scroll + `"><div style="height:290px;width:100%"></div>
			<p id=p style="margin:0;height:80px">Row</p><div style="height:500px"></div></div>`
	}
	for _, c := range []struct {
		name, html, then string
		want             [4]int
	}{
		{"in an inner scroller", list("height:300px;overflow:auto"), "", [4]int{0, 0, 0, 88}},
		{"scrolled past", list("height:300px;overflow:auto"), `document.querySelector('div').scrollTop = 310`, [4]int{0, 25, 0, 0}},
		{"whole", list("height:300px;overflow:auto"), `document.querySelector('div').scrollTop = 100`, [4]int{}},
		// The scroller itself ends below the page's end: it is 300 high.
		{"in a scroller partly in view", `<div style="position:absolute;left:0;top:calc(100vh - 10px);height:300px;width:200px;overflow:auto"><p id=p style="margin:0;height:80px">Row</p></div>`, "", [4]int{0, 0, 0, 88}},
		{"taller than its scroller", `<div style="position:absolute;top:0;height:100px;width:200px;overflow:auto"><p id=p style="margin:0;height:900px">Row</p></div>`, "", [4]int{}},
		{"at the page's end", `<p id=p style="position:absolute;margin:0;left:0;top:calc(100vh - 20px);width:100px;height:80px">Row</p>`, "", [4]int{0, 0, 0, 75}},
		{"beside a carousel", `<div style="position:absolute;left:0;top:0;width:200px;overflow-x:auto;white-space:nowrap;font-size:0"><i style="display:inline-block;width:170px;height:20px"></i><button id=p style="width:100px;height:20px">B</button></div>`, "", [4]int{0, 0, 70, 0}},
		// What a box crops for good no scroll brings into view.
		{"cropped", `<div style="position:absolute;top:0;width:200px;height:60px;overflow:hidden"><p style="margin:0;height:40px"></p><p id=p style="margin:0;height:40px">Row</p></div>`, "", [4]int{}},
		{"cropped by paint containment", `<div style="position:absolute;top:0;width:200px;height:60px;contain:paint"><p style="margin:0;height:40px"></p><p id=p style="margin:0;height:40px">Row</p></div>`, "", [4]int{}},
		{"cropped to 40 in a scroller that shows 30 of it", `<div style="position:absolute;top:0;width:200px;height:100px;overflow:auto"><p style="margin:0;height:70px"></p><div style="height:40px;overflow:hidden"><p id=p style="margin:0;height:80px">Row</p></div><p style="height:500px"></p></div>`, "", [4]int{0, 0, 0, 25}},
		{"in a scroller that is cropped", `<div style="position:absolute;top:0;width:200px;height:50px;overflow:hidden"><div style="height:100px;overflow:auto"><p style="margin:0;height:30px"></p><p id=p style="margin:0;height:40px">Row</p><p style="height:500px"></p></div></div>`, "", [4]int{0, 0, 0, 50}},
		{"cropped one way, scrolled the other", `<div style="position:absolute;left:0;top:0;width:200px;height:50px;overflow-x:auto;overflow-y:hidden"><p id=p style="margin:0;margin-left:150px;width:100px;height:100px">Row</p></div>`, "", [4]int{0, 0, 50, 0}},
		{"in a frame", `<iframe style="position:absolute;left:0;top:0;width:200px;height:100px;border:0" srcdoc="<body style='margin:0'><p id=p style='margin:0;margin-top:80px;height:40px'>Row</p>"></iframe>`,
			`const f = document.querySelector('iframe'); while (f.contentDocument.getElementById('p') == null) await new Promise(r => setTimeout(r, 20))`, [4]int{0, 0, 0, 50}},
	} {
		b.show(c.html)
		b.evaluate(c.then + ";")
		if got := b.element(byID("p")).Cut; got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	// A run of text that has no element: the line that shows most.
	b.show(`<div style="position:absolute;left:0;top:0;width:200px;height:30px;overflow:auto;font:20px/40px monospace">Run<p>x</p></div>`)
	if got := b.element(byText("Run")); got.Cut[3] == 0 || got.Cut[1] != 0 {
		t.Errorf("a run: %+v", got)
	}

	// A step scrolls on for a row that only peeps in.
	b.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) }
	b.show(list("height:300px;overflow:auto"))
	phone := b.d.device
	defer func() { b.d.device = phone }()
	shell := &swipingShell{ShellExecutor: phone, swipe: func() { b.evaluate(`document.querySelector('div').scrollTop += 50`) }}
	b.d.device = shell
	b.d.info = &core.PlatformInfo{ScreenWidth: b.view.box.Width, ScreenHeight: b.view.box.Height + pageTop}
	defer func() { b.d.info = nil }()
	res := b.d.Execute(&flow.ScrollUntilVisibleStep{Element: flow.Selector{Text: "Row"}, BaseStep: flow.BaseStep{TimeoutMs: 20_000}})
	if !res.Success || shell.swipes != 2 || res.Element.Bounds.Height != 160 {
		t.Errorf("after %d scrolls: %v %+v", shell.swipes, res.Error, res.Element)
	}
	b.evaluate(`document.querySelector('div').scrollTop = 40`)
	shell.swipes = 0
	res = b.d.Execute(&flow.ScrollUntilVisibleStep{Element: flow.Selector{Text: "Row"}, VisibilityPercentage: 50, BaseStep: flow.BaseStep{TimeoutMs: 20_000}})
	if !res.Success || shell.swipes != 0 {
		t.Errorf("with half of it asked for, after %d scrolls: %v", shell.swipes, res.Error)
	}

	// Nor does it scroll past one that a box crops.
	b.show(`<div style="height:60px;overflow:hidden"><p style="margin:0;height:40px">Intro</p><p style="margin:0;height:40px">Long description</p></div><div style="height:5000px"></div>`)
	shell.swipes, shell.swipe = 0, func() { b.evaluate(`document.documentElement.scrollTop += 200`) }
	res = b.d.Execute(&flow.ScrollUntilVisibleStep{Element: flow.Selector{Text: "Long description"}, BaseStep: flow.BaseStep{TimeoutMs: 20_000}})
	if !res.Success || shell.swipes != 0 {
		t.Errorf("a cropped text, after %d scrolls: %v", shell.swipes, res.Error)
	}
}

// swipingShell is a phone whose swipes a test takes.
type swipingShell struct {
	ShellExecutor
	swipe  func()
	swipes int
}

func (s *swipingShell) Shell(cmd string) (string, error) {
	if strings.HasPrefix(cmd, "input swipe") {
		s.swipes++
		s.swipe()
		return "", nil
	}
	return s.ShellExecutor.Shell(cmd)
}

func testPageFrames(t *testing.T, b *pageBench) {
	// The field has a width of its own: with a wide font its default one does
	// not fit, and focusing it scrolls the frame.
	b.show(`<style>iframe{position:absolute;left:100px;top:50px;width:200px;height:100px;border:10px solid;padding:5px;box-sizing:content-box}</style>` +
		`<div id=host></div><slot-host></slot-host>` +
		`<iframe id=f srcdoc="<body style='margin:0'><button style='position:absolute;left:20px;top:80px;width:50px;height:60px'>In frame</button><input id=in style='position:absolute;left:20px;top:0;width:100px'>"></iframe>`)
	b.evaluate(`
		document.getElementById('host').attachShadow({mode: 'open'}).innerHTML = '<p>In shadow</p><slot></slot>'
		const slotted = document.createElement('b')
		slotted.textContent = 'Slotted'
		document.getElementById('host').append(slotted)
		const f = document.getElementById('f')
		while (f.contentDocument.getElementById('in') == null) await new Promise(r => setTimeout(r, 20))
		f.contentDocument.getElementById('in').focus()`)
	page := b.read()
	got := lines(page)
	for _, want := range []string{"View|In shadow", "View|Slotted", "WebView||||f|f", "Button|In frame||||c", "EditText||||in|cf"} {
		if !slices.Contains(got, want) {
			t.Errorf("no %q in %q", want, got)
		}
	}
	// The frame's content starts inside its border and padding, and is
	// clipped to its end.
	if box := b.element(byText("In frame")).box(); box != [4]int{135, 145, 185, 165} {
		t.Errorf("the button in the frame is at %v", box)
	}
	// A frame of another origin is itself read, not what is in it.
	b.show(`<iframe id=other title=Ad sandbox srcdoc="<p>Theirs</p>"></iframe>`)
	b.evaluate(`await new Promise(r => setTimeout(r, 200))`)
	if got := lines(b.read()); !slices.Equal(got, []string{"WebView||Ad||other"}) {
		t.Errorf("a frame of another origin: %q", got)
	}
}

func testPageSecrets(t *testing.T, b *pageBench) {
	b.show(`<input type=password id=p value="hunter2" placeholder=Password><input id=m style="-webkit-text-security:square" value="4417"><p style="-webkit-text-security:circle">s3cret</p>`)
	session, err := b.d.webPages.page(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	limits, _ := json.Marshal(defaultReadLimits)
	answer, err := session.evaluate(context.Background(), "("+webPageScript+")("+string(limits)+")", time.Second, false)
	if err != nil {
		t.Fatal(err)
	}
	raw := string(answer.Result.Value)
	for _, secret := range []string{"hunter2", "4417", "s3cret"} {
		if strings.Contains(raw, secret) {
			t.Errorf("%s is in the page's answer", secret)
		}
	}
	if got := b.element(byID("p")); got.Text != "•••••••" || got.Hint != "Password" {
		t.Errorf("the password field: %+v", got)
	}
}

// search has the driver find sel in the page, as a step does.
func (b *pageBench) search(sel flow.Selector) *core.ElementInfo {
	info, err := b.d.searchScreen(sel, false)
	if err != nil {
		return nil
	}
	return info
}

// tapped is the element at the page's point the driver would tap for sel.
func (b *pageBench) tapped(sel flow.Selector, script string) string {
	b.Helper()
	b.client.clickCalls = nil
	if res := b.d.Execute(&flow.TapOnStep{Selector: sel, BaseStep: flow.BaseStep{TimeoutMs: 5000}}); !res.Success {
		b.Errorf("tapOn %s: %v", sel.Describe(), res.Error)
		return ""
	}
	at := b.client.clickCalls[0]
	return b.evaluate(fmt.Sprintf(`const hit = document.elementFromPoint(%g, %g); return %s`, float64(at.X)/2, float64(at.Y-pageTop)/2, script))
}

func (b *pageBench) isVisible(sel flow.Selector) bool {
	return b.d.Execute(&flow.AssertVisibleStep{Selector: sel, BaseStep: flow.BaseStep{TimeoutMs: 1500}}).Success
}

func (b *pageBench) isNotVisible(sel flow.Selector) bool {
	return b.d.Execute(&flow.AssertNotVisibleStep{Selector: sel, BaseStep: flow.BaseStep{TimeoutMs: 1}}).Success
}

// webViewShown has the client show a web view, which its native queries find
// nothing in.
func webViewShown(selector string) (*uiautomator2.Element, error) {
	if selector == anyWebView || selector == anyWebView+".instance(0)" {
		return uiautomator2.NewCachedElement("view", "", uiautomator2.ElementRect{}), nil
	}
	return nil, errors.New("element not found")
}

func testPageSearched(t *testing.T, b *pageBench) {
	b.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) }
	const icon = `<svg aria-label=Close width=20 height=20><rect width=20 height=20></rect></svg>`
	b.show(`<style>* {font: 16px/24px monospace} label, p, h3 {display: block; margin: 4px}</style>
		<label>Email <input id=email placeholder="you@example.com" value="a@b.c" aria-label=Mail></label>
		<label id=agree><input type=checkbox id=box title=Agree> I agree to the <a href="#" id=terms aria-label="Our terms">Terms</a></label>
		<h3><a href="#" id=title>Short title</a></h3>
		<h3>
<a href="#" aria-label="Second one">Second</a></h3>
		<p>Read the <a href="#" id=policy>policy</a> first</p>
		<a href="#" id=card style="display:block;width:300px"><div>Shoes</div><button id=buy>Buy</button></a>
		<a href="#" id=home><img alt=Home src="data:," width=30 height=30></a>
		<button id=close>` + icon + `</button>
		<img alt=Chart id=chart src="data:," width=40 height=40>
		<div role=tab id=inbox style="width:200px">Inbox <button id=x aria-label="Close inbox">×</button></div>`)
	for _, c := range []struct {
		sel flow.Selector
		id  string
	}{
		{flow.Selector{Text: "a@b.c"}, "email"},
		{flow.Selector{Text: "Mail"}, "email"},
		{flow.Selector{Text: "you@example.com"}, "email"},
		{flow.Selector{ID: "email"}, "email"},
		{flow.Selector{Text: "Agree"}, "box"},
		{flow.Selector{ID: "box"}, "box"},
		{flow.Selector{Text: "Our terms"}, "terms"},
		{flow.Selector{ID: "terms"}, "terms"},
		{flow.Selector{Text: "Short title"}, "title"},
		{flow.Selector{Text: "policy"}, "policy"},
		{flow.Selector{ID: "policy"}, "policy"},
		{flow.Selector{Text: "Buy"}, "buy"},
		{flow.Selector{Text: "Home"}, "home"},
		{flow.Selector{ID: "home"}, "home"},
		{flow.Selector{Text: "Close"}, "close"},
		{flow.Selector{Text: "Chart"}, "chart"},
		{flow.Selector{Text: "Inbox"}, "inbox"},
		{flow.Selector{Text: "Close inbox"}, "x"},
	} {
		if got := b.tapped(c.sel, `hit.closest('[id]').id`); got != c.id {
			t.Errorf("tapOn %s taps %q, want %q", c.sel.Describe(), got, c.id)
		}
		if b.isNotVisible(c.sel) {
			t.Errorf("assertNotVisible %s passes", c.sel.Describe())
		}
		if !b.isVisible(c.sel) {
			t.Errorf("assertVisible %s fails", c.sel.Describe())
		}
	}
	for _, gone := range []flow.Selector{{Text: "Nowhere"}, {ID: "nowhere"}} {
		if !b.isNotVisible(gone) {
			t.Errorf("assertNotVisible %s fails", gone.Describe())
		}
	}
	// One match for a heading that is a link, one for a control's name.
	for text, want := range map[string]int{"Short title": 1, "Our terms": 1, "Second one": 1} {
		if n, err := b.d.countVisibleMatches(flow.Selector{Text: text}); n != want || err != nil {
			t.Errorf("%d matches of %q (%v), want %d", n, text, err, want)
		}
	}
}

func testPageIDs(t *testing.T, b *pageBench) {
	b.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) }
	const picture = `src="data:," width=30 height=30`
	const html = `<ul><li ID=item><a href="#">Third</a></li></ul><table><tr><td ID=cell><a href="#">Cell</a></td></tr></table>
		<div ID=banner><p>Cookies</p><button>OK</button></div><form ID=login><p>Log in</p></form>
		<div ID=box style="height:20px"></div><button><span ID=caption>Save</span></button>
		<a href="#"><img ID=pic alt=Start ` + picture + `></a>
		<p style="display:none" ID=no1>n</p><p aria-hidden=true ID=no2>n</p><p style="position:absolute;top:-900px" ID=no3>n</p>`
	texts := []string{"Third", "Cell", "Cookies", "Log in", "Save", "Start"}
	count := func(text string) int {
		n, err := b.d.countVisibleMatches(flow.Selector{Text: text})
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	b.show(strings.ReplaceAll(html, "ID=", "data-id="))
	without := map[string]int{}
	for _, text := range texts {
		if without[text] = count(text); without[text] == 0 {
			t.Errorf("%q is not read", text)
		}
	}
	b.show(strings.ReplaceAll(html, "ID=", "id="))
	for _, text := range texts {
		if n := count(text); n != without[text] {
			t.Errorf("%d matches of %q with ids, %d without", n, text, without[text])
		}
	}
	for _, id := range []string{"item", "cell", "banner", "login", "box", "caption", "pic"} {
		e := b.element(byID(id))
		if e.Text != "" || e.Name != "" {
			t.Errorf("%s has text %q and name %q", id, e.Text, e.Name)
		}
		sel := flow.Selector{ID: id}
		if !b.isVisible(sel) || b.isNotVisible(sel) {
			t.Errorf("%s is not visible", id)
		}
		if res := b.d.Execute(&flow.WaitUntilStep{NotVisible: &sel, BaseStep: flow.BaseStep{TimeoutMs: 300}}); res.Success {
			t.Errorf("waitUntil not visible %s passes", id)
		}
		if got := b.tapped(sel, `String(hit.closest('#`+id+`') != null)`); got != "true" {
			t.Errorf("tapOn id %s misses it", id)
		}
	}
	for _, id := range []string{"no1", "no2", "no3"} {
		if b.search(flow.Selector{ID: id}) != nil {
			t.Errorf("%s is read", id)
		}
	}
}

// input sends the page an event as the browser's own input.
func (b *pageBench) input(method string, params map[string]any) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := b.d.webPages.lastRead[0].session.client.Call(ctx, "", "Input."+method, params); err != nil {
		b.Errorf("%s: %v", method, err)
	}
}

// clicksInPage has the client's clicks land in the page a while after they
// are answered, as a tap does. stop waits for them.
func (b *pageBench) clicksInPage(after time.Duration) (stop func()) {
	var landing sync.WaitGroup
	b.client.clickFunc = func(x, y int) error {
		landing.Add(1)
		time.AfterFunc(after, func() {
			defer landing.Done()
			for _, kind := range []string{"mousePressed", "mouseReleased"} {
				b.input("dispatchMouseEvent", map[string]any{
					"type": kind, "x": float64(x) / 2, "y": float64(y-pageTop) / 2, "button": "left", "clickCount": 1,
				})
			}
		})
		return nil
	}
	return func() {
		landing.Wait()
		b.client.clickFunc = nil
	}
}

func testPageFocus(t *testing.T, b *pageBench) {
	b.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) }
	defer b.clicksInPage(0)()
	b.show(`<label id=label>Name <input id=field></label><p><textarea id=area></textarea><div contenteditable id=rich>Draft</div>
		<div id=shadow></div><iframe id=frame srcdoc="<input id=inner aria-label=Inner>"></iframe>
		<iframe id=half style="transform:scale(0.5);transform-origin:0 0;padding:6px" srcdoc="<p style='height:50px'></p><input id=small aria-label=Small>"></iframe>
		<p id=text>Only text</p><input type=checkbox id=check aria-label=Check>`)
	b.evaluate(`
		document.getElementById('shadow').attachShadow({mode: 'open'}).innerHTML = '<input id=deep>'
		for (const [frame, field] of [['frame', 'inner'], ['half', 'small']]) {
			const f = document.getElementById(frame)
			while (f.contentDocument.getElementById(field) == null) await new Promise(r => setTimeout(r, 20))
		}`)
	for _, c := range []struct {
		id   string
		into string // "" when nothing takes the focus
	}{
		{"field", "field"}, {"field", "field"}, {"label", "field"}, {"area", "area"}, {"rich", "rich"}, {"deep", "deep"}, {"inner", "inner"},
		{"small", "small"}, {"small", "small"},
		{"text", ""}, {"check", ""},
	} {
		var typed []string
		b.client.sendKeyActionsFunc = func(text string) error { typed = append(typed, text); return nil }
		b.client.activeElementFunc = func() (*uiautomator2.Element, error) {
			el := uiautomator2.NewCachedElement("active", "", uiautomator2.ElementRect{})
			el.SetSendKeysFunc(func(text string) error { typed = append(typed, text); return nil })
			return el, nil
		}
		res := b.d.Execute(&flow.InputTextStep{Selector: flow.Selector{ID: c.id}, Text: "hi", BaseStep: flow.BaseStep{TimeoutMs: 5000}})
		if c.into == "" {
			if res.Success || len(typed) > 0 || !strings.Contains(res.Error.Error(), "did not take focus") {
				t.Errorf("inputText into %s: %v, typed %q", c.id, res.Error, typed)
			}
			continue
		}
		focused := b.evaluate(`let el = document.activeElement; while (el.shadowRoot || el.contentDocument) el = (el.shadowRoot ?? el.contentDocument).activeElement; return el.id`)
		if !res.Success || len(typed) == 0 || focused != c.into {
			t.Errorf("inputText into %s: %v, typed %q, %q has the focus", c.id, res.Error, typed, focused)
		}
	}
	b.client.activeElementFunc, b.client.sendKeyActionsFunc = nil, nil
	if _, _, err := b.d.webPages.holdPoint(context.Background(), 1, 1, pageTop-50); err == nil {
		t.Error("a point outside the page is held")
	}
}

// Text goes in after a field's value and is erased from its end, though the
// tap leaves the caret in the middle.
func testPageCaret(t *testing.T, b *pageBench) {
	b.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) }
	defer b.clicksInPage(100 * time.Millisecond)()
	// The view around the page has the focus, and takes no text.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/element/active"):
			writeJSON(w, map[string]any{"value": map[string]string{"ELEMENT": "view"}})
		case strings.HasSuffix(r.URL.Path, "/attribute/className"):
			writeJSON(w, map[string]any{"value": "android.widget.FrameLayout"})
		case strings.HasSuffix(r.URL.Path, "/text"):
			writeJSON(w, map[string]any{"value": ""})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	b.client.activeElementFunc = newMockHTTPClient(server.URL).ActiveElement
	b.client.sendKeyActionsFunc = func(text string) error {
		time.Sleep(200 * time.Millisecond) // a tap still on its way would land first
		b.input("insertText", map[string]any{"text": text})
		return nil
	}
	b.client.pressKeyFunc = func(keyCode, metaState int) error {
		press := map[string]any{"type": "rawKeyDown", "key": "Backspace", "windowsVirtualKeyCode": 8, "commands": []string{"deleteBackward"}}
		if keyCode == keyCodeMoveEnd && metaState == metaCtrlOn {
			// Chrome on a Mac has another key for the command.
			press = map[string]any{"type": "rawKeyDown", "key": "End", "windowsVirtualKeyCode": 35, "commands": []string{"moveToEndOfDocument"}}
		}
		b.input("dispatchKeyEvent", press)
		press["type"] = "keyUp"
		delete(press, "commands")
		b.input("dispatchKeyEvent", press)
		return nil
	}
	defer func() {
		b.client.activeElementFunc, b.client.sendKeyActionsFunc, b.client.pressKeyFunc = nil, nil, nil
	}()

	const long = "https://example.com/some/long/path"
	for _, c := range []struct{ name, html, value, text string }{
		{"text", `<input id=f>`, long, "NEW"},
		{"short text", `<input id=f>`, "abc", "NEW"},
		{"email", `<input id=f type=email>`, "somebody.with.a.long.name@example.com", "NEW"},
		{"number", `<input id=f type=number>`, "1234567890123456789012345678901234", "42"},
		{"password", `<input id=f type=password>`, long, "NEW"},
		{"textarea", `<textarea id=f rows=5></textarea>`, "one line of text here\nand another one there\nthe third line of it\nthe fourth", "NEW"},
		{"contenteditable", `<div id=f contenteditable></div>`, long + " and more", "NEW"},
		{"shadow", `<div id=host></div>`, long, "NEW"},
		{"frame", `<iframe id=frame srcdoc="<input id=f style='width:260px;font:16px monospace'>"></iframe>`, long, "NEW"},
		{"mousedown handler", `<input id=f onmousedown="this.focus()">`, long, "NEW"},
		{"click kept from others", `<input id=f>`, long, "NEW"},
	} {
		if c.name == "click kept from others" {
			b.evaluate(`window.keep = event => event.stopImmediatePropagation(); addEventListener('click', keep, true)`)
			defer b.evaluate(`removeEventListener('click', keep, true)`)
		}
		field := `const host = document.getElementById('host'), frame = document.getElementById('frame')
			const f = (host?.shadowRoot ?? frame?.contentDocument ?? document).getElementById('f'); `
		set := func() {
			b.show(`<style>#f { width: 260px; font: 16px monospace }</style>` + c.html)
			b.evaluate(`
				const host = document.getElementById('host'), frame = document.getElementById('frame')
				if (host) host.attachShadow({mode: 'open'}).innerHTML = '<input id=f style="width:260px;font:16px monospace">'
				while (frame && frame.contentDocument.getElementById('f') == null) await new Promise(r => setTimeout(r, 20))`)
			value, _ := json.Marshal(c.value)
			b.evaluate(field + `f['value' in f ? 'value' : 'textContent'] = ` + string(value))
		}
		value := func() string { return b.evaluate(field + `return f.value ?? f.textContent`) }
		sel := flow.Selector{ID: "f"}
		step := flow.BaseStep{TimeoutMs: 5000}

		set()
		want := c.value
		for _, focus := range []string{"first", "again"} { // the second time it has the focus already
			want += c.text
			res := b.d.Execute(&flow.InputTextStep{Selector: sel, Text: c.text, BaseStep: step})
			if got := value(); !res.Success || got != want {
				t.Errorf("%s, focused %s: %v, the value is %q, want %q", c.name, focus, res.Error, got, want)
			}
		}

		set()
		if res := b.d.Execute(&flow.TapOnStep{Selector: sel, BaseStep: step}); !res.Success {
			t.Errorf("%s: tapOn: %v", c.name, res.Error)
		}
		time.Sleep(400 * time.Millisecond) // the tap lands
		if res := b.d.Execute(&flow.EraseTextStep{Characters: 2}); !res.Success || value() != c.value[:len(c.value)-2] {
			t.Errorf("%s: eraseText of 2: %v, left %q", c.name, res.Error, value())
		}
		if res := b.d.Execute(&flow.EraseTextStep{Characters: 100}); !res.Success || value() != "" {
			t.Errorf("%s: eraseText: %v, left %q", c.name, res.Error, value())
		}
	}
}

// The text goes in after the value however late the tap lands on a field that
// had the focus, and into a field that takes the focus itself just in time.
func testPageLateFocus(t *testing.T, b *pageBench) {
	b.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) }
	defer func() { b.client.sendKeyActionsFunc = nil }()
	const long = "https://example.com/some/long/path"
	for _, c := range []struct {
		name, attrs, before string
		after               time.Duration
	}{
		{"focused, tap at 350 ms", "", "f.focus()", 350 * time.Millisecond},
		{"focused, tap at 500 ms", "", "f.focus()", 500 * time.Millisecond},
		{"focused, tap selects all at 500 ms", `onclick="this.select()"`, "f.focus()", 500 * time.Millisecond},
		{"takes it at 900 ms, no click", "", `f.onmousedown = event => { event.preventDefault(); setTimeout(() => f.focus(), 900) }
			addEventListener('click', event => event.stopImmediatePropagation(), {capture: true, once: true})`, 0},
	} {
		b.show(`<input id=f style="width:260px;font:16px monospace" ` + c.attrs + ` value="` + long + `">`)
		b.evaluate(`const f = document.getElementById('f'); ` + c.before)
		landed := b.clicksInPage(c.after)
		b.client.sendKeyActionsFunc = func(text string) error {
			landed() // typing takes a while: a tap still on its way lands first
			b.input("insertText", map[string]any{"text": text})
			return nil
		}
		res := b.d.Execute(&flow.InputTextStep{Selector: flow.Selector{ID: "f"}, Text: "NEW", BaseStep: within(5000)})
		landed()
		if got := b.evaluate(`return document.getElementById('f').value`); !res.Success || got != long+"NEW" {
			t.Errorf("%s: %v, the value is %q", c.name, res.Error, got)
		}
	}
}

// The page says where the focus is, and what it cannot see into may be a field.
func testPageWhereFocus(t *testing.T, b *pageBench) {
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, `<input autofocus>`)
	}))
	defer other.Close()
	b.show(`<input id=field><input id=fixed readonly><input type=checkbox id=check><button id=button>Go</button>
		<div id=rich contenteditable>Draft</div><div id=item tabindex=0>Item</div><dialog id=dialog>Hello</dialog>
		<div id=host></div><div id=sealed></div><x-field id=custom></x-field>
		<iframe id=frame srcdoc="<input id=inner><button id=press>Go</button>"></iframe>
		<iframe id=other src="` + strings.Replace(other.URL, "127.0.0.1", "localhost", 1) + `"></iframe>`)
	b.evaluate(`
		const get = id => document.getElementById(id)
		get('host').attachShadow({mode: 'open'}).innerHTML = '<input>'
		window.roots = ['sealed', 'custom'].map(id => get(id).attachShadow({mode: 'closed'}))
		for (const root of roots) root.innerHTML = '<input>'
		while (get('frame').contentDocument.getElementById('press') == null || get('other').contentDocument != null) await new Promise(r => setTimeout(r, 20))`)
	at := func() string {
		answer, err := b.d.webPages.lastRead[0].session.evaluate(context.Background(), pageFocusScript, pageAnswerLimit, false)
		if err != nil {
			t.Fatal(err)
		}
		return strings.Trim(string(answer.Result.Value), `"`)
	}
	b.read()
	const inner = `document.getElementById('frame').contentDocument.getElementById`
	for focus, want := range map[string]string{
		`document.getElementById('field').focus()`:                             "field",
		`document.getElementById('rich').focus()`:                              "field",
		`document.getElementById('host').shadowRoot.firstElementChild.focus()`: "field",
		inner + `('inner').focus()`:                                            "field",
		`document.getElementById('other').focus()`:                             "field",
		`roots[0].firstElementChild.focus()`:                                   "field",
		`roots[1].firstElementChild.focus()`:                                   "field",
		inner + `('press').focus()`:                                            "page",
		`document.getElementById('check').focus()`:                             "page",
		`document.getElementById('button').focus()`:                            "page",
		`document.getElementById('item').focus()`:                              "page",
		`document.getElementById('fixed').focus()`:                             "page",
		`document.getElementById('dialog').showModal()`:                        "page",
		`document.activeElement.blur()`:                                        "page",
	} {
		b.evaluate(`document.getElementById('dialog').close(); document.activeElement.blur(); ` + focus)
		if got := at(); got != want {
			t.Errorf("%s: %s, want %s", focus, got, want)
		}
	}
	// A view that lost the focus keeps its page's focused element.
	b.evaluate(`document.getElementById('field').focus()`)
	defer b.loseFocus()()
	if got := at(); got != "elsewhere" {
		t.Errorf("a field in a page without the focus: %s", got)
	}
}

// loseFocus takes the focus from the page as another view of the app does.
func (b *pageBench) loseFocus() (back func()) {
	b.evaluate(`document.hasFocus = () => false`)
	return func() { b.evaluate(`delete document.hasFocus`) }
}

// With no click seen, a field that had the focus is typed into only while its
// page has it, and one that cannot be changed is not typed into until it can.
func testPageNoField(t *testing.T, b *pageBench) {
	b.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) }
	defer func() { b.client.clickFunc, b.client.sendKeyActionsFunc = nil, nil }()
	for _, c := range []struct {
		name, attrs, script string
		lands, covered      bool
		want                string
	}{
		{"covered by another view", "", "f.focus()", false, true, "abc"},
		{"the click is hidden", "", "f.focus()", false, false, "abcNEW"},
		{"read-only", "readonly", "", true, false, "abc"},
		{"read-only until it has the focus", "readonly", "f.onfocus = () => setTimeout(() => { f.readOnly = false }, 300)", true, false, "abcNEW"},
	} {
		b.show(`<input id=f value=abc ` + c.attrs + `>`)
		b.evaluate(`const f = document.getElementById('f'); ` + c.script)
		landed, back := func() {}, func() {}
		if c.lands {
			landed = b.clicksInPage(0)
		} else {
			b.client.clickFunc = func(int, int) error { return nil }
		}
		if c.covered {
			back = b.loseFocus()
		}
		b.client.sendKeyActionsFunc = func(text string) error {
			b.input("insertText", map[string]any{"text": text})
			return nil
		}
		res := b.d.Execute(&flow.InputTextStep{Selector: flow.Selector{ID: "f"}, Text: "NEW", BaseStep: within(5000)})
		landed()
		back()
		got := b.evaluate(`return document.getElementById('f').value`)
		if got != c.want || res.Success != (c.want != "abc") || (!res.Success && !strings.Contains(res.Error.Error(), "did not take focus")) {
			t.Errorf("%s: %v, the value is %q", c.name, res.Error, got)
		}
	}
}

// Behind an open modal dialog nothing can be pressed, and nothing is read.
func testPageModal(t *testing.T, b *pageBench) {
	b.client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) { return webViewShown(selector) }
	const page = `<button id=behind>Delete</button><p>Behind</p>
		<div style="overflow:hidden;height:1px;transform:scale(1)"><dialog id=one aria-label=First><p>One</p><button id=sure>Delete</button></dialog></div>
		<dialog id=two><p>Two</p></dialog><div id=host></div>`
	open := func(script string) []string {
		t.Helper()
		b.show(page)
		b.evaluate(`document.getElementById('host').attachShadow({mode: 'open'}).innerHTML = '<dialog><slot></slot></dialog>'
			document.getElementById('host').innerHTML = '<p>Slotted</p>'
			const [one, two, three] = [document.getElementById('one'), document.getElementById('two'), document.getElementById('host').shadowRoot.firstChild]
			` + script)
		return lines(b.read())
	}
	first := []string{"View||First||one", "View|One", "Button|Delete|||sure|cf"}
	for _, c := range []struct {
		name, script string
		want         []string
	}{
		{"a modal", `one.showModal()`, first},
		{"the one on top", `two.showModal(); one.showModal()`, first},
		{"the one on top, later in the page", `one.showModal(); two.showModal()`, []string{"View|Two", "View||||two|f"}},
		{"one in a shadow root", `one.showModal(); three.showModal()`, []string{"View|Slotted"}},
		{"one that taps go through", `one.style.pointerEvents = 'none'; one.showModal(); document.body.style.pointerEvents = 'none'`, first},
		{"one that is not modal", `two.show()`, []string{"Button|Delete|||behind|c", "View|Behind", "View|Two", "View||||two|f"}},
	} {
		if got := open(c.script); !slices.Equal(got, c.want) {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
	b.evaluate(`document.body.style.pointerEvents = ''`)

	open(`one.showModal()`)
	if got := b.tapped(flow.Selector{Text: "Delete"}, `hit.closest('[id]').id`); got != "sure" {
		t.Errorf("the tap is on %q", got)
	}
	if !b.isNotVisible(flow.Selector{Text: "Behind"}) {
		t.Error("text behind the modal counts as visible")
	}
	b.evaluate(`document.getElementById('one').close()`)
	if b.isNotVisible(flow.Selector{Text: "Behind"}) {
		t.Error("the page is not read once the modal is closed")
	}
}

// What the page's own scripts make throw is left out, and only that.
func testPageThrows(t *testing.T, b *pageBench) {
	const rest = `<p>before</p><div><p>beside</p>%s</div><p>after</p>`
	for name, broken := range map[string]string{
		"a block":              `<div id=odd><p>odd</p></div>`,
		"inline":               `<span id=odd>odd</span>`,
		"in a control":         `<a href="#" id=link><span id=odd>odd</span>link</a>`,
		"in a paragraph":       `<p>text <b id=odd>odd</b></p>`,
		"a control in another": `<a href="#"><button id=odd>odd</button></a>`,
	} {
		for _, property := range []string{"localName", "getBoundingClientRect", "getAttribute", "getClientRects", "hasAttribute"} {
			b.show(fmt.Sprintf(rest, broken))
			b.evaluate(`Object.defineProperty(document.getElementById('odd'), '` + property + `', {get() { throw new Error('mine') }})`)
			page := b.read()
			got := strings.Join(lines(page), " ")
			for _, want := range []string{"before", "beside", "after"} {
				if !strings.Contains(got, want) {
					t.Errorf("%s without its %s: %q is missing in %q", name, property, want, got)
				}
			}
			if !page.Partial && !strings.Contains(got, "odd") {
				t.Errorf("%s without its %s: nothing says that it is left out: %q", name, property, got)
			}
		}
	}
}

func testPageCost(t *testing.T, b *pageBench) {
	// 50,000 nodes above the 30 rows in view, which come last.
	b.show(`<div id=long></div>`)
	b.evaluate(`
		let html = ''
		for (let i = 0; i < 12500; i++) html += '<div style="height:20px"><span>Row <b>' + i + '</b></span></div>'
		document.getElementById('long').innerHTML = html
		document.documentElement.scrollTop = 1e9
		await new Promise(r => requestAnimationFrame(r))`)
	page := b.read()
	t.Logf("%d nodes visited, %d elements in %.0f ms", page.Visited, len(page.Elements), page.Ms)
	if page.Partial || page.Ms > 1000 {
		t.Errorf("partial %t after %.0f ms", page.Partial, page.Ms)
	}
	got := lines(page)
	for i := 12500 - 24; i < 12500; i++ {
		if !slices.Contains(got, fmt.Sprintf("View|Row %d", i)) {
			t.Fatalf("row %d is missing from %q", i, got)
		}
	}

	// Sections the page skips while they are out of view: nothing inside one
	// is asked for its box or style, which would lay it out.
	for _, style := range []string{"content-visibility:auto;contain-intrinsic-size:auto 500px", "contain:strict;height:500px"} {
		b.show(`<div id=long></div>`)
		b.evaluate(`
			let html = ''
			for (let s = 0; s < 500; s++) {
				html += '<section style="` + style + `">'
				for (let i = 0; i < 50; i++) html += '<div style="height:10px" data-section="' + s + '"><span data-section="' + s + '">Row ' + s + '-' + i + '</span></div>'
				html += '</section>'
			}
			document.getElementById('long').innerHTML = html
			document.documentElement.scrollTop = 250 * 500
			await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
			const asked = window.asked = new Set()
			const count = el => { if (el.dataset?.section) asked.add(Number(el.dataset.section)) }
			window.undo = []
			for (const name of ['getBoundingClientRect', 'getClientRects']) {
				const real = Element.prototype[name]
				Element.prototype[name] = function () { count(this); return real.call(this) }
				window.undo.push(() => { Element.prototype[name] = real })
			}
			const style = window.getComputedStyle
			window.getComputedStyle = el => { count(el); return style(el) }
			window.undo.push(() => { window.getComputedStyle = style })`)
		page := b.read()
		var asked []int
		b.answer(`window.undo.forEach(f => f()); return [...window.asked].sort((a, b) => a - b)`, &asked)
		t.Logf("%s: %d nodes visited, %d elements in %.0f ms", style, page.Visited, len(page.Elements), page.Ms)
		if len(asked) == 0 || asked[0] != 250 || asked[len(asked)-1] > 252 {
			t.Errorf("%s: sections %v were measured", style, asked)
		}
		if got := lines(page); !slices.Contains(got, "View|Row 250-0") || !slices.Contains(got, "View|Row 250-40") || page.Partial {
			t.Errorf("%s: partial %t, %q", style, page.Partial, got)
		}
	}
}

// Raw text beside blocks: a run's cost does not grow with its place.
func testPageCostOfRuns(t *testing.T, b *pageBench) {
	took := func(rows int) float64 {
		b.show(`<div id=log></div>`)
		b.evaluate(fmt.Sprintf(`document.getElementById('log').innerHTML = 'text<div>block</div>'.repeat(%d); await new Promise(r => requestAnimationFrame(r))`, rows))
		b.read()
		best := math.Inf(1)
		for range 3 {
			page := b.read()
			best = min(best, page.Ms)
			if got := lines(page); page.Partial || !slices.Contains(got, "TextView|text") || !slices.Contains(got, "View|block") {
				t.Fatalf("%d rows: partial %t, %q", rows, page.Partial, got)
			}
		}
		return best
	}
	few, many := took(1000), took(8000)
	t.Logf("1,000 runs in %.1f ms, 8,000 in %.1f ms", few, many)
	// Eight times the runs: 64 times the work when each walks its siblings.
	if many > 25*max(few, 2) {
		t.Errorf("1,000 runs take %.1f ms and 8,000 take %.1f ms", few, many)
	}
}

// Sections Chrome has not laid out, with no size to go by: they are left as
// they are, also when they are all an element with an id has in it.
func testPageCostOfSkipped(t *testing.T, b *pageBench) {
	const asks = `
		window.asked = 0
		window.undo = []
		const count = el => { if (el.dataset?.inside) window.asked++ }
		for (const name of ['getBoundingClientRect', 'getClientRects']) {
			const real = Element.prototype[name]
			Element.prototype[name] = function () { count(this); return real.call(this) }
			window.undo.push(() => { Element.prototype[name] = real })
		}
		const style = window.getComputedStyle
		window.getComputedStyle = el => { count(el); return style(el) }
		window.undo.push(() => { window.getComputedStyle = style })`
	const rows = `'<div data-inside=1><a href="#" data-inside=1>Row</a></div>'.repeat(50)`
	for _, c := range []struct {
		name, html, section string
		want                []string
	}{
		{"auto, below tall content", `<div style="height:4000px">Tall</div><div id=sections></div>`, `<section style="content-visibility:auto">`, []string{"View|Tall"}},
		{"hidden", `<div id=sections></div>`, `<section style="content-visibility:hidden">`, []string{}},
		{"hidden with a height", `<div id=sections></div>`, `<section id=s style="content-visibility:hidden;height:1px">`, []string{"View||||s", "View||||sections"}},
		{"hidden until found", `<div id=sections></div>`, `<section hidden=until-found>`, []string{}},
		{"hidden in a control", `<div role=treeitem><span>Item</span><div id=sections></div></div>`, `<div style="content-visibility:hidden">`, []string{"View|Item||||c"}},
		{"a hidden control", `<div role=treeitem id=sections style="height:20px"></div>`, `<div style="content-visibility:hidden">`, []string{"View||||sections|c"}},
		{"not displayed in a control", `<div role=treeitem><span>Item</span><div id=sections style="display:none"></div></div>`, `<section>`, []string{"View|Item||||c"}},
	} {
		b.show(c.html)
		b.evaluate(`
			document.getElementById('sections').innerHTML = ('` + c.section + `' + ` + rows + ` + '</section>').repeat(100)
			await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))` + asks)
		page := b.read()
		var asked int
		b.answer(`window.undo.forEach(f => f()); return window.asked`, &asked)
		if asked > 0 {
			t.Errorf("%s: %d questions about what is in the sections", c.name, asked)
		}
		got := slices.Compact(lines(page))
		if !slices.Equal(got, c.want) || page.Partial {
			t.Errorf("%s: partial %t, %q, want %q", c.name, page.Partial, got, c.want)
		}
	}

	// Sections out of view in an element whose text is gathered, in the page
	// and in a frame as high as its content.
	const inPage, inFrame = `document.getElementById('sections')`, `document.getElementById('frame').contentDocument.getElementById('sections')`
	for _, c := range []struct{ name, html, sections, display, link string }{
		{"tiles in a block", `<div id=sections></div>`, inPage, "inline-block", ` href="#"`},
		{"in an editor", `<div contenteditable id=sections></div>`, inPage, "block", ""},
		{"in a control", `<div role=treeitem id=sections></div>`, inPage, "block", ""},
		{"in a frame", `<iframe id=frame style="width:100%;height:60000px;border:0" srcdoc="<div role=treeitem id=sections></div>"></iframe>`, inFrame, "block", ""},
	} {
		b.show(c.html)
		b.evaluate(`
			while (` + strings.Replace(c.sections, ".getElementById('sections')", "?.getElementById('sections')", 1) + ` == null) await new Promise(r => setTimeout(r, 20))
			let html = ''
			for (let i = 0; i < 200; i++) {
				const mark = i < 10 ? '' : ' data-inside=1'
				html += '<span style="display:` + c.display + `;width:100%;height:300px;content-visibility:auto">' + ('<a` + c.link + `' + mark + '>Row</a> ').repeat(20) + '</span>'
			}
			` + c.sections + `.innerHTML = html
			await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))` + asks)
		page := b.read()
		var asked int
		b.answer(`window.undo.forEach(f => f()); return window.asked`, &asked)
		if got := strings.Join(lines(page), " "); asked > 0 || page.Partial || !strings.Contains(got, "|Row") {
			t.Errorf("%s: %d questions about what is out of view, partial %t, %.200q", c.name, asked, page.Partial, got)
		}
	}

	// 2,000 collapsed sections in a wrapper with an id.
	b.show(`<div id=wrapper></div>`)
	b.evaluate(`
		document.getElementById('wrapper').innerHTML = ('<section style="content-visibility:hidden">' + ` + rows + ` + '</section>').repeat(2000)
		await new Promise(r => requestAnimationFrame(r))`)
	if page := b.read(); page.Partial || page.Ms > 300 {
		t.Errorf("a wrapper of skipped sections: partial %t after %.0f ms", page.Partial, page.Ms)
	}
}

func testPageLimits(t *testing.T, b *pageBench) {
	defer func() { b.d.webPages.limits = defaultReadLimits }()
	set := func(change func(*readLimits)) {
		b.d.webPages.limits = defaultReadLimits
		change(&b.d.webPages.limits)
	}
	b.show(`<p>aaaa</p><p>bbbb</p><p>cccc</p><input placeholder=dddd>`)
	for _, c := range []struct {
		name   string
		change func(*readLimits)
		want   []string
	}{
		{"elements", func(l *readLimits) { l.Elements = 2 }, []string{"View|aaaa", "View|bbbb"}},
		{"text of one", func(l *readLimits) { l.Text = 3 }, []string{"View|aaa", "View|bbb", "View|ccc", "EditText|||ddd||c"}},
		{"text of all", func(l *readLimits) { l.Total = 6 }, []string{"View|aaaa", "View|bb", "View", "EditText|||||c"}},
	} {
		set(c.change)
		page := b.read()
		if got := lines(page); !page.Partial || !slices.Equal(got, c.want) {
			t.Errorf("%s: partial %t, %q, want %q", c.name, page.Partial, got, c.want)
		}
	}

	// A text of several megabytes.
	set(func(*readLimits) {})
	b.show(`<pre id=log style="height:200px;overflow:hidden;margin:0"></pre><p>after</p>`)
	b.evaluate(`document.getElementById('log').textContent = 'line of a log\n'.repeat(300000)`)
	page := b.read()
	if n := len([]rune(page.Elements[0].Text)); !page.Partial || n > defaultReadLimits.Text || n < defaultReadLimits.Text/2 {
		t.Errorf("a long text: partial %t, %d characters", page.Partial, n)
	}

	// The walk's own time limit, and what it has by then.
	b.show(`<p>first</p>` + strings.Repeat(`<p>row</p>`, 2000))
	b.evaluate(`
		window.steps = 0
		window.real = Element.prototype.getBoundingClientRect
		Element.prototype.getBoundingClientRect = function () {
			window.steps++
			for (const until = performance.now() + 2; performance.now() < until; );
			return window.real.call(this)
		}`)
	defer b.evaluate(`Element.prototype.getBoundingClientRect = window.real`)
	set(func(l *readLimits) { l.Ms = 50 })
	page = b.read()
	if !page.Partial || !slices.Contains(lines(page), "View|first") || page.Visited > 1000 {
		t.Errorf("a slow walk: partial %t, %d visited, %d elements", page.Partial, page.Visited, len(page.Elements))
	}

	// A walk its caller has left ends by itself: the page's counter stops.
	set(func(l *readLimits) { l.Ms = 60_000 })
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(300*time.Millisecond, cancel)
	if read := b.d.webPages.readPages(ctx, []pageView{b.view}, true); read.cancelled == nil {
		t.Errorf("the read did not end with its caller: %+v", read.unread)
	}
	time.Sleep(pagesReadLimit)
	var before, after int
	b.answer(`return window.steps`, &before)
	b.answer(`await new Promise(r => setTimeout(r, 200)); return window.steps`, &after)
	if before == 0 || before != after {
		t.Errorf("the walk goes on: %d steps, then %d", before, after)
	}
	b.evaluate(`document.body.innerHTML = '<p>next</p>'`)
	if got := lines(b.read()); !slices.Equal(got, []string{"View|next"}) {
		t.Errorf("the next read: %q", got)
	}
}
