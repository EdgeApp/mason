package core

// maestro-d: Android keyboardVisible's frame, inset and state, read from
// `dumpsys input_method` and `dumpsys window InputMethod`.

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// AndroidIMEState is where the Android soft keyboard is: shown, hidden, or
// sliding between the two.
type AndroidIMEState string

const (
	IMEShown     AndroidIMEState = "shown"
	IMEHidden    AndroidIMEState = "hidden"
	IMEAnimating AndroidIMEState = "animating"
)

// AndroidIME is the keyboard as dumpsys reports it.
type AndroidIME struct {
	State       AndroidIMEState
	Frame       *Bounds // the keyboard in screen pixels; nil while its window is off screen
	BottomInset int     // pixels the keyboard takes from the app window's bottom; 0 without a frame
}

// AndroidIMESplit separates the two dumps in the one adb shell call that
// AndroidIMECommand makes.
const AndroidIMESplit = "__MASON_IME_SPLIT__"

// AndroidIMECommand reads both dumps in one adb round trip; ParseAndroidIMEOutput
// splits its output. `--dump-priority CRITICAL` keeps the input method service's own
// state (mInputShown, mImeWindowVis) and leaves out the keyboard app's dump (about
// 9,000 lines of Gboard state), which took the read from about 120 ms to 320 ms on
// the device. Services that do not split their dump by priority ignore the flag.
const AndroidIMECommand = "dumpsys input_method --dump-priority CRITICAL; echo " + AndroidIMESplit + "; dumpsys window InputMethod"

var (
	imeInputShownRe  = regexp.MustCompile(`mInputShown=(true|false)`)
	imeWindowVisRe   = regexp.MustCompile(`mImeWindowVis=(?:0x)?([0-9a-fA-F]+)`)
	imeOnScreenRe    = regexp.MustCompile(`(?m)^\s*isOnScreen=(true|false)`)
	imeIsVisibleRe   = regexp.MustCompile(`(?m)^\s*isVisible=(true|false)`)
	imeViewVisRe     = regexp.MustCompile(`mViewVisibility=0x([0-9a-fA-F]+)`)
	imeSurfaceRe     = regexp.MustCompile(`Surface: shown=(true|false)`)
	imeTouchableRe   = regexp.MustCompile(`touchable region=SkRegion\(\((-?\d+),(-?\d+),(-?\d+),(-?\d+)\)`)
	imeFramesFrameRe = regexp.MustCompile(`Frames: .*?\sframe=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]`)
	imeMFrameRe      = regexp.MustCompile(`mFrame=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]`)
	imeParentRe      = regexp.MustCompile(`parent=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]`)
	imeContentInsRe  = regexp.MustCompile(`mGivenContentInsets=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]`)
)

// imeWindowVisible is InputMethodService's IME_VISIBLE bit in mImeWindowVis.
const imeWindowVisible = 0x2

// ParseAndroidIMEOutput parses AndroidIMECommand's output.
func ParseAndroidIMEOutput(out string) AndroidIME {
	inputMethod, imeWindow, _ := strings.Cut(out, AndroidIMESplit)
	return ParseAndroidIME(inputMethod, imeWindow)
}

// ParseAndroidIME reads `dumpsys input_method` and `dumpsys window InputMethod`.
//
// The input method service says whether the keyboard was asked to show
// (mInputShown=true, or the visible bit of mImeWindowVis); the window says
// whether it is on screen (isOnScreen=true and mViewVisibility=0x0). Both true
// is shown, both false hidden, and a disagreement is a transition: asked to
// show with the window not yet up, or asked to hide with it still up. The
// window itself also marks the slide: it stays on screen with isVisible=false
// while it slides out, and with `Surface: shown=false` until its first frame
// is drawn on the way in, and either is animating. When the service prints
// neither field, the window alone decides.
//
// The keyboard's own report decides over the service's request: with the
// window off screen and mImeWindowVis printed without IME_VISIBLE, the
// keyboard is hidden even while mInputShown=true. That is a keyboard that
// declined to show its input view (a hardware keyboard is attached), not one
// about to slide in, which sets IME_VISIBLE before its window comes up.
func ParseAndroidIME(inputMethod, imeWindow string) AndroidIME {
	onScreen := imeMatch(imeOnScreenRe, imeWindow) == "true"
	if vis := imeMatch(imeViewVisRe, imeWindow); vis != "" {
		if v, err := strconv.ParseUint(vis, 16, 32); err == nil && v != 0 {
			onScreen = false
		}
	}
	requested, known, imeHidden := imeRequested(inputMethod)
	if !known {
		requested = onScreen
	}
	sliding := onScreen && (imeMatch(imeIsVisibleRe, imeWindow) == "false" || imeMatch(imeSurfaceRe, imeWindow) == "false")

	ime := AndroidIME{State: IMEAnimating}
	switch {
	case requested && onScreen && !sliding:
		ime.State = IMEShown
	case !onScreen && (!requested || imeHidden):
		ime.State = IMEHidden
	}
	if !onScreen {
		return ime
	}
	ime.Frame = imeFrame(imeWindow)
	if ime.Frame == nil {
		return ime
	}
	bottom := ime.Frame.Y + ime.Frame.Height
	if p := imeRect(imeParentRe, imeWindow); p != nil {
		bottom = p[3]
	}
	ime.BottomInset = max(bottom-ime.Frame.Y, 0)
	return ime
}

// imeRequested reports whether the input method service was asked to show the
// keyboard, whether it printed a field that says, and whether the keyboard
// itself reports it is not visible (mImeWindowVis printed without IME_VISIBLE).
func imeRequested(inputMethod string) (requested, known, imeHidden bool) {
	if v := imeMatch(imeInputShownRe, inputMethod); v != "" {
		requested, known = v == "true", true
	}
	if v := imeMatch(imeWindowVisRe, inputMethod); v != "" {
		if bits, err := strconv.ParseUint(v, 16, 32); err == nil {
			requested, known = requested || bits&imeWindowVisible != 0, true
			imeHidden = bits&imeWindowVisible == 0
		}
	}
	return requested, known, imeHidden
}

// imeFrame is the keyboard's frame: the touchable region, else the window
// frame (`Frames: … frame=` on Android 13+, `mFrame=` before) below its
// content-inset top, else the bare frame when it is at most 60% of the screen.
func imeFrame(imeWindow string) *Bounds {
	if r := imeRect(imeTouchableRe, imeWindow); r != nil {
		return rectBounds(r)
	}
	r := imeRect(imeFramesFrameRe, imeWindow)
	if r == nil {
		r = imeRect(imeMFrameRe, imeWindow)
	}
	if r == nil {
		return nil
	}
	if in := imeRect(imeContentInsRe, imeWindow); in != nil && in[1] > 0 {
		r[1] += in[1]
		return rectBounds(r)
	}
	if r[3] > 0 && r[3]-r[1] > r[3]*6/10 {
		return nil
	}
	return rectBounds(r)
}

// imeRect is the first match of a four-number pattern as [l, t, r, b].
func imeRect(re *regexp.Regexp, s string) []int {
	m := re.FindStringSubmatch(s)
	if m == nil {
		return nil
	}
	r := make([]int, 4)
	for i := range r {
		r[i], _ = strconv.Atoi(m[i+1]) // the pattern only captures integers
	}
	return r
}

// rectBounds converts [l, t, r, b] to Bounds, nil when it has no area.
func rectBounds(r []int) *Bounds {
	if r[2] <= r[0] || r[3] <= r[1] {
		return nil
	}
	return &Bounds{X: r[0], Y: r[1], Width: r[2] - r[0], Height: r[3] - r[1]}
}

func imeMatch(re *regexp.Regexp, s string) string {
	if m := re.FindStringSubmatch(s); m != nil {
		return m[1]
	}
	return ""
}

// AndroidKeyboardResult answers keyboardVisible on Android: data {visible,
// state, frame, bottomInset}, frame left out while there is none. visible is
// true when the keyboard is not hidden and has a frame on screen.
func AndroidKeyboardResult(ime AndroidIME) *CommandResult {
	visible := ime.State != IMEHidden && ime.Frame != nil
	data := map[string]any{"visible": visible, "state": string(ime.State), "bottomInset": ime.BottomInset}
	if ime.Frame != nil {
		data["frame"] = *ime.Frame
	}
	msg := "Keyboard is hidden"
	switch {
	case ime.State == IMEShown && visible:
		msg = fmt.Sprintf("Keyboard is visible (top %d, bottom inset %d)", ime.Frame.Y, ime.BottomInset)
	case ime.State == IMEShown:
		msg = "Keyboard is shown, but dumpsys gives no frame for it"
	case ime.State == IMEAnimating:
		msg = "Keyboard is animating"
	}
	return &CommandResult{Success: true, Message: msg, Data: data}
}
