package computer

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/rfb"
	"github.com/devicelab-dev/maestro-runner/pkg/rfb/rfbtest"
)

// The Camera prompt for MaestroDCapture as Vision read it on macOS 26
// (fractions of the screen, recorded on the bench): the title wraps over
// two lines, then the usage text, then Don't Allow and Allow side by side.
var (
	promptTitle1 = TextBox{Text: "\"MaestroDCapture\" would like to", X: 0.436, Y: 0.269, W: 0.126, H: 0.021}
	promptTitle2 = TextBox{Text: "access the Camera.", X: 0.436, Y: 0.285, W: 0.077, H: 0.018}
	promptBody   = TextBox{Text: "maestro-d captures the screen of", X: 0.435, Y: 0.308, W: 0.122, H: 0.018}
	dontAllowBox = TextBox{Text: "Don't Allow", X: 0.445, Y: 0.400, W: 0.042, H: 0.014}
	allowBox     = TextBox{Text: "Allow", X: 0.523, Y: 0.400, W: 0.022, H: 0.013}
	promptScreen = append(append([]TextBox{}, desktopText...), promptTitle1, promptTitle2, promptBody, dontAllowBox, allowBox,
		// An "Allow" elsewhere on the screen (a settings pane behind).
		TextBox{Text: "Allow", X: 0.9, Y: 0.35, W: 0.02, H: 0.013},
		TextBox{Text: "Allow the applications below", X: 0.369, Y: 0.229, W: 0.058, H: 0.011})
)

func TestFindCameraPrompt(t *testing.T) {
	got, ok := FindCameraPrompt(promptScreen, "MaestroDCapture")
	if !ok || got != allowBox {
		t.Fatalf("got %+v %v", got, ok)
	}
	// The display name, and the title on one line, match too.
	oneLine := []TextBox{{Text: "“maestro-d capture” would like to access the camera.", X: 0.4, Y: 0.27, W: 0.2, H: 0.02}, allowBox}
	if got, ok := FindCameraPrompt(oneLine, "maestro-d capture"); !ok || got != allowBox {
		t.Fatalf("one line: %+v %v", got, ok)
	}
	cases := map[string][]TextBox{
		"only Don't Allow":  {promptTitle1, promptTitle2, dontAllowBox},
		"another app":       {{Text: "\"Zoom\" would like to", X: 0.436, Y: 0.269, W: 0.126, H: 0.021}, promptTitle2, allowBox},
		"not the camera":    {promptTitle1, {Text: "access the Microphone.", X: 0.436, Y: 0.285, W: 0.077, H: 0.018}, allowBox},
		"camera line above": {{Text: "access the Camera.", X: 0.436, Y: 0.25, W: 0.077, H: 0.018}, promptTitle1, allowBox},
		"Allow above":       {promptTitle1, promptTitle2, {Text: "Allow", X: 0.5, Y: 0.1, W: 0.02, H: 0.013}},
		"Allow far below":   {promptTitle1, promptTitle2, {Text: "Allow", X: 0.5, Y: 0.8, W: 0.02, H: 0.013}},
		"Allow to the side": {promptTitle1, promptTitle2, {Text: "Allow", X: 0.9, Y: 0.4, W: 0.02, H: 0.013}},
		"desktop":           desktopText,
	}
	for name, boxes := range cases {
		if got, ok := FindCameraPrompt(boxes, "MaestroDCapture"); ok {
			t.Errorf("%s: found %+v", name, got)
		}
	}
}

func shortPrompt(t *testing.T) {
	t.Cleanup(fastTimings())
	oldWait, oldInterval := promptWait, promptInterval
	promptWait, promptInterval = 100*time.Millisecond, 5*time.Millisecond
	t.Cleanup(func() { promptWait, promptInterval = oldWait, oldInterval })
}

// tccUser is a fake macOS account for the Screen Sharing login.
const tccUser = "tester"

func acceptCfg(s *rfbtest.Server, rec Recognizer) Config {
	return Config{Addr: s.Addr(), Login: rfb.Login{Method: rfb.MethodAccount, User: tccUser, Password: secret}, FullName: "Test User", Recognizer: rec}
}

// U19: the acceptor logs in, finds the prompt and clicks the centre of
// its exact Allow box, never Don't Allow.
func TestAcceptCameraPrompt_ClicksAllow(t *testing.T) {
	shortPrompt(t)
	promptWait = 5 * time.Second
	s := server(t, rfbtest.Config{User: tccUser, Password: secret, Width: 1000, Height: 1000})
	rec := &script{screens: [][]TextBox{desktopText, desktopText, promptScreen}}
	if err := AcceptCameraPrompt(context.Background(), acceptCfg(s, rec), "MaestroDCapture"); err != nil {
		t.Fatal(err)
	}
	x, y := int(allowBox.CenterX()*1000), int(allowBox.CenterY()*1000)
	var clicked bool
	for deadline := time.Now().Add(2 * time.Second); !clicked && time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		for _, e := range s.Events() {
			if e.Key || e.Mask != 1 {
				continue
			}
			if e.X != x || e.Y != y {
				t.Fatalf("pressed at %d,%d, want Allow's centre %d,%d", e.X, e.Y, x, y)
			}
			clicked = true
		}
	}
	if !clicked || rec.calls != 3 {
		t.Fatalf("clicked %v after %d screens", clicked, rec.calls)
	}
}

// U19: no prompt within the wait is failed "prompt not found", with no
// click; a login failure and a recogniser failure answer their reasons.
func TestAcceptCameraPrompt_Failures(t *testing.T) {
	shortPrompt(t)
	s := server(t, rfbtest.Config{User: tccUser, Password: secret})
	err := AcceptCameraPrompt(context.Background(), acceptCfg(s, &script{screens: [][]TextBox{desktopText}}), "MaestroDCapture")
	if !errors.Is(err, ErrPromptNotFound) || !strings.Contains(err.Error(), "prompt not found") {
		t.Fatalf("%v", err)
	}
	for _, e := range s.Events() {
		if !e.Key && e.Mask != 0 {
			t.Fatalf("clicked %+v", e)
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := AcceptCameraPrompt(ctx, acceptCfg(s, &script{screens: [][]TextBox{desktopText}}), "MaestroDCapture"); err == nil {
		t.Fatal("a cancelled accept succeeded")
	}

	bad := server(t, rfbtest.Config{User: tccUser, Password: secret, FailReason: "Authentication failed"})
	cfg := acceptCfg(bad, &script{screens: [][]TextBox{desktopText}})
	cfg.Login.Password = "wrong"
	if err := AcceptCameraPrompt(context.Background(), cfg, "MaestroDCapture"); err == nil ||
		!strings.Contains(err.Error(), "Screen Sharing login") || strings.Contains(err.Error(), secret) {
		t.Fatalf("login: %v", err)
	}

	broken := &script{screens: [][]TextBox{desktopText}}
	s2 := server(t, rfbtest.Config{User: tccUser, Password: secret})
	d, err := New(context.Background(), acceptCfg(s2, broken))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	broken.err = errors.New("vision down")
	if _, err := d.readScreen(context.Background()); err == nil || !strings.Contains(err.Error(), "vision down") {
		t.Fatalf("recogniser: %v", err)
	}
}
