package core

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// The fixtures in testdata/androidime are excerpts of AndroidIMECommand's
// output on the bench phones (Android 16) with Chrome's address bar focused
// and not: the input method service's mInputShown and mImeWindowVis lines,
// then the whole InputMethod window block. The sliding-out and drawing-in
// files are single samples of a device-side `dumpsys window InputMethod` loop
// taken while the keyboard slid in and out. pixel8-hardware-keyboard is not a
// capture: it is pixel8-hidden with the input method lines a keyboard prints
// when it declines to show its input view (a hardware keyboard is attached,
// which the bench has no way to do): mInputShown=true and mImeWindowVis=1,
// IME_ACTIVE without IME_VISIBLE.
func imeFixture(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "androidime", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// imeWindowOnly is the window block of a fixture, without its input method lines.
func imeWindowOnly(t *testing.T, name string) string {
	_, w, ok := strings.Cut(imeFixture(t, name), AndroidIMESplit)
	if !ok {
		return imeFixture(t, name)
	}
	return w
}

// U1: a focused field on Gboard and Samsung Keyboard is shown, with the
// touchable region as its frame and the parent frame's bottom less its top as
// the inset.
func TestParseAndroidIMEShown(t *testing.T) {
	for _, tc := range []struct {
		name  string
		frame Bounds
		inset int
	}{
		{"pixel8-shown", Bounds{X: 0, Y: 1496, Width: 1080, Height: 904}, 2400 - 1496},
		{"galaxyS23-shown", Bounds{X: 0, Y: 1314, Width: 1080, Height: 1026}, 2340 - 1314},
	} {
		ime := ParseAndroidIMEOutput(imeFixture(t, tc.name))
		if ime.State != IMEShown || ime.Frame == nil || *ime.Frame != tc.frame || ime.BottomInset != tc.inset {
			t.Errorf("%s: %+v frame %+v", tc.name, ime, ime.Frame)
		}
	}
}

// U2: hidden keyboards still print a stale touchable region; it is never reported.
func TestParseAndroidIMEHidden(t *testing.T) {
	for _, name := range []string{"pixel8-hidden", "galaxyS23-hidden"} {
		out := imeFixture(t, name)
		if !strings.Contains(out, "touchable region=SkRegion((") {
			t.Fatalf("%s: the fixture lost its stale touchable region", name)
		}
		if ime := ParseAndroidIMEOutput(out); !reflect.DeepEqual(ime, AndroidIME{State: IMEHidden}) {
			t.Errorf("%s: %+v", name, ime)
		}
	}
}

// The keyboard's own report decides over the service's request: asked to
// show (mInputShown=true) with mImeWindowVis lacking IME_VISIBLE and the
// window off screen is hidden, not a slide that never ends.
func TestParseAndroidIMEHardwareKeyboardIsHidden(t *testing.T) {
	if ime := ParseAndroidIMEOutput(imeFixture(t, "pixel8-hardware-keyboard")); !reflect.DeepEqual(ime, AndroidIME{State: IMEHidden}) {
		t.Errorf("pixel8-hardware-keyboard: %+v", ime)
	}
	if ime := ParseAndroidIME("mInputShown=true\nmImeWindowVis=0", imeWindowOnly(t, "galaxyS23-hidden")); ime.State != IMEHidden {
		t.Errorf("mImeWindowVis=0 with mInputShown=true: %+v", ime)
	}
	// mInputShown alone, the window not up yet, is still a slide in.
	if ime := ParseAndroidIME("mInputShown=true", imeWindowOnly(t, "pixel8-hidden")); ime.State != IMEAnimating {
		t.Errorf("mInputShown alone: %+v", ime)
	}
}

// U3: the slide. Asked to hide with the window still up (isVisible=false
// while it slides out), drawn-pending on the way in, and the service and the
// window disagreeing are all animating.
func TestParseAndroidIMEAnimating(t *testing.T) {
	hiddenIM, _, _ := strings.Cut(imeFixture(t, "pixel8-hidden"), AndroidIMESplit)
	shownIM, _, _ := strings.Cut(imeFixture(t, "pixel8-shown"), AndroidIMESplit)
	for _, tc := range []struct {
		name      string
		im, win   string
		wantFrame bool
	}{
		{"pixel8 sliding out", hiddenIM, imeWindowOnly(t, "pixel8-sliding-out"), true},
		{"galaxyS23 sliding out", hiddenIM, imeWindowOnly(t, "galaxyS23-sliding-out"), true},
		{"galaxyS23 sliding out, service still shown", shownIM, imeWindowOnly(t, "galaxyS23-sliding-out"), true},
		{"galaxyS23 drawing in", shownIM, imeWindowOnly(t, "galaxyS23-drawing-in"), true},
		{"asked to show, window not up yet", shownIM, imeWindowOnly(t, "pixel8-hidden"), false},
		{"asked to hide, window still up", hiddenIM, imeWindowOnly(t, "pixel8-shown"), true},
	} {
		ime := ParseAndroidIME(tc.im, tc.win)
		if ime.State != IMEAnimating || (ime.Frame != nil) != tc.wantFrame {
			t.Errorf("%s: %+v frame %+v", tc.name, ime, ime.Frame)
		}
	}
}

// onScreenWindow is a minimal InputMethod window on screen, with lines added.
func onScreenWindow(lines ...string) string {
	return strings.Join(append([]string{"    mViewVisibility=0x0", "    isOnScreen=true", "    isVisible=true"}, lines...), "\n")
}

// U3: frame fallbacks, a zero-size region and an empty dump.
func TestParseAndroidIMEFrameFallbacks(t *testing.T) {
	shown := "mInputShown=true"
	for _, tc := range []struct {
		name  string
		im    string
		win   string
		state AndroidIMEState
		frame *Bounds
		inset int
	}{
		{"Frames frame below content insets", shown, onScreenWindow(
			"    mGivenContentInsets=[0,1216][0,0] mGivenVisibleInsets=[0,1216][0,0]",
			"    Frames: parent=[0,98][1080,2340] display=[0,98][1080,2340] frame=[0,98][1080,2340] last=[0,98][1080,2340]"),
			IMEShown, &Bounds{X: 0, Y: 1314, Width: 1080, Height: 1026}, 1026},
		{"mFrame below content insets", shown, onScreenWindow(
			"    mGivenContentInsets=[0,1200][0,0]",
			"    mFrame=[0,0][1080,2400] last=[0,0][1080,2400]"),
			IMEShown, &Bounds{X: 0, Y: 1200, Width: 1080, Height: 1200}, 1200},
		{"bare keyboard-sized frame", shown, onScreenWindow(
			"    Frames: parent=[0,0][1080,2340] display=[0,0][1080,2340] frame=[0,1500][1080,2300]"),
			IMEShown, &Bounds{X: 0, Y: 1500, Width: 1080, Height: 800}, 840},
		{"bare full-screen frame", shown, onScreenWindow("    mFrame=[0,0][1080,2400]"), IMEShown, nil, 0},
		{"zero-size region", shown, onScreenWindow(
			"    touchable region=SkRegion((0,2400,1080,2400))",
			"    Frames: parent=[0,0][1080,2400] display=[0,0][1080,2400] frame=[0,1500][1080,2400]"),
			IMEShown, nil, 0},
		{"no frame at all", shown, onScreenWindow(), IMEShown, nil, 0},
		{"window bottom above the frame clamps to 0", shown, onScreenWindow(
			"    touchable region=SkRegion((0,1500,1080,2400))",
			"    Frames: parent=[0,0][1080,1400] display=[0,0][1080,2400] frame=[0,0][1080,1400]"),
			IMEShown, &Bounds{X: 0, Y: 1500, Width: 1080, Height: 900}, 0},
		{"mImeWindowVis visible bit alone", "mImeWindowVis=3", onScreenWindow(
			"    touchable region=SkRegion((0,1500,1080,2400))"), IMEShown, &Bounds{X: 0, Y: 1500, Width: 1080, Height: 900}, 900},
		{"mImeWindowVis active but not visible", "mImeWindowVis=1", onScreenWindow(
			"    touchable region=SkRegion((0,1500,1080,2400))"), IMEAnimating, &Bounds{X: 0, Y: 1500, Width: 1080, Height: 900}, 900},
		{"service silent: the window decides", "", onScreenWindow(
			"    touchable region=SkRegion((0,1500,1080,2400))"), IMEShown, &Bounds{X: 0, Y: 1500, Width: 1080, Height: 900}, 900},
		{"view gone though on screen", shown, "    mViewVisibility=0x8\n    isOnScreen=true\n    touchable region=SkRegion((0,1500,1080,2400))", IMEAnimating, nil, 0},
		{"empty dump", "", "", IMEHidden, nil, 0},
	} {
		ime := ParseAndroidIME(tc.im, tc.win)
		if ime.State != tc.state || !reflect.DeepEqual(ime.Frame, tc.frame) || ime.BottomInset != tc.inset {
			t.Errorf("%s: %+v frame %+v", tc.name, ime, ime.Frame)
		}
	}
}

func TestAndroidKeyboardResult(t *testing.T) {
	frame := &Bounds{X: 0, Y: 1496, Width: 1080, Height: 904}
	for _, tc := range []struct {
		ime  AndroidIME
		data map[string]any
		msg  string
	}{
		{AndroidIME{State: IMEShown, Frame: frame, BottomInset: 904},
			map[string]any{"visible": true, "state": "shown", "frame": *frame, "bottomInset": 904}, "Keyboard is visible (top 1496, bottom inset 904)"},
		{AndroidIME{State: IMEHidden},
			map[string]any{"visible": false, "state": "hidden", "bottomInset": 0}, "Keyboard is hidden"},
		{AndroidIME{State: IMEAnimating, Frame: frame, BottomInset: 904},
			map[string]any{"visible": true, "state": "animating", "frame": *frame, "bottomInset": 904}, "Keyboard is animating"},
		{AndroidIME{State: IMEAnimating},
			map[string]any{"visible": false, "state": "animating", "bottomInset": 0}, "Keyboard is animating"},
		{AndroidIME{State: IMEShown},
			map[string]any{"visible": false, "state": "shown", "bottomInset": 0}, "Keyboard is shown, but dumpsys gives no frame for it"},
	} {
		r := AndroidKeyboardResult(tc.ime)
		if !r.Success || !reflect.DeepEqual(r.Data, tc.data) || r.Message != tc.msg {
			t.Errorf("%+v: %+v", tc.ime, r)
		}
	}
}

func TestAndroidIMECommandSplitsAtTheMarker(t *testing.T) {
	if !strings.Contains(AndroidIMECommand, "echo "+AndroidIMESplit) ||
		!strings.HasPrefix(AndroidIMECommand, "dumpsys input_method --dump-priority CRITICAL;") || !strings.HasSuffix(AndroidIMECommand, "dumpsys window InputMethod") {
		t.Fatal(AndroidIMECommand)
	}
	// Output with no marker is all input method service: no window, hidden.
	if ime := ParseAndroidIMEOutput("mInputShown=true"); ime.State != IMEAnimating || ime.Frame != nil {
		t.Fatalf("%+v", ime)
	}
}
