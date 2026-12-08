package computer

// tccprompt.go: accepting macOS's Camera prompt for an app over Screen
// Sharing, with the computer driver's login, screen capture, text
// recognition and clickBox.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image/jpeg"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// cameraPromptTitle is the part of the prompt's title after the app's
// name, as macOS 26 draws it: "“MaestroDCapture” would like to access the
// Camera." The title can wrap, so its two halves are matched on one line
// or on two lines one under the other.
const (
	promptAsks   = "would like to"
	promptCamera = "access the camera"
)

// Timings of the acceptor, variables so tests can shorten them.
var (
	promptWait     = 30 * time.Second // how long the prompt is looked for
	promptInterval = time.Second      // between screen checks
)

// ErrPromptNotFound is AcceptCameraPrompt's answer when no Camera prompt
// for the app showed within promptWait.
var ErrPromptNotFound = errors.New("prompt not found")

// AcceptCameraPrompt logs in to Screen Sharing with cfg, looks for macOS's
// Camera prompt for app (the name the prompt shows) once a second for up to
// 30 s, and clicks its Allow button. It answers nil once it clicked; whether
// the click granted the permission is for the app to say. It never clicks
// Don't Allow, and it logs no credential.
func AcceptCameraPrompt(ctx context.Context, cfg Config, app string) error {
	d, err := New(ctx, cfg)
	if err != nil {
		return fmt.Errorf("Screen Sharing login: %w", err)
	}
	defer d.Close()
	d.SetContext(ctx)
	deadline := time.Now().Add(promptWait)
	for {
		boxes, err := d.readScreen(ctx)
		if err != nil {
			return err
		}
		if allow, ok := FindCameraPrompt(boxes, app); ok {
			logger.Info("computer: clicking Allow on the Camera prompt for %s", app)
			d.clickBox(allow)
			// Let Screen Sharing deliver the click before the
			// connection closes.
			sleep(ctx, loginSettle)
			return nil
		}
		if ctx.Err() != nil {
			return fmt.Errorf("%w: %v", ErrPromptNotFound, ctx.Err())
		}
		if !time.Now().Before(deadline) {
			return fmt.Errorf("%w: no Camera prompt for %s within %s", ErrPromptNotFound, app, promptWait)
		}
		sleep(ctx, promptInterval)
	}
}

// readScreen captures the screen and recognises its text.
func (d *Driver) readScreen(ctx context.Context) ([]TextBox, error) {
	img, err := d.captureScreen(ctx)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 90}); err != nil {
		return nil, err
	}
	boxes, err := d.cfg.Recognizer.Recognize(ctx, buf.Bytes())
	if err != nil {
		return nil, fmt.Errorf("text recognition unavailable: %v", err)
	}
	return boxes, nil
}

// FindCameraPrompt finds the Camera prompt for app among a screen's text
// and answers its Allow button: the title names the app (or its
// executable, MaestroDCapture) and asks for the camera; Allow is the box
// whose text is exactly "Allow" below the title and within the dialog's
// width. "Don't Allow" never matches.
func FindCameraPrompt(boxes []TextBox, app string) (TextBox, bool) {
	for i, t := range boxes {
		title := fold(t.Text)
		if !strings.Contains(title, promptAsks) || !namesApp(title, app) {
			continue
		}
		if !strings.Contains(title, promptCamera) && !continuesBelow(boxes, i) {
			continue
		}
		// The dialog is about as wide as its title; its buttons sit
		// below the title and its text.
		left, right := t.X-t.W/4, t.X+t.W*5/4
		var allow *TextBox
		for j := range boxes {
			b := &boxes[j]
			if fold(b.Text) != "allow" || b.CenterY() <= t.CenterY() || b.CenterY()-t.CenterY() > 0.3 ||
				b.CenterX() < left || b.CenterX() > right {
				continue
			}
			if allow == nil || b.Y < allow.Y {
				allow = b
			}
		}
		if allow != nil {
			return *allow, true
		}
	}
	return TextBox{}, false
}

// continuesBelow reports whether the title's second line, "access the
// Camera", is the next line under boxes[i].
func continuesBelow(boxes []TextBox, i int) bool {
	t := boxes[i]
	for j, b := range boxes {
		if j == i || !strings.Contains(fold(b.Text), promptCamera) {
			continue
		}
		dy := b.Y - t.Y
		if dy > 0 && dy < 2.5*t.H && b.CenterX() > t.X-t.W/4 && b.CenterX() < t.X+t.W*5/4 {
			return true
		}
	}
	return false
}

func namesApp(title, app string) bool {
	return (app != "" && strings.Contains(title, fold(app))) || strings.Contains(title, "maestrodcapture")
}

// fold lower-cases s and collapses its spaces, for matching recognised
// text.
func fold(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(s), " "))
}
