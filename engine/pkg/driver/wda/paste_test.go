package wda

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// menuNode is a node of a recorded `mason device <id> get hierarchy` tree.
type menuNode struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	Text   string `json:"text"`
	Bounds struct {
		X, Y, Width, Height int
	} `json:"bounds"`
	Children []*menuNode `json:"children"`
}

// The recorded fixtures: Safari with a focused field and its edit menu open
// after a tap on it. menuFixture is an iPhone on iOS 26.6.1, English, its
// textarea "Clip field"; menuFixtureDE an iOS 26.5 simulator in German, the
// one-line "Address field" with the page's own "Paste" button beside it,
// the menu's "Einsetzen" item and the keyboard.
const (
	menuFixture   = "testdata/ios26-edit-menu.json"
	menuFixtureDE = "testdata/ios26-edit-menu-de.json"
)

// loadMenuFixture reads a recorded fixture and returns its nodes in
// document order.
func loadMenuFixture(t *testing.T, file string) []*menuNode {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var root menuNode
	if err := json.Unmarshal(data, &root); err != nil {
		t.Fatal(err)
	}
	var nodes []*menuNode
	var walk func(n *menuNode)
	walk = func(n *menuNode) {
		nodes = append(nodes, n)
		for _, c := range n.Children {
			walk(c)
		}
	}
	walk(&root)
	return nodes
}

// hasIcon reports whether n holds an image with the identifier name.
func hasIcon(n *menuNode, name string) bool {
	for _, c := range n.Children {
		if (c.Type == "Image" && c.ID == name) || hasIcon(c, name) {
			return true
		}
	}
	return false
}

// fakePasteWDA is a WebDriverAgent whose screen is a recorded fixture: the
// focused field is the fixture's fieldText of fieldType, and its edit menu
// (the fixture's menu items) shows after the gesture menuOn names: "tap"
// (the first tap), "secondTap", "longPress", or "" for never. A class
// chain query answers the nodes it selects by their recorded type, label
// and icons; menu items only while the menu shows. The screen is the
// fixture's root.
type fakePasteWDA struct {
	t         *testing.T
	nodes     []*menuNode
	fieldText string
	fieldType string
	menuOn    string
	// typeName, when set, is the field's element type WDA answers in
	// place of the recorded one.
	typeName string
	// noPaste leaves the Paste item out of the menu (an empty pasteboard).
	noPaste bool

	mu         sync.Mutex
	calls      []string
	menuShown  bool
	taps       int
	noFocus    bool
	front      string
	pasteboard []byte
	value      string
	failPath   string
	// frontLag is how many front lookups after an app other than the
	// runner is activated still name the runner (-1: always).
	frontLag int
	lagLeft  int
	// frontFails is how many front lookups fail before one answers.
	frontFails int
	// charWidth, when set, makes the field hold value on one line, each
	// character charWidth points wide from 8 points inside its left edge
	// (its right edge when rtl): a tap or long press puts the caret at the
	// character boundary nearest the gesture (the end when past the text),
	// and Paste inserts there. Unset, Paste replaces the value.
	charWidth float64
	rtl       bool
	caret     int
	// buttons are the bounds (x, y, w, h) of buttons inside the field (a
	// clear or dictation button); a gesture inside one, widened to 44
	// points, is recorded as "hit button" and leaves the caret.
	buttons [][4]int
}

// hitsButton reports whether a gesture at x, y lands on one of the field's
// buttons, widened to iOS's 44-point target.
func (f *fakePasteWDA) hitsButton(x, y float64) bool {
	for _, b := range f.buttons {
		cx, cy := float64(b[0])+float64(b[2])/2, float64(b[1])+float64(b[3])/2
		if math.Abs(x-cx) <= 22 && math.Abs(y-cy) <= 22 {
			return true
		}
	}
	return false
}

// placeCaret moves the modelled caret to where a gesture at x lands.
func (f *fakePasteWDA) placeCaret(x float64, field *menuNode) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.charWidth == 0 {
		return
	}
	n := len([]rune(f.value))
	from := x - float64(field.Bounds.X) - 8
	if f.rtl {
		from = float64(field.Bounds.X+field.Bounds.Width) - 8 - x
	}
	f.caret = max(0, min(n, int(math.Round(from/f.charWidth))))
}

func newFakePasteWDA(t *testing.T, menuOn string) *fakePasteWDA {
	return newFakePasteWDAOn(t, menuFixture, "Clip field", "TextView", menuOn)
}

func newFakePasteWDAOn(t *testing.T, file, fieldText, fieldType, menuOn string) *fakePasteWDA {
	return &fakePasteWDA{t: t, nodes: loadMenuFixture(t, file), fieldText: fieldText, fieldType: fieldType,
		menuOn: menuOn, front: "com.apple.mobilesafari"}
}

func (f *fakePasteWDA) record(call string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
}

// called returns the calls made so far, joined by " → ".
func (f *fakePasteWDA) called() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.calls, " → ")
}

// isPasteItem reports whether n is the edit menu's Paste item, which
// pasteItemChains select: a menu item with the paste icon or the English
// label.
func isPasteItem(n *menuNode) bool {
	return n.Type == "MenuItem" && (hasIcon(n, "doc.on.clipboard") || n.Text == "Paste")
}

func (f *fakePasteWDA) node(text, typ string) (int, *menuNode) {
	for i, n := range f.nodes {
		if n.Text == text && n.Type == typ {
			return i, n
		}
	}
	f.t.Fatalf("fixture has no %s %q", typ, text)
	return 0, nil
}

// chainSelects is the fake's reading of the class chains pasteText sends:
// the nodes each selects, and its name in the call log.
func (f *fakePasteWDA) chainSelects(chain string) (func(n *menuNode) bool, string) {
	f.mu.Lock()
	shown := f.menuShown
	f.mu.Unlock()
	menu := func(n *menuNode) bool {
		return shown && n.Type == "MenuItem" && !(f.noPaste && isPasteItem(n))
	}
	switch chain {
	case keyboardChain:
		return func(n *menuNode) bool { return n.Type == "Keyboard" }, "keyboard"
	case pasteItemChains[0]:
		return func(n *menuNode) bool { return menu(n) && hasIcon(n, "doc.on.clipboard") }, "find icon"
	case pasteItemChains[1]:
		return func(n *menuNode) bool { return menu(n) && n.Text == "Paste" }, "find label"
	case menuItemChain:
		return menu, "menu items"
	}
	f.t.Errorf("unexpected class chain %q", chain)
	return func(*menuNode) bool { return false }, "?"
}

// gesture records a tap or long press at x, y and applies it: a button hit
// leaves everything, else the caret moves and the menu shows when this
// gesture is the one menuOn names.
func (f *fakePasteWDA) gesture(kind string, x, y float64, field *menuNode) {
	if f.hitsButton(x, y) {
		f.record("hit button")
		return
	}
	f.placeCaret(x, field)
	f.mu.Lock()
	defer f.mu.Unlock()
	if kind == "tap" {
		f.taps++
	}
	f.menuShown = f.menuShown || (f.menuOn == "tap" && kind == "tap") ||
		(f.menuOn == "secondTap" && kind == "tap" && f.taps >= 2) || (f.menuOn == "longPress" && kind == "longPress")
}

func (f *fakePasteWDA) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/session/s1")
	var body map[string]interface{}
	_ = json.NewDecoder(r.Body).Decode(&body)
	if f.failPath != "" && path == f.failPath {
		f.record("fail " + path)
		jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"error": "unknown error", "message": "injected failure"}})
		return
	}
	fieldIndex, field := f.node(f.fieldText, f.fieldType)
	var nodeIndex int
	_, nodeErr := fmt.Sscanf(path, "/element/node-%d/", &nodeIndex)
	switch {
	case path == "/element/active":
		f.record("active")
		if f.noFocus {
			jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"error": "no such element", "message": "No active element"}})
			return
		}
		jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"ELEMENT": fmt.Sprintf("node-%d", fieldIndex)}})
	case path == "/window/size":
		f.record("size")
		b := f.nodes[0].Bounds
		jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"width": b.Width, "height": b.Height}})
	case nodeErr == nil && strings.HasSuffix(path, "/rect"):
		n := f.nodes[nodeIndex]
		if nodeIndex == fieldIndex {
			f.record("rect")
		} else {
			f.record("rect " + n.Type)
		}
		b := n.Bounds
		jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"x": b.X, "y": b.Y, "width": b.Width, "height": b.Height}})
	case path == fmt.Sprintf("/element/node-%d/name", fieldIndex):
		typ := f.typeName
		if typ == "" {
			typ = field.Type
		}
		f.record("type " + typ)
		jsonResponse(w, map[string]interface{}{"value": "XCUIElementType" + typ})
	case path == fmt.Sprintf("/element/node-%d/elements", fieldIndex):
		if body["using"] != "predicate string" || body["value"] != pasteButtonsPredicate {
			f.t.Errorf("find in field %v %v", body["using"], body["value"])
		}
		found := []interface{}{}
		for i := range f.buttons {
			found = append(found, map[string]interface{}{"ELEMENT": fmt.Sprintf("btn-%d", i)})
		}
		f.record(fmt.Sprintf("buttons (%d)", len(found)))
		jsonResponse(w, map[string]interface{}{"value": found})
	case strings.HasPrefix(path, "/element/btn-") && strings.HasSuffix(path, "/rect"):
		var i int
		_, _ = fmt.Sscanf(path, "/element/btn-%d/rect", &i)
		f.record(fmt.Sprintf("rect btn-%d", i))
		b := f.buttons[i]
		jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"x": b[0], "y": b[1], "width": b[2], "height": b[3]}})
	case path == "/wda/tap":
		f.record(fmt.Sprintf("tap %v,%v", body["x"], body["y"]))
		f.gesture("tap", body["x"].(float64), body["y"].(float64), field)
		jsonResponse(w, map[string]interface{}{"value": nil})
	case path == "/wda/touchAndHold":
		f.record(fmt.Sprintf("longPress %v,%v %vs", body["x"], body["y"], body["duration"]))
		f.gesture("longPress", body["x"].(float64), body["y"].(float64), field)
		jsonResponse(w, map[string]interface{}{"value": nil})
	case path == "/elements":
		if body["using"] != "class chain" {
			f.t.Errorf("find %v %v", body["using"], body["value"])
		}
		sel, name := f.chainSelects(fmt.Sprint(body["value"]))
		found := []interface{}{}
		for i, n := range f.nodes {
			if sel(n) {
				found = append(found, map[string]interface{}{"ELEMENT": fmt.Sprintf("node-%d", i)})
			}
		}
		f.record(fmt.Sprintf("%s (%d)", name, len(found)))
		jsonResponse(w, map[string]interface{}{"value": found})
	case nodeErr == nil && strings.HasSuffix(path, "/click"):
		n := f.nodes[nodeIndex]
		f.record(fmt.Sprintf("click %s %q", n.Type, n.Text))
		f.mu.Lock()
		if f.charWidth == 0 {
			f.value = string(f.pasteboard)
		} else {
			r := []rune(f.value)
			f.value = string(r[:f.caret]) + string(f.pasteboard) + string(r[f.caret:])
		}
		f.menuShown = false
		f.mu.Unlock()
		jsonResponse(w, map[string]interface{}{"value": nil})
	case path == fmt.Sprintf("/element/node-%d/attribute/value", fieldIndex):
		f.record("value")
		f.mu.Lock()
		v := f.value
		f.mu.Unlock()
		jsonResponse(w, map[string]interface{}{"value": v})
	case path == "/wda/activeAppInfo":
		f.record("front?")
		f.mu.Lock()
		if f.frontFails > 0 {
			f.frontFails--
			f.mu.Unlock()
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		front := f.front
		if f.lagLeft != 0 {
			front = "runner"
			if f.lagLeft > 0 {
				f.lagLeft--
			}
		}
		f.mu.Unlock()
		jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"bundleId": front}})
	case path == "/wda/apps/activate":
		f.record(fmt.Sprintf("activate %v", body["bundleId"]))
		f.mu.Lock()
		f.front = fmt.Sprint(body["bundleId"])
		if !strings.HasSuffix(f.front, ".xctrunner") {
			f.lagLeft = f.frontLag
		}
		f.mu.Unlock()
		jsonResponse(w, map[string]interface{}{"value": nil})
	case path == "/orientation":
		jsonResponse(w, map[string]interface{}{"value": "PORTRAIT"})
	case path == "/wda/pressButton":
		f.record(fmt.Sprintf("press %v", body["name"]))
		jsonResponse(w, map[string]interface{}{"value": nil})
	case path == "/wda/setPasteboard":
		data, err := base64.StdEncoding.DecodeString(fmt.Sprint(body["content"]))
		if err != nil || body["contentType"] != "plaintext" {
			f.t.Errorf("setPasteboard body %v", body)
		}
		f.record("setPasteboard")
		f.mu.Lock()
		f.pasteboard = data
		f.mu.Unlock()
		jsonResponse(w, map[string]interface{}{"value": nil})
	default:
		f.t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		jsonResponse(w, map[string]interface{}{"value": nil})
	}
}

// pasteDriver is a WDA driver on f, with pasteText's waits shortened.
func pasteDriver(t *testing.T, f *fakePasteWDA, simulator bool) *Driver {
	t.Helper()
	server := httptest.NewServer(f)
	t.Cleanup(server.Close)
	first, wait, poll := pasteFirstWait, pasteMenuWait, pastePoll
	pasteFirstWait, pasteMenuWait, pastePoll = 100*time.Millisecond, 150*time.Millisecond, 20*time.Millisecond
	t.Cleanup(func() { pasteFirstWait, pasteMenuWait, pastePoll = first, wait, poll })
	client := &Client{baseURL: server.URL, httpClient: http.DefaultClient, sessionID: "s1"}
	return NewDriver(client, &core.PlatformInfo{Platform: "ios", IsSimulator: simulator}, "00000000-FAKE-UDID")
}

// TestPasteTextTapsTheEditMenusPaste: with the recorded iOS 26 menu, the
// field's right end is tapped (pastePoint), the menu's Paste item is found
// by its icon and tapped, and Data is the field's value. A text view is not
// searched for buttons.
func TestPasteTextTapsTheEditMenusPaste(t *testing.T) {
	f := newFakePasteWDA(t, "tap")
	f.pasteboard = []byte("café")
	d := pasteDriver(t, f, false)
	result := d.Execute(&flow.PasteTextStep{})
	if !result.Success {
		t.Fatalf("pasteText failed: %s (%v)", result.Message, result.Error)
	}
	if result.Message != "Pasted the device pasteboard" {
		t.Errorf("message = %q", result.Message)
	}
	if result.Data != "café" {
		t.Errorf("Data = %q, want the decomposed accent", result.Data)
	}
	// Clip field's bounds in the fixture: x 22, y 123, 368 x 135; the tap is
	// 44 inside its right edge and 22 above its bottom.
	want := `active → rect → size → keyboard (0) → type TextView → tap 346,236 → find icon (1) → click MenuItem "Paste" → value`
	if got := f.called(); got != want {
		t.Errorf("calls:\n got %s\nwant %s", got, want)
	}
}

// TestPasteTextIgnoresTheAppsOwnPasteButton: the German recording, a page
// with its own "Paste" button beside the focused field and the menu's
// "Einsetzen" item. While no menu shows (until the long press), nothing is
// found, so the page's button is never tapped; then the menu item is found
// by its icon and tapped.
func TestPasteTextIgnoresTheAppsOwnPasteButton(t *testing.T) {
	f := newFakePasteWDAOn(t, menuFixtureDE, "Address field", "TextField", "longPress")
	f.node("Paste", "Button") // the page's own button is in the recording
	f.pasteboard = []byte("x")
	result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
	if !result.Success || result.Data != "x" {
		t.Fatalf("pasteText = %v %q %v", result.Success, result.Message, result.Data)
	}
	got := f.called()
	// Address field: x 24, y 135, 247 x 44, above the keyboard (top 561).
	if want := `active → rect → size → keyboard (1) → rect Keyboard → type TextField → buttons (0) → tap 227,157 → find icon (0) → find label (0)`; !strings.HasPrefix(got, want) {
		t.Errorf("calls:\n got %s\nwant %s …", got, want)
	}
	if !strings.HasSuffix(got, `longPress 227,157 1s → find icon (1) → click MenuItem "Einsetzen" → value`) || strings.Contains(got, "click Button") {
		t.Errorf("calls: %s", got)
	}
}

// TestPasteTextAppendsToAFieldThatHoldsText: a field holding "hello world"
// with the caret at its end, wide enough that its text reaches past the
// field's centre but not to the tap point: the gestures land past the text,
// so the caret stays at the end and "!" is appended ("hello world!"), where
// a tap at the centre would have put it inside the text ("hello wo!rld").
func TestPasteTextAppendsToAFieldThatHoldsText(t *testing.T) {
	for _, menuOn := range []string{"tap", "secondTap", "longPress"} {
		t.Run(menuOn, func(t *testing.T) {
			f := newFakePasteWDA(t, menuOn)
			f.pasteboard = []byte("!")
			f.value, f.charWidth = "hello world", 20
			f.caret = len(f.value)
			_, field := f.node("Clip field", "TextView")
			// The text's right edge is past the field's centre.
			if end, centre := float64(field.Bounds.X)+8+11*f.charWidth, float64(field.Bounds.X)+float64(field.Bounds.Width)/2; end <= centre {
				t.Fatalf("text ends at %v, not past the centre %v", end, centre)
			}
			result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
			if !result.Success || result.Data != "hello world!" {
				t.Fatalf("pasteText = %v %q %v, want Data \"hello world!\"", result.Success, result.Message, result.Data)
			}
			if got := f.called(); !strings.Contains(got, "tap 346,236") ||
				(menuOn == "longPress" && !strings.Contains(got, "longPress 346,236 1s")) {
				t.Errorf("calls: %s", got)
			}
		})
	}
}

// TestPasteTextLandsWhereTheTapLeavesTheCaret locks the limits the step's
// doc states: the paste goes where the tap leaves the caret, which is
// inside the text when the text reaches the tap point: a long one-line
// value, a narrow field whose button pulls the tap to its leading edge
// (the paste is prepended), and a right-to-left value, which starts at the
// right edge.
func TestPasteTextLandsWhereTheTapLeavesTheCaret(t *testing.T) {
	for _, tc := range []struct {
		name      string
		w         int
		typeName  string
		buttons   [][4]int
		value     string
		charWidth float64
		rtl       bool
		tap       string
		want      string
	}{
		{"long value", 299, "", nil, "hello wonderful world", 14, false, "tap 272,508", "hello wonderful wo!rld"},
		{"narrow field with a button", 60, "SearchField", [][4]int{{40, 497, 20, 21}}, "hello", 10, false, "tap 25,508", "!hello"},
		{"right to left", 299, "", nil, "שלום עולם יפה", 10, true, "tap 272,508", "שלום!" + " עולם יפה"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakePasteWDA(t, "tap")
			i, field := f.node("Clip field", "TextView")
			f.nodes[i] = &menuNode{Type: field.Type, Text: field.Text}
			f.nodes[i].Bounds.X, f.nodes[i].Bounds.Y, f.nodes[i].Bounds.Width, f.nodes[i].Bounds.Height = 17, 489, tc.w, 38
			f.typeName, f.buttons, f.rtl = tc.typeName, tc.buttons, tc.rtl
			f.pasteboard = []byte("!")
			f.value, f.charWidth = tc.value, tc.charWidth
			f.caret = len([]rune(f.value))
			result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
			if !result.Success || result.Data != tc.want {
				t.Fatalf("pasteText = %v %q %q, want Data %q", result.Success, result.Message, result.Data, tc.want)
			}
			if got := f.called(); !strings.Contains(got, tc.tap+" → find icon (1)") {
				t.Errorf("calls: %s", got)
			}
		})
	}
}

// TestPasteTextStaysClearOfTheFieldsButtons: a one-line search field
// holding "hello world" (each character 10 points wide) with a clear
// button inside its trailing end, 21 x 21 at x 281 of a field at x 17 299
// wide (Settings' search field): the gestures land 30 left of the button's
// centre, outside its 44-point target and past the text, and "!" is
// appended.
func TestPasteTextStaysClearOfTheFieldsButtons(t *testing.T) {
	f := newFakePasteWDA(t, "tap")
	i, field := f.node("Clip field", "TextView")
	f.nodes[i] = &menuNode{Type: field.Type, Text: field.Text}
	f.nodes[i].Bounds.X, f.nodes[i].Bounds.Y, f.nodes[i].Bounds.Width, f.nodes[i].Bounds.Height = 17, 489, 299, 38
	f.typeName = "SearchField"
	f.buttons = [][4]int{{281, 497, 21, 21}}
	f.pasteboard = []byte("!")
	f.value, f.charWidth = "hello world", 10
	f.caret = len(f.value)
	result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
	if !result.Success || result.Data != "hello world!" {
		t.Fatalf("pasteText = %v %q %v, want Data \"hello world!\"", result.Success, result.Message, result.Data)
	}
	if got, want := f.called(), `active → rect → size → keyboard (0) → type SearchField → buttons (1) → rect btn-0 → tap 261.5,508 → find icon (1)`; !strings.HasPrefix(got, want) {
		t.Errorf("calls:\n got %s\nwant %s …", got, want)
	}
}

// TestPasteTextReadsAtMostThreeButtons: a one-line field with five buttons
// has three of their bounds read.
func TestPasteTextReadsAtMostThreeButtons(t *testing.T) {
	f := newFakePasteWDA(t, "tap")
	f.typeName = "TextField"
	f.buttons = [][4]int{{30, 130, 10, 10}, {50, 130, 10, 10}, {70, 130, 10, 10}, {90, 130, 10, 10}, {110, 130, 10, 10}}
	if result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{}); !result.Success {
		t.Fatalf("pasteText = %q", result.Message)
	}
	if got := f.called(); !strings.Contains(got, "buttons (5) → rect btn-0 → rect btn-1 → rect btn-2 → tap") {
		t.Errorf("calls: %s", got)
	}
}

// TestPasteTextStaysAboveTheKeyboard: a tall text view whose frame runs
// under the keyboard (top 561) is tapped 22 points above the keyboard, not
// above its own bottom; one wholly under the keyboard is not tapped.
func TestPasteTextStaysAboveTheKeyboard(t *testing.T) {
	setup := func(y, h int) *fakePasteWDA {
		f := newFakePasteWDA(t, "tap")
		i, field := f.node("Clip field", "TextView")
		f.nodes[i] = &menuNode{Type: field.Type, Text: field.Text}
		f.nodes[i].Bounds.X, f.nodes[i].Bounds.Y, f.nodes[i].Bounds.Width, f.nodes[i].Bounds.Height = 22, y, 368, h
		kb := &menuNode{Type: "Keyboard"}
		kb.Bounds.Y, kb.Bounds.Width, kb.Bounds.Height = 561, 390, 283
		f.nodes = append(f.nodes, kb)
		return f
	}
	f := setup(100, 700)
	if result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{}); !result.Success {
		t.Fatalf("pasteText = %q", result.Message)
	}
	if got := f.called(); !strings.Contains(got, "keyboard (1) → rect Keyboard → type TextView → tap 346,539 → find icon (1)") {
		t.Errorf("calls: %s", got)
	}
	f = setup(600, 100)
	result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
	if result.Success || result.Message != errFieldHidden.Error() {
		t.Fatalf("pasteText under the keyboard = %v %q", result.Success, result.Message)
	}
	if got := f.called(); strings.Contains(got, "tap") {
		t.Errorf("calls: %s", got)
	}
}

// TestPasteRegion: the field clipped to the screen and to above the
// keyboard; nothing left is false.
func TestPasteRegion(t *testing.T) {
	for _, tc := range []struct {
		x, y, w, h, sw, sh, kb int
		want                   [4]int
		ok                     bool
	}{
		{22, 123, 368, 135, 390, 844, 0, [4]int{22, 123, 368, 135}, true},
		{22, 123, 368, 135, 0, 0, 0, [4]int{22, 123, 368, 135}, true},
		{0, 100, 390, 700, 390, 844, 561, [4]int{0, 100, 390, 461}, true},
		{-10, -20, 420, 100, 390, 844, 0, [4]int{0, 0, 390, 80}, true},
		{22, 600, 368, 100, 390, 844, 561, [4]int{}, false},
		{22, 900, 368, 40, 390, 844, 0, [4]int{}, false},
	} {
		x, y, w, h, ok := pasteRegion(tc.x, tc.y, tc.w, tc.h, tc.sw, tc.sh, tc.kb)
		if got := [4]int{x, y, w, h}; ok != tc.ok || got != tc.want {
			t.Errorf("pasteRegion(%d, %d, %d, %d, %dx%d, kb %d) = %v %v; want %v %v", tc.x, tc.y, tc.w, tc.h, tc.sw, tc.sh, tc.kb, got, ok, tc.want, tc.ok)
		}
	}
}

// TestPastePoint: the gesture point is 44 inside the trailing edge and on
// the middle line of a one-line field; at most halfway across a narrow
// field; and 22 above the bottom of a tall one.
func TestPastePoint(t *testing.T) {
	for _, tc := range []struct {
		x, y, w, h int
		px, py     float64
	}{
		{16, 100, 358, 36, 330, 118},
		{16, 100, 60, 36, 46, 118},
		{16, 100, 358, 200, 330, 278},
	} {
		if px, py := pastePoint(tc.x, tc.y, tc.w, tc.h, nil); px != tc.px || py != tc.py {
			t.Errorf("pastePoint(%d, %d, %d, %d) = %v, %v; want %v, %v", tc.x, tc.y, tc.w, tc.h, px, py, tc.px, tc.py)
		}
	}
	// Settings' search field on iOS 26.5 (x 17, w 299) with its clear or
	// dictation button centred at 291: 30 left of it, not 44 inside the
	// edge (272, which the dictation button took); a button in the
	// leading half (the magnifying glass's place) is ignored, and a button
	// in a narrow field leaves the gesture 8 inside its leading edge.
	for _, tc := range []struct {
		w       int
		centres []float64
		px      float64
	}{
		{299, []float64{291}, 261},
		{299, []float64{40, 291}, 261},
		{299, []float64{180, 291}, 150},
		{60, []float64{50}, 25},
	} {
		if px, _ := pastePoint(17, 489, tc.w, 38, tc.centres); px != tc.px {
			t.Errorf("pastePoint(w %d) with buttons at %v: x = %v, want %v", tc.w, tc.centres, px, tc.px)
		}
	}
}

// TestPasteTextTapsAgainOnTheCaret: a first tap that only moves the caret
// shows no menu; the second tap, on the caret, does, and nothing is
// long-pressed.
func TestPasteTextTapsAgainOnTheCaret(t *testing.T) {
	f := newFakePasteWDA(t, "secondTap")
	f.pasteboard = []byte("x")
	result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
	if !result.Success || result.Data != "x" {
		t.Fatalf("pasteText = %v %q %v", result.Success, result.Message, result.Data)
	}
	got := f.called()
	if strings.Count(got, "tap 346,236") != 2 || strings.Contains(got, "longPress") ||
		!strings.HasSuffix(got, `tap 346,236 → find icon (1) → click MenuItem "Paste" → value`) {
		t.Errorf("calls: %s", got)
	}
}

// TestPasteTextLongPressesWhenTheTapsShowNoMenu: no Paste after either tap
// → a one-second long press on the same point → Paste.
func TestPasteTextLongPressesWhenTheTapsShowNoMenu(t *testing.T) {
	f := newFakePasteWDA(t, "longPress")
	f.pasteboard = []byte("Edge clip 123")
	d := pasteDriver(t, f, true)
	result := d.Execute(&flow.PasteTextStep{})
	if !result.Success || result.Data != "Edge clip 123" {
		t.Fatalf("pasteText = %v %q %v", result.Success, result.Message, result.Data)
	}
	got := f.called()
	if strings.Count(got, "tap 346,236 → find icon (0) → find label (0)") != 2 ||
		!strings.Contains(got, `find label (0) → longPress 346,236 1s → find icon (1) → click MenuItem "Paste" → value`) {
		t.Errorf("calls: %s", got)
	}
}

// TestPasteTextNoPasteItem: no gesture shows a menu → the "no edit menu"
// error; a menu without a Paste item (an empty pasteboard) → the "no Paste
// item" error, which names the language limit. Nothing is tapped in
// either.
func TestPasteTextNoPasteItem(t *testing.T) {
	for _, tc := range []struct {
		menuOn  string
		noPaste bool
		want    error
		items   string
	}{
		{"", false, errNoEditMenu, "menu items (0)"},
		{"tap", true, errNoPasteItem, "menu items (1)"},
	} {
		f := newFakePasteWDA(t, tc.menuOn)
		f.noPaste = tc.noPaste
		result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
		if result.Success {
			t.Fatal("pasteText succeeded with no Paste item")
		}
		if result.Message != tc.want.Error() {
			t.Errorf("message = %q", result.Message)
		}
		got := f.called()
		if !strings.Contains(got, "longPress") || strings.Contains(got, "click") || !strings.HasSuffix(got, tc.items) {
			t.Errorf("calls: %s", got)
		}
	}
	if !strings.Contains(errNoPasteItem.Error(), "the pasteboard is empty") || !strings.Contains(errNoPasteItem.Error(), "not English") {
		t.Errorf("errNoPasteItem = %q", errNoPasteItem)
	}
}

// TestPasteTextNoFocusedElement: nothing focused → its error, no gesture.
func TestPasteTextNoFocusedElement(t *testing.T) {
	f := newFakePasteWDA(t, "tap")
	f.noFocus = true
	d := pasteDriver(t, f, false)
	result := d.Execute(&flow.PasteTextStep{})
	if result.Success || result.Message != "No focused element to paste into" {
		t.Fatalf("pasteText = %v %q", result.Success, result.Message)
	}
	if got := f.called(); got != "active" {
		t.Errorf("calls: %s", got)
	}
}

// TestPasteTextGestureFailures: a failed rect, tap, long press or Paste tap
// is the step's error; a value that cannot be read leaves Data empty.
func TestPasteTextGestureFailures(t *testing.T) {
	fieldPath := func(f *fakePasteWDA, suffix string) string {
		i, _ := f.node("Clip field", "TextView")
		return fmt.Sprintf("/element/node-%d/%s", i, suffix)
	}
	for _, tc := range []struct {
		name, menuOn, want string
		path               func(*fakePasteWDA) string
	}{
		{"rect", "tap", "Failed to read the focused element's bounds", func(f *fakePasteWDA) string { return fieldPath(f, "rect") }},
		{"tap", "tap", "Failed to tap the focused element", func(*fakePasteWDA) string { return "/wda/tap" }},
		{"longPress", "", "Failed to long-press the focused element", func(*fakePasteWDA) string { return "/wda/touchAndHold" }},
		{"click", "tap", "Failed to tap Paste", func(f *fakePasteWDA) string {
			for i, n := range f.nodes {
				if isPasteItem(n) {
					return fmt.Sprintf("/element/node-%d/click", i)
				}
			}
			return ""
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakePasteWDA(t, tc.menuOn)
			f.failPath = tc.path(f)
			result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
			if result.Success || !strings.HasPrefix(result.Message, tc.want) {
				t.Errorf("pasteText = %v %q, want %q", result.Success, result.Message, tc.want)
			}
		})
	}
	f := newFakePasteWDA(t, "tap")
	f.failPath = fieldPath(f, "attribute/value")
	result := pasteDriver(t, f, false).Execute(&flow.PasteTextStep{})
	if !result.Success || result.Data != nil {
		t.Errorf("pasteText with an unreadable value = %v %v", result.Success, result.Data)
	}
}

// TestPasteTextOnTVIsRefused: tvOS has no edit menu.
func TestPasteTextOnTVIsRefused(t *testing.T) {
	f := newFakePasteWDA(t, "tap")
	d := pasteDriver(t, f, false)
	d.SetTVMode(true)
	if result := d.Execute(&flow.PasteTextStep{}); result.Success {
		t.Fatal("pasteText succeeded on tvOS")
	}
	if got := f.called(); got != "" {
		t.Errorf("calls: %s", got)
	}
}

// TestMenuFixturesHaveOnePasteItem locks what the recordings hold: one
// Paste item each, a MenuItem with the doc.on.clipboard icon, labelled
// "Paste" in English and "Einsetzen" in German, where the page's own
// "Paste" button is a Button the chains do not select.
func TestMenuFixturesHaveOnePasteItem(t *testing.T) {
	for file, label := range map[string]string{menuFixture: "Paste", menuFixtureDE: "Einsetzen"} {
		var items []string
		for _, n := range loadMenuFixture(t, file) {
			if isPasteItem(n) {
				items = append(items, n.Type+" "+n.Text)
				if !hasIcon(n, "doc.on.clipboard") {
					t.Errorf("%s: the Paste item has no doc.on.clipboard icon", file)
				}
			}
		}
		if strings.Join(items, ",") != "MenuItem "+label {
			t.Errorf("%s: Paste items %v", file, items)
		}
	}
	f := newFakePasteWDAOn(t, menuFixtureDE, "Address field", "TextField", "")
	if _, b := f.node("Paste", "Button"); isPasteItem(b) {
		t.Error("the page's Paste button counts as the menu's item")
	}
}
