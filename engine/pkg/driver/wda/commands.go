package wda

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg" // screenshot formats screenshotCropSpace reads
	_ "image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// Tap commands

func (d *Driver) tapOn(step *flow.TapOnStep) *core.CommandResult {
	// Check if using Point WITHOUT selector (screen-relative tap)
	if step.Point != "" && step.Selector.IsEmpty() {
		return d.tapOnPointWithCoords(step.Point)
	}

	// Handle keyboard key names — iOS keyboard buttons aren't reliably findable via WDA
	if step.Selector.Text != "" {
		if keyChar := iosKeyboardKey(step.Selector.Text); keyChar != "" {
			if err := d.client.SendKeys(keyChar, 0); err != nil {
				return errorResult(err, fmt.Sprintf("Failed to send key: %s", step.Selector.Text))
			}
			return successResult(fmt.Sprintf("Pressed keyboard key: %s", step.Selector.Text), nil)
		}
	}

	info, err := d.findElementForTap(step.Selector, step.Optional, step.TimeoutMs)
	if err != nil {
		if step.Optional {
			return successResult("Optional element not found, skipping tap", nil)
		}
		return errorResult(err, fmt.Sprintf("Element not found: %s", selectorDesc(step.Selector)))
	}

	// If Point is specified WITH selector, tap at relative position within element bounds
	if step.Point != "" && info != nil && info.Bounds.Width > 0 {
		px, py, parseErr := core.ParsePointCoords(step.Point, info.Bounds.Width, info.Bounds.Height)
		if parseErr != nil {
			return errorResult(parseErr, "Invalid point coordinates")
		}
		x := float64(info.Bounds.X + px)
		y := float64(info.Bounds.Y + py)
		if err := d.client.Tap(x, y); err != nil {
			return errorResult(err, "Tap at relative point failed")
		}
		return successResult(fmt.Sprintf("Tapped at relative point (%.0f, %.0f) on element", x, y), info)
	}

	// If duration is set (or longPress: true), hold the press for that long.
	if step.DurationMs > 0 || step.LongPress {
		durationSec := float64(step.DurationMs) / 1000.0
		if durationSec <= 0 {
			durationSec = 1.0
		}
		x := float64(info.Bounds.X + info.Bounds.Width/2)
		y := float64(info.Bounds.Y + info.Bounds.Height/2)
		if err := d.client.LongPress(x, y, durationSec); err != nil {
			return errorResult(err, fmt.Sprintf("Press for %.2fs failed", durationSec))
		}
		return successResult("Pressed element", info)
	}

	// Determine if element is a text field (needs focus verification)
	isTextField := strings.Contains(info.Class, "TextField")

	// Strategy: ElementClick first (WDA's internal element targeting handles z-order),
	// then coordinate tap as fallback. For text fields, verify focus after each attempt
	// because ElementClick can return success without actually focusing the field.
	tapped := false
	if info.ID != "" {
		if err := d.client.ElementClick(info.ID); err == nil {
			tapped = true
			if isTextField {
				time.Sleep(100 * time.Millisecond)
				if _, err := d.client.GetActiveElement(); err != nil {
					tapped = false // No focus — retry with coordinate tap
				}
			}
		}
	}

	if !tapped {
		x := float64(info.Bounds.X + info.Bounds.Width/2)
		y := float64(info.Bounds.Y + info.Bounds.Height/2)
		if err := d.client.Tap(x, y); err != nil {
			return errorResult(err, "Tap failed")
		}
	}

	return successResult("Tapped element", info)
}

// dragAndDrop long-presses the from-target, then drags it onto the to-target.
// The hold is what makes reorder UIs lift the item; XCUITest paces the move
// itself, so the step's Duration (move time) has no effect on this driver.
func (d *Driver) dragAndDrop(step *flow.DragAndDropStep) *core.CommandResult {
	fromX, fromY, fromInfo, err := d.resolveDragPoint(step.From, step.IsOptional(), step.TimeoutMs)
	if err != nil {
		return errorResult(err, fmt.Sprintf("dragAndDrop: from target not resolved: %v", err))
	}
	toX, toY, _, err := d.resolveDragPoint(step.To, step.IsOptional(), step.TimeoutMs)
	if err != nil {
		return errorResult(err, fmt.Sprintf("dragAndDrop: to target not resolved: %v", err))
	}

	holdSec := float64(step.HoldDuration) / 1000.0
	if holdSec <= 0 {
		holdSec = 1.0
	}
	if err := d.client.DragFromTo(fromX, fromY, toX, toY, holdSec); err != nil {
		return errorResult(err, "Drag failed")
	}
	return successResult(fmt.Sprintf("Dragged (%.0f, %.0f) → (%.0f, %.0f)", fromX, fromY, toX, toY), fromInfo)
}

// resolveDragPoint turns a drag endpoint into screen coordinates: a bare
// point resolves against the screen, a selector resolves to its center, and
// a selector with a point resolves the point within the element's bounds —
// the same rules tapOn applies.
func (d *Driver) resolveDragPoint(sel flow.Selector, optional bool, timeoutMs int) (float64, float64, *core.ElementInfo, error) {
	if sel.IsEmpty() {
		if sel.Point == "" {
			return 0, 0, nil, fmt.Errorf("a selector or point is required")
		}
		w, h, err := d.screenSize()
		if err != nil {
			return 0, 0, nil, fmt.Errorf("screen size unavailable for point %q: %w", sel.Point, err)
		}
		x, y, err := core.ParsePointCoords(sel.Point, w, h)
		if err != nil {
			return 0, 0, nil, err
		}
		return float64(x), float64(y), nil, nil
	}

	info, err := d.findElementForTap(sel, optional, timeoutMs)
	if err != nil {
		return 0, 0, nil, err
	}
	if sel.Point != "" && info.Bounds.Width > 0 {
		px, py, perr := core.ParsePointCoords(sel.Point, info.Bounds.Width, info.Bounds.Height)
		if perr != nil {
			return 0, 0, nil, perr
		}
		return float64(info.Bounds.X + px), float64(info.Bounds.Y + py), info, nil
	}
	return float64(info.Bounds.X + info.Bounds.Width/2), float64(info.Bounds.Y + info.Bounds.Height/2), info, nil
}

// tapOnPointWithCoords handles point-based tap with either percentage ("85%, 50%") or absolute ("123, 456") coordinates.
func (d *Driver) tapOnPointWithCoords(point string) *core.CommandResult {
	width, height, err := d.screenSize()
	if err != nil {
		return errorResult(err, "Failed to get screen size")
	}

	x, y, err := core.ParsePointCoords(point, width, height)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Invalid point coordinates: %s", point))
	}

	if err := d.client.Tap(float64(x), float64(y)); err != nil {
		return errorResult(err, "Tap at point failed")
	}

	return successResult(fmt.Sprintf("Tapped at (%d, %d)", x, y), nil)
}

func (d *Driver) doubleTapOn(step *flow.DoubleTapOnStep) *core.CommandResult {
	info, err := d.findElementForTap(step.Selector, false, step.TimeoutMs)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Element not found: %s", selectorDesc(step.Selector)))
	}

	px, py, perr := core.PointInBounds(step.Selector.Point, info.Bounds)
	if perr != nil {
		return errorResult(perr, fmt.Sprintf("Invalid point coordinates: %v", perr))
	}
	x, y := float64(px), float64(py)

	if err := d.client.DoubleTap(x, y); err != nil {
		return errorResult(err, "Double tap failed")
	}

	return successResult("Double tapped element", info)
}

func (d *Driver) longPressOn(step *flow.LongPressOnStep) *core.CommandResult {
	info, err := d.findElementForTap(step.Selector, false, step.TimeoutMs)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Element not found: %s", selectorDesc(step.Selector)))
	}

	px, py, perr := core.PointInBounds(step.Selector.Point, info.Bounds)
	if perr != nil {
		return errorResult(perr, fmt.Sprintf("Invalid point coordinates: %v", perr))
	}
	x, y := float64(px), float64(py)

	duration := float64(step.DurationMs) / 1000.0
	if duration <= 0 {
		duration = 1.0 // default 1 second
	}

	if err := d.client.LongPress(x, y, duration); err != nil {
		return errorResult(err, "Long press failed")
	}

	return successResult("Long pressed element", info)
}

func (d *Driver) tapOnPoint(step *flow.TapOnPointStep) *core.CommandResult {
	var x, y float64

	// Handle Point field (percentage or absolute coordinates)
	if step.Point != "" {
		width, height, err := d.screenSize()
		if err != nil {
			return errorResult(err, "Failed to get screen size")
		}
		px, py, err := core.ParsePointCoords(step.Point, width, height)
		if err != nil {
			return errorResult(err, "Invalid point format")
		}
		x = float64(px)
		y = float64(py)
	} else {
		x = float64(step.X)
		y = float64(step.Y)
	}

	if step.DurationMs > 0 || step.LongPress {
		durationSec := float64(step.DurationMs) / 1000.0
		if durationSec <= 0 {
			durationSec = 1.0
		}
		if err := d.client.LongPress(x, y, durationSec); err != nil {
			return errorResult(err, fmt.Sprintf("Press at point for %.2fs failed", durationSec))
		}
		return successResult(fmt.Sprintf("Pressed at (%.0f, %.0f)", x, y), nil)
	}

	if err := d.client.Tap(x, y); err != nil {
		return errorResult(err, "Tap on point failed")
	}

	return successResult(fmt.Sprintf("Tapped at (%.0f, %.0f)", x, y), nil)
}

// Assert commands

func (d *Driver) assertVisible(step *flow.AssertVisibleStep) *core.CommandResult {
	if want, has, err := step.ExpectedCount(); err != nil {
		return errorResult(err, err.Error())
	} else if has {
		return d.assertVisibleCount(step, want)
	}

	info, err := d.findElement(step.Selector, step.IsOptional(), step.TimeoutMs)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Element not visible: %s", selectorDesc(step.Selector)))
	}

	msg := "Element is visible"
	if info != nil && info.MatchNote != "" {
		msg = "Element is visible (" + info.MatchNote + ")"
	}
	return successResult(msg, info)
}

// assertVisibleCount asserts that the selector matches exactly `want` visible
// elements. Counting needs the full page source (WDA's native find returns a
// single match), so this polls one snapshot per tick — the way assertNotVisible
// polls — until the expected count is observed or the deadline passes.
func (d *Driver) assertVisibleCount(step *flow.AssertVisibleStep, want int) *core.CommandResult {
	if step.Selector.HasRelativeSelector() {
		err := fmt.Errorf("count cannot be combined with relative selectors (below/above/childOf/…)")
		return errorResult(err, err.Error())
	}

	timeout := d.calculateTimeout(step.IsOptional(), step.TimeoutMs)
	ctx, cancel := context.WithTimeout(d.parentContext(), timeout)
	defer cancel()

	// lastSeen distinguishes "counted the wrong number" from "never managed to
	// read the screen" — the two need different failure messages.
	lastSeen := -1
	var lastErr error
	for {
		select {
		case <-ctx.Done():
			if lastSeen < 0 {
				if lastErr == nil {
					lastErr = ctx.Err()
				}
				return errorResult(lastErr, fmt.Sprintf(
					"Expected %d visible matches of %s, but could not read the screen: %v",
					want, selectorDesc(step.Selector), lastErr))
			}
			return errorResult(
				fmt.Errorf("expected %d matches, found %d", want, lastSeen),
				fmt.Sprintf("Expected %d visible matches of %s, found %d",
					want, selectorDesc(step.Selector), lastSeen))
		default:
			n, err := d.countVisibleMatchesOnce(step.Selector)
			if err != nil {
				lastErr = err
			} else {
				lastSeen = n
				if n == want {
					return successResult(fmt.Sprintf("%d elements visible", n), nil)
				}
			}
			time.Sleep(500 * time.Millisecond)
		}
	}
}

// countVisibleMatchesOnce takes one page-source snapshot and counts the
// selector's visible matches.
func (d *Driver) countVisibleMatchesOnce(sel flow.Selector) (int, error) {
	pageSource, err := d.source()
	if err != nil {
		return 0, err
	}
	allElements, err := ParsePageSource(pageSource)
	if err != nil {
		return 0, err
	}
	w, h := 0, 0
	if sw, sh, sizeErr := d.screenSize(); sizeErr == nil {
		w, h = sw, sh
	}
	return CountVisibleMatches(allElements, sel, w, h), nil
}

func (d *Driver) assertNotVisible(step *flow.AssertNotVisibleStep) *core.CommandResult {
	// Poll with quick checks, waiting for element to disappear.
	// Each check is a single lookup (no retries). If element is not found
	// at any point, we pass immediately. If still visible at timeout, fail.
	timeoutMs := step.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 5000
	}

	deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond)
	pollInterval := 500 * time.Millisecond

	for {
		info, err := d.findElementOnce(step.Selector)
		if err != nil || info == nil {
			return successResult("Element is not visible", nil)
		}

		if time.Now().After(deadline) {
			return errorResult(fmt.Errorf("element is visible"), fmt.Sprintf("Element should not be visible: %s", selectorDesc(step.Selector)))
		}

		time.Sleep(pollInterval)
	}
}

// Input commands

func (d *Driver) inputText(step *flow.InputTextStep) *core.CommandResult {
	text := step.Text
	if text == "" {
		return errorResult(fmt.Errorf("no text specified"), "No text to input")
	}

	// Check for non-ASCII characters (may cause input issues on some devices)
	unicodeWarning := ""
	if core.HasNonASCII(text) {
		unicodeWarning = " (warning: non-ASCII characters may not input correctly)"
	}

	class := ""

	// If selector provided, find the element and type directly into it
	if !step.Selector.IsEmpty() {
		info, err := d.findElement(step.Selector, step.IsOptional(), step.TimeoutMs)
		if err != nil {
			return errorResult(err, fmt.Sprintf("Element not found: %s", selectorDesc(step.Selector)))
		}
		class = info.Class
		// If we have element ID, send keys directly to the element.
		//
		// A failure here is not fatal: the resolved element may not accept keys
		// directly — an accessibility-collapsed container publishes as Other,
		// and WDA rejects send-keys on a non-text element — while the field
		// inside it types perfectly well once focused. So fall through to the
		// tap-and-type path rather than failing the step outright (#143).
		//
		// Only the first part names the element. WebDriverAgent taps an element
		// that does not report focus on every request to it, which would move
		// the caret, or go back to the first box of a code entry, mid-text. Once
		// the first part is in, falling back would type it twice.
		if info.ID != "" {
			typed, err := core.TypeParts(d.typingParts(class, text), func(part string) error {
				return d.client.ElementSendKeys(info.ID, part, d.typingFrequency)
			}, d.sendTypedKeys)
			if err == nil {
				return successResult(fmt.Sprintf("Entered text: %s%s", text, unicodeWarning), info)
			}
			if typed {
				return errorResult(err, "Input text failed")
			}
		}
		// Fallback: tap to focus first
		x := float64(info.Bounds.X + info.Bounds.Width/2)
		y := float64(info.Bounds.Y + info.Bounds.Height/2)
		if err := d.client.Tap(x, y); err != nil {
			return errorResult(err, "Failed to tap element before input")
		}
		time.Sleep(100 * time.Millisecond) // Wait for focus
	}

	// Wait for the keyboard to be ready, mirroring the wait in original
	// Maestro's InputTextRouteHandler.swift.
	//
	// Nothing to type into means these keys have nowhere to land, and typing
	// anyway is how text ends up somewhere other than the field the flow named
	// while the step still reports success — the failure #139 chased on
	// Android. Fail here instead, where the cause is still legible.
	if ok, observed := d.waitForTypingTarget(); !ok {
		err := fmt.Errorf("no keyboard appeared and no element took keyboard focus within 1s (%s)", observed)
		return errorResult(err, "inputText: "+err.Error()+
			" — the text would have been typed with nothing focused; check that the preceding tap focused a text field")
	}

	if err := d.typeText(class, text); err != nil {
		return errorResult(err, "Input text failed")
	}

	return successResult(fmt.Sprintf("Entered text: %s%s", text, unicodeWarning), nil)
}

// typingParts returns the requests text is typed in: its first character
// alone, then the rest (core.FirstCharacterAlone). An Apple TV gets the text as
// given in one request, and so do a picker wheel and a slider, which
// WebDriverAgent sets from the whole value. class is the element's type, empty
// when it is not known.
func (d *Driver) typingParts(class, text string) []string {
	if d.isTV || class == "XCUIElementTypePickerWheel" || class == "XCUIElementTypeSlider" {
		return []string{text}
	}
	return core.FirstCharacterAlone(text)
}

// typeText types text, in its typingParts, into whatever has keyboard focus.
func (d *Driver) typeText(class, text string) error {
	_, err := core.TypeParts(d.typingParts(class, text), d.sendTypedKeys, d.sendTypedKeys)
	return err
}

// sendTypedKeys sends one request of keys at the session's typing frequency.
func (d *Driver) sendTypedKeys(text string) error {
	return d.client.SendKeys(text, d.typingFrequency)
}

// waitForTypingTarget polls up to about a second for evidence that typed keys
// have somewhere to land, and reports whether it found any.
//
// Two signals count, and either alone is sufficient:
//
//   - an element reporting keyboard focus, via /element/active
//   - the software keyboard being on screen — iOS does not raise it unless
//     something holds first responder
//
// The keyboard signal is what makes this work on accessibility-collapsed
// hierarchies. When a container is itself marked as an accessibility element —
// a React Native View carrying `accessible` or an accessibilityLabel wrapped
// around a TextInput — iOS publishes only the parent, typed Other with the
// merged label, and no descendant reports hasKeyboardFocus. /element/active
// resolves through that property, so it finds nothing even though the field is
// genuinely focused and SendKeys reaches it. Requiring an active element
// therefore rejected flows that had always worked (#143); requiring only that
// *something* can receive the keys keeps the #139 protection without depending
// on the field being individually addressable.
// It also returns a short description of what it last observed when it finds
// nothing. Both signals failing is ambiguous from the outside — a query that
// errored looks exactly like one that legitimately reported nothing focused —
// and that ambiguity is what made the original report of #143 hard to act on.
// Saying which happened, and why, turns the next such report into a diagnosis.
func (d *Driver) waitForTypingTarget() (bool, string) {
	var observed string
	for i := 0; i < 5; i++ {
		if i > 0 {
			time.Sleep(200 * time.Millisecond)
		}

		// GetActiveElement reports "nothing is focused" as an error rather than
		// an empty id, and another caller depends on that, so the reason is
		// carried through as-is instead of being reinterpreted here.
		elemID, err := d.client.GetActiveElement()
		switch {
		case err == nil && elemID != "":
			return true, ""
		case err != nil:
			observed = fmt.Sprintf("active element unavailable (%v)", err)
		default:
			observed = "active element unavailable (empty reference)"
		}

		visible, kbErr := d.keyboardVisible()
		if visible {
			return true, ""
		}
		if kbErr != nil {
			observed += fmt.Sprintf("; keyboard query failed (%v)", kbErr)
		} else {
			observed += "; keyboard not on screen"
		}
	}
	return false, observed
}

// keyboardVisible reports whether the software keyboard is on screen.
func (d *Driver) keyboardVisible() (bool, error) {
	ids, err := d.client.FindElements("class chain", "**/XCUIElementTypeKeyboard")
	if err != nil {
		return false, err
	}
	return len(ids) > 0, nil
}

func (d *Driver) eraseText(step *flow.EraseTextStep) *core.CommandResult {
	chars := step.Characters
	if chars == 0 {
		chars = 50 // default
	}

	// Try optimized approach first (Clear or text replacement)
	// This is much faster than sending delete keys (3 HTTP calls vs N characters)
	elemID, err := d.client.GetActiveElement()
	if err == nil && elemID != "" {
		// Got active element - try to read its text
		currentText, textErr := d.client.ElementText(elemID)
		if textErr == nil {
			textLen := len([]rune(currentText)) // Use runes for proper Unicode handling

			// Case 1: Erase all text (or more than exists) - just Clear() in one shot
			if chars >= textLen || textLen == 0 {
				if clearErr := d.client.ElementClear(elemID); clearErr == nil {
					return successResult(fmt.Sprintf("Cleared %d characters", textLen), nil)
				}
				// Clear failed, fall through to delete key approach
			} else {
				// Case 2: Erase N chars from end - use text replacement
				runes := []rune(currentText)
				remaining := string(runes[:textLen-chars])

				if clearErr := d.client.ElementClear(elemID); clearErr == nil {
					if remaining != "" {
						if sendErr := d.typeText("", remaining); sendErr == nil {
							return successResult(fmt.Sprintf("Erased %d characters", chars), nil)
						}
						// Typing failed, fall through to delete key approach
					} else {
						// Remaining text is empty, Clear() already did the job
						return successResult(fmt.Sprintf("Erased %d characters", chars), nil)
					}
				}
				// Clear failed, fall through to delete key approach
			}
		}
		// ElementText failed (e.g., secure text field), fall through to delete key approach
	}
	// GetActiveElement failed, fall through to delete key approach

	// Fallback: Send all delete keys in a single request
	// WDA supports sending multiple backspace characters at once
	deleteStr := strings.Repeat("\b", chars)
	if err := d.client.SendKeys(deleteStr, d.typingFrequency); err != nil {
		return errorResult(err, "Erase text failed")
	}

	return successResult(fmt.Sprintf("Erased %d characters", chars), nil)
}

func (d *Driver) hideKeyboard(step *flow.HideKeyboardStep) *core.CommandResult {
	// iOS: tap outside to dismiss keyboard, or press Done button
	// Try pressing the "return" key (ignore error - keyboard might not be visible)
	_ = d.client.SendKeys("\n", 0)

	return successResult("Attempted to hide keyboard", nil)
}

func (d *Driver) acceptAlert(step *flow.AcceptAlertStep) *core.CommandResult {
	return d.waitForAlert(step.TimeoutMs, true)
}

func (d *Driver) dismissAlert(step *flow.DismissAlertStep) *core.CommandResult {
	return d.waitForAlert(step.TimeoutMs, false)
}

// waitForAlert polls for a system alert and accepts/dismisses it.
// If no alert appears within the timeout, succeeds silently.
func (d *Driver) waitForAlert(timeoutMs int, accept bool) *core.CommandResult {
	if timeoutMs <= 0 {
		timeoutMs = 5000
	}
	timeout := time.Duration(timeoutMs) * time.Millisecond
	ctx, cancel := context.WithTimeout(d.parentContext(), timeout)
	defer cancel()

	action := "accept"
	if !accept {
		action = "dismiss"
	}

	for {
		select {
		case <-ctx.Done():
			return successResult(fmt.Sprintf("No alert to %s", action), nil)
		default:
			var err error
			if accept {
				err = d.client.AcceptAlert()
			} else {
				err = d.client.DismissAlert()
			}
			if err == nil {
				return successResult(fmt.Sprintf("Alert %sed", action), nil)
			}
			time.Sleep(500 * time.Millisecond)
		}
	}
}

func (d *Driver) inputRandom(step *flow.InputRandomStep) *core.CommandResult {
	length := step.Length
	if length <= 0 {
		length = 10 // default
	}

	// Generate random data based on DataType
	var text string
	dataType := strings.ToUpper(step.DataType)
	switch dataType {
	case "EMAIL":
		text = randomEmail()
	case "NUMBER":
		text = randomNumber(length)
	case "PERSON_NAME":
		text = randomPersonName()
	default: // "TEXT" or empty
		text = randomString(length)
	}

	if err := d.typeText("", text); err != nil {
		return errorResult(err, "Input random text failed")
	}

	return &core.CommandResult{
		Success: true,
		Message: fmt.Sprintf("Entered random %s: %s", dataType, text),
		Data:    text,
	}
}

// Scroll/Swipe commands

func (d *Driver) scroll(step *flow.ScrollStep) *core.CommandResult {
	width, height, err := d.screenSize()
	if err != nil {
		return errorResult(err, "Failed to get screen size")
	}

	centerX := float64(width) / 2
	centerY := float64(height) / 2
	scrollDistance := float64(height) / 3

	// Scroll direction = content movement direction
	// "scroll down" means reveal content below, which requires swiping UP
	// Maestro: ScrollDirection.DOWN -> SwipeDirection.UP
	var fromX, fromY, toX, toY float64
	dir := strings.ToLower(step.Direction)
	switch dir {
	case "up":
		// Scroll up = reveal top content = swipe DOWN
		fromX, fromY = centerX, centerY-scrollDistance/2
		toX, toY = centerX, centerY+scrollDistance/2
	case "down":
		// Scroll down = reveal bottom content = swipe UP
		fromX, fromY = centerX, centerY+scrollDistance/2
		toX, toY = centerX, centerY-scrollDistance/2
	case "left":
		// Scroll left = reveal left content = swipe RIGHT
		fromX, fromY = centerX-scrollDistance/2, centerY
		toX, toY = centerX+scrollDistance/2, centerY
	case "right":
		// Scroll right = reveal right content = swipe LEFT
		fromX, fromY = centerX+scrollDistance/2, centerY
		toX, toY = centerX-scrollDistance/2, centerY
	default:
		return errorResult(fmt.Errorf("invalid direction: %s", step.Direction), "Invalid scroll direction")
	}

	// XCUITest's press-and-drag (the 0.3 s press, then a drag XCUITest
	// paces), which scroll has always sent: scroll's distance and pacing stay
	// as they were while swipe moves at the caller's speed.
	if err := d.client.DragFromTo(fromX, fromY, toX, toY, 0.3); err != nil {
		return errorResult(err, "Scroll failed")
	}

	return successResult(fmt.Sprintf("Scrolled %s", step.Direction), nil)
}

func (d *Driver) scrollUntilVisible(step *flow.ScrollUntilVisibleStep) *core.CommandResult {
	// `from:` confines the scroll to a container. Only the UIAutomator2 driver
	// implements it so far; refusing here is better than silently scrolling the
	// whole screen and leaving the flow author to wonder why.
	if !step.From.IsEmpty() {
		return errorResult(fmt.Errorf("unsupported option"), "scrollUntilVisible `from:` is not supported on this driver yet — it currently works on the uiautomator2 driver")
	}

	direction := strings.ToLower(step.Direction)
	if direction == "" {
		direction = "down"
	}

	maxScrolls := 20
	if step.MaxScrolls > 0 {
		maxScrolls = step.MaxScrolls
	}
	timeout := 30 * time.Second
	if step.TimeoutMs > 0 {
		timeout = time.Duration(step.TimeoutMs) * time.Millisecond
	}
	deadline := time.Now().Add(timeout)

	for i := 0; i < maxScrolls && time.Now().Before(deadline); i++ {
		info, err := d.findElement(step.Element, true, 1000)
		if err == nil && info != nil {
			// Found in the tree is not enough: an element half-hidden behind
			// the fold satisfies a bare find, and the tap that follows lands
			// wrong. Keep scrolling until enough of it is actually on screen.
			// With no screen size to compare against, accept the find as before.
			w, h, sizeErr := d.screenSize()
			if sizeErr != nil || core.MeetsVisibility(info.Bounds, w, h, step.VisibilityPercentage) {
				return successResult("Element found after scrolling", info)
			}
		}

		// Scroll
		scrollStep := &flow.ScrollStep{Direction: direction}
		result := d.scroll(scrollStep)
		if !result.Success {
			return result
		}

		time.Sleep(300 * time.Millisecond) // Wait for scroll animation
	}

	return errorResult(fmt.Errorf("element not found after scrolling"), fmt.Sprintf("Element not found: %s", selectorDesc(step.Element)))
}

func (d *Driver) swipe(step *flow.SwipeStep) *core.CommandResult {
	if d.isTV {
		return d.swipeTV(step)
	}
	width, height, err := d.screenSize()
	if err != nil {
		return errorResult(err, "Failed to get screen size")
	}

	var fromX, fromY, toX, toY float64

	// Coordinate swipe: "x, y" is points, "x%, y%" is percent of the screen.
	if step.Start != "" || step.End != "" {
		sx, sy, ex, ey, err := core.SwipePointCoords(step.Start, step.End, width, height)
		if err != nil {
			return errorResult(err, "Invalid swipe coordinates")
		}
		fromX, fromY, toX, toY = float64(sx), float64(sy), float64(ex), float64(ey)
	} else if step.StartX > 0 || step.StartY > 0 {
		// Direct pixel coordinates
		fromX = float64(step.StartX)
		fromY = float64(step.StartY)
		toX = float64(step.EndX)
		toY = float64(step.EndY)
	} else {
		// Direction-based swipe
		var areaX, areaY, areaW, areaH float64
		areaX, areaY = 0, 0
		areaW, areaH = float64(width), float64(height)

		// If selector specified, swipe within that element's bounds
		if step.Selector != nil && !step.Selector.IsEmpty() {
			info, err := d.findElement(*step.Selector, false, step.TimeoutMs)
			if err != nil {
				return errorResult(err, fmt.Sprintf("Element not found for swipe: %s", step.Selector.Describe()))
			}
			if info != nil && info.Bounds.Width > 0 {
				areaX = float64(info.Bounds.X)
				areaY = float64(info.Bounds.Y)
				areaW = float64(info.Bounds.Width)
				areaH = float64(info.Bounds.Height)
			}
		}

		// Swipe coordinates match Maestro iOS behavior:
		// LEFT:  90%→10% of width,  centered vertically
		// RIGHT: 10%→90% of width,  centered vertically
		// UP:    centered horizontally, 90%→10% of height
		// DOWN:  centered horizontally, 20%→90% of height
		dir := strings.ToLower(step.Direction)
		if step.Distance > 0 {
			// Explicit distance: centered swipe covering that fraction of the
			// area (screen or the anchored element's bounds).
			frac := step.Distance
			if frac > 1 {
				frac = 1
			}
			cx := areaX + areaW*0.5
			cy := areaY + areaH*0.5
			dxp := areaW * frac / 2
			dyp := areaH * frac / 2
			switch dir {
			case "up":
				fromX, fromY, toX, toY = cx, cy+dyp, cx, cy-dyp
			case "down":
				fromX, fromY, toX, toY = cx, cy-dyp, cx, cy+dyp
			case "left":
				fromX, fromY, toX, toY = cx+dxp, cy, cx-dxp, cy
			case "right":
				fromX, fromY, toX, toY = cx-dxp, cy, cx+dxp, cy
			default:
				return errorResult(fmt.Errorf("invalid direction: %s", step.Direction), "Invalid swipe direction")
			}
		} else {
			switch dir {
			case "up":
				fromX = areaX + areaW*0.5
				fromY = areaY + areaH*0.9
				toX = areaX + areaW*0.5
				toY = areaY + areaH*0.1
			case "down":
				fromX = areaX + areaW*0.5
				fromY = areaY + areaH*0.2
				toX = areaX + areaW*0.5
				toY = areaY + areaH*0.9
			case "left":
				fromX = areaX + areaW*0.9
				fromY = areaY + areaH*0.5
				toX = areaX + areaW*0.1
				toY = areaY + areaH*0.5
			case "right":
				fromX = areaX + areaW*0.1
				fromY = areaY + areaH*0.5
				toX = areaX + areaW*0.9
				toY = areaY + areaH*0.5
			default:
				return errorResult(fmt.Errorf("invalid direction: %s", step.Direction), "Invalid swipe direction")
			}
		}
	}

	// 300 ms when the step names none, as the Android drivers' `input swipe`.
	duration := 0.3
	if step.Duration > 0 {
		duration = float64(step.Duration) / 1000.0
	}

	if err := d.client.Swipe(fromX, fromY, toX, toY, duration); err != nil {
		return errorResult(err, "Swipe failed")
	}

	return successResult("Swipe completed", nil)
}

// Navigation commands

func (d *Driver) back(step *flow.BackStep) *core.CommandResult {
	// iOS doesn't have a hardware back button
	// Could try to find a back button in the UI
	return errorResult(fmt.Errorf("back not supported on iOS"), "iOS doesn't have a back button")
}

// unlockApp is the app wakeLockedScreen activates when it is given none:
// Settings is on every iPhone and iPad and has no side effects when opened.
const unlockApp = "com.apple.Preferences"

// wakeLockedScreen takes a phone with no passcode past its lock screen and
// StandBy. WDA's /wda/unlock presses home, which on a Face ID iPhone only
// wakes the lock screen (or StandBy, when the phone charges on its side), and
// its lock state is seeded only by a change notification, so on a WDA started
// after the lock it reports unlocked. An app activation through XCTest does
// unlock a phone with no passcode, so this activates app (which is then in
// front), or Settings when app is "" and then goes home. A passcode still
// stops it.
func (d *Driver) wakeLockedScreen(app string) error {
	return d.wakeLockedScreenWithin(context.Background(), app)
}

// wakeLockedScreenWithin is wakeLockedScreen that starts no step once ctx
// has ended, so a wake cut by its caller's bound leaves the screen alone.
// Home still follows a Settings launch that was already sent: it comes
// back milliseconds after the launch, long before another session could
// have put its own app in front, and leaving Settings in front would be
// worse.
func (d *Driver) wakeLockedScreenWithin(ctx context.Context, app string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	_ = d.client.Unlock() // wakes the screen; on a home-button iPhone it also unlocks
	if err := ctx.Err(); err != nil {
		return err
	}
	if app != "" {
		return d.client.LaunchApp(app)
	}
	if err := d.client.LaunchApp(unlockApp); err != nil {
		return err
	}
	return d.client.Home()
}

// WakeScreen wakes a locked passcode-less iPhone to its home screen
// (wakeLockedScreen with no app), starting a WebDriverAgent session first
// when there is none: the hub's maintenance session calls it
// (daemon.WDAWaker). Once ctx has ended it starts no further step
// (wakeLockedScreenWithin). A tvOS device has no lock screen to pass, so it
// is left alone.
func (d *Driver) WakeScreen(ctx context.Context) error {
	if d.isTV {
		return nil
	}
	if !d.client.HasSession() {
		if err := d.createSession(""); err != nil {
			return fmt.Errorf("failed to create WDA session: %w", err)
		}
	}
	return d.wakeLockedScreenWithin(ctx, "")
}

func (d *Driver) pressKey(step *flow.PressKeyStep) *core.CommandResult {
	if key := strings.ToLower(step.Key); key == "lock" || key == "unlock" {
		if d.isTV {
			return errorResult(fmt.Errorf("%s is not supported on tvOS", key), "Screen lock is only supported on iOS")
		}
		var err error
		if key == "lock" {
			err = d.client.Lock()
		} else if _, unlocked := d.screenUnlocked(); !unlocked {
			// WDA's own unlock only presses home: see wakeLockedScreen.
			// The session's app (launched or named, else the last one a
			// read showed) comes back to the front. An app other than
			// SpringBoard in front, or under one of its overlays (a system
			// alert), means the phone is unlocked: it is left alone, as at
			// session start.
			err = d.wakeLockedScreen(d.targetApp())
		}
		if err != nil {
			return errorResult(err, fmt.Sprintf("Screen %s failed", key))
		}
		locked, err := d.client.IsLocked()
		if err != nil {
			return errorResult(err, "Could not verify screen lock state")
		}
		if locked != (key == "lock") {
			return errorResult(fmt.Errorf("screen lock state did not change to %s; unlock does not bypass a passcode", key), "Unexpected screen lock state")
		}
		return successResult(fmt.Sprintf("Screen %sed (verified)", key), nil)
	}
	if d.isTV {
		if button := tvRemoteButton(step.Key); button != "" {
			if err := d.pressTVButton(button); err != nil {
				return errorResult(err, "Press TV remote button failed")
			}
			return successResult(fmt.Sprintf("Pressed %s", step.Key), nil)
		}
	}
	switch strings.ToLower(step.Key) {
	case "home":
		if err := d.client.Home(); err != nil {
			return errorResult(err, "Press home failed")
		}
	case "volumeup", "volume_up":
		if err := d.client.PressButton("volumeUp"); err != nil {
			return errorResult(err, "Press volume up failed")
		}
	case "volumedown", "volume_down":
		if err := d.client.PressButton("volumeDown"); err != nil {
			return errorResult(err, "Press volume down failed")
		}
	default:
		// maestro-d: arrows and escape are hardware keys, sent with typeKey.
		if name := iosHardwareKey(step.Key); name != "" {
			if err := d.client.KeyboardInput(name); err != nil {
				if typeKeyUnsupported(err) {
					return core.UnsupportedResult(fmt.Sprintf("pressKey %s: this device cannot send hardware keys (XCUITest's typeKey needs iOS or iPadOS 17 and a WebDriverAgent built with Xcode 15 or later): %v", step.Key, err))
				}
				return errorResult(err, fmt.Sprintf("Press %s failed", step.Key))
			}
		} else if keyChar := iosKeyboardKey(step.Key); keyChar != "" {
			if err := d.client.SendKeys(keyChar, 0); err != nil {
				return errorResult(err, fmt.Sprintf("Press %s failed", step.Key))
			}
		} else {
			return errorResult(fmt.Errorf("unknown key: %s", step.Key), "Unknown key")
		}
	}

	return successResult(fmt.Sprintf("Pressed %s", step.Key), nil)
}

// iosHardwareKey maps the arrow keys and escape to the XCUIKeyboardKey
// names typeKey takes, or "" for any other key. (maestro-d)
func iosHardwareKey(name string) string {
	switch strings.ToLower(name) {
	case "up", "dpad_up", "arrowup", "arrow_up":
		return "XCUIKeyboardKeyUpArrow"
	case "down", "dpad_down", "arrowdown", "arrow_down":
		return "XCUIKeyboardKeyDownArrow"
	case "left", "dpad_left", "arrowleft", "arrow_left":
		return "XCUIKeyboardKeyLeftArrow"
	case "right", "dpad_right", "arrowright", "arrow_right":
		return "XCUIKeyboardKeyRightArrow"
	case "escape", "esc":
		return "XCUIKeyboardKeyEscape"
	}
	return ""
}

// typeKeyUnsupported reports whether WebDriverAgent refused typeKey itself:
// the device's iOS predates it, or the build has no keyboardInput route.
func typeKeyUnsupported(err error) bool {
	msg := err.Error()
	return strings.Contains(msg, "typeKey API is only supported") || strings.Contains(msg, "Unhandled endpoint")
}

// iosKeyboardKey maps keyboard key names to the character to send via WDA SendKeys.
// Returns empty string if the name is not a recognized keyboard key.
func iosKeyboardKey(name string) string {
	switch strings.ToLower(name) {
	case "return", "enter":
		return "\n"
	case "tab":
		return "\t"
	case "delete", "backspace":
		return "\b"
	case "space":
		return " "
	default:
		return ""
	}
}

// App lifecycle

func (d *Driver) launchApp(step *flow.LaunchAppStep) *core.CommandResult {
	// The launched app may come up in another interface orientation.
	defer d.invalidateViewport()

	bundleID := step.AppID
	if bundleID == "" {
		return errorResult(fmt.Errorf("bundleID required"), "Bundle ID is required for launchApp")
	}

	// Clear state and apply permissions
	// On simulator: overlap uninstall+install with permission resets for speed
	permissions := step.Permissions
	if d.udid != "" && len(permissions) == 0 {
		permissions = map[string]string{"all": "allow"}
	}
	needPerms := d.udid != "" && d.info.IsSimulator && !hasAllValue(permissions, "unset")

	if step.ClearState {
		_ = d.terminateApp(bundleID)

		if needPerms {
			// Run uninstall+install and permission resets concurrently
			allPerms := getIOSPermissions()
			var wg sync.WaitGroup
			var clearResult *core.CommandResult

			wg.Add(1)
			go func() {
				defer wg.Done()
				clearResult = d.clearAppState(bundleID)
			}()

			wg.Add(len(allPerms))
			for _, perm := range allPerms {
				go func(p string) {
					defer wg.Done()
					_ = d.resetIOSPermission(bundleID, p)
				}(perm)
			}
			wg.Wait()

			if clearResult != nil && !clearResult.Success {
				return clearResult
			}

			// Grant permissions after install completes
			var applyList []struct{ perm, action string }
			for name, value := range permissions {
				lower := strings.ToLower(value)
				if lower == "unset" {
					continue // already reset above; leave it "not determined"
				}
				if !iosPermissionValueSupported(name, lower) {
					logger.Warn("launchApp: ignoring unsupported value %q for permission %q", value, name)
					continue
				}
				if strings.ToLower(name) == "all" {
					for _, perm := range allPerms {
						applyList = append(applyList, struct{ perm, action string }{perm, lower})
					}
				} else {
					for _, perm := range resolveIOSPermissionShortcut(name) {
						applyList = append(applyList, struct{ perm, action string }{perm, lower})
					}
				}
			}
			wg.Add(len(applyList))
			for _, item := range applyList {
				go func(p, a string) {
					defer wg.Done()
					_ = d.applyIOSPermission(bundleID, p, a)
				}(item.perm, item.action)
			}
			wg.Wait()
		} else {
			if result := d.clearAppState(bundleID); !result.Success {
				return result
			}
		}
	} else if needPerms {
		allPerms := getIOSPermissions()
		var wg sync.WaitGroup
		wg.Add(len(allPerms))
		for _, perm := range allPerms {
			go func(p string) {
				defer wg.Done()
				_ = d.resetIOSPermission(bundleID, p)
			}(perm)
		}
		wg.Wait()

		var applyList []struct{ perm, action string }
		for name, value := range permissions {
			lower := strings.ToLower(value)
			if lower == "unset" {
				continue // already reset above; leave it "not determined"
			}
			if !iosPermissionValueSupported(name, lower) {
				logger.Warn("launchApp: ignoring unsupported value %q for permission %q", value, name)
				continue
			}
			if strings.ToLower(name) == "all" {
				for _, perm := range allPerms {
					applyList = append(applyList, struct{ perm, action string }{perm, lower})
				}
			} else {
				for _, perm := range resolveIOSPermissionShortcut(name) {
					applyList = append(applyList, struct{ perm, action string }{perm, lower})
				}
			}
		}
		wg.Add(len(applyList))
		for _, item := range applyList {
			go func(p, a string) {
				defer wg.Done()
				_ = d.applyIOSPermission(bundleID, p, a)
			}(item.perm, item.action)
		}
		wg.Wait()
	}

	// Reset simulator keychain if requested — after clearState so a reinstall
	// can't race, before launch so the app starts with a clean keychain.
	// No-op with a warning on real devices (keychain can't be reset there).
	if step.ClearKeychain {
		if r := d.resetKeychain(); !r.Success {
			logger.Warn("launchApp: clearKeychain skipped: %s", r.Message)
		}
	}

	if d.udid != "" {
		d.alertAction = resolveAlertAction(permissions)
	}

	// Convert arguments map to iOS launch arguments format
	var launchArgs []string
	launchEnv := make(map[string]string)

	// Populate launchEnv from environment field
	for key, value := range step.Environment {
		launchEnv[key] = value
	}

	// Populate launchArgs and launchEnv from arguments field
	if len(step.Arguments) > 0 {
		for key, value := range step.Arguments {
			var strVal string
			switch v := value.(type) {
			case string:
				strVal = v
			case bool:
				if v {
					strVal = "true"
				} else {
					strVal = "false"
				}
			default:
				strVal = fmt.Sprint(v)
			}
			launchArgs = append(launchArgs, fmt.Sprintf("-%s", key), strVal)
			// Also set as environment variable so the app can read via ProcessInfo.environment
			launchEnv[key] = strVal
		}
	}

	// stopApp: true asks for a fresh process. WDA's launch only activates
	// an app that is already running, so it must be terminated first.
	stopFirst := step.StopApp != nil && *step.StopApp

	// maestro-d: setTextSize relaunches this launch, and while a size is
	// set on a physical iPhone every launch carries it (textsize.go).
	d.lastLaunch = launchRecord{bundleID: bundleID, args: launchArgs, env: launchEnv}
	launchArgs = d.withTextSizeArg(bundleID, launchArgs)

	d.SetExpectedApp(bundleID)
	return d.launchInSession(bundleID, launchArgs, launchEnv, stopFirst, false)
}

// launchInSession launches bundleID in WDA's session, creating the session
// (which launches the app) when there is none. When WDA no longer knows the
// session (it restarted after the session started), it drops the session
// and launches once more in a new one; retried marks that second try.
func (d *Driver) launchInSession(bundleID string, launchArgs []string, launchEnv map[string]string, stopFirst, retried bool) *core.CommandResult {
	hasArgs := len(launchArgs) > 0 || len(launchEnv) > 0

	// If no session exists, create one (which also launches the app)
	newSession := false
	if !d.client.HasSession() {
		if err := d.createSession(bundleID); err != nil {
			return errorResult(err, fmt.Sprintf("Failed to create session for app: %s", bundleID))
		}
		newSession = true
	}

	// Always update settings — ensures alert config is correct even when
	// reusing a session from a previous flow with different permissions.
	sessionSettings := map[string]interface{}{
		"shouldWaitForQuiescence": false,
		"waitForIdleTimeout":      0,
		"defaultAlertAction":      d.alertAction,
	}
	if d.alertAction == "accept" {
		sessionSettings["acceptAlertButtonSelector"] = "**/XCUIElementTypeButton[`label BEGINSWITH[c] 'Allow' OR label ==[c] 'OK'`]"
	} else if d.alertAction == "dismiss" {
		sessionSettings["dismissAlertButtonSelector"] = "**/XCUIElementTypeButton[`label CONTAINS[c] 'Don't Allow' OR label CONTAINS[c] 'Dont Allow'`]"
	}
	_ = d.client.UpdateSettings(sessionSettings)

	// If we just created a session and no args needed, we're done
	// (CreateSession already launched the app)
	if newSession && !hasArgs {
		return successResult(fmt.Sprintf("Launched app: %s", bundleID), nil)
	}

	// Terminate the app first so WDA calls launch (not activate), which
	// arguments/environment and stopApp need to take effect.
	if hasArgs || stopFirst {
		_ = d.client.TerminateApp(bundleID)
	}

	// Launch the app (with or without args)
	if err := d.client.LaunchAppWithArgs(bundleID, launchArgs, launchEnv); err != nil {
		if !newSession && !retried && isSessionGone(err) {
			logger.Warn("WDA: session %s is gone (%v); starting a new session for launchApp", d.client.SessionID(), err)
			d.client.ClearSession()
			return d.launchInSession(bundleID, launchArgs, launchEnv, stopFirst, true)
		}
		return errorResult(err, fmt.Sprintf("Failed to launch app: %s", bundleID))
	}

	return successResult(fmt.Sprintf("Launched app: %s", bundleID), nil)
}

// isSessionGone reports whether WDA answered that it does not know the
// session (HTTP 404, "invalid session id").
func isSessionGone(err error) bool {
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "session does not exist") || strings.Contains(msg, "invalid session id")
}

func (d *Driver) stopApp(step *flow.StopAppStep) *core.CommandResult {
	bundleID := step.AppID
	if bundleID == "" {
		return errorResult(fmt.Errorf("bundleID required"), "Bundle ID is required for stopApp")
	}

	if err := d.terminateApp(bundleID); err != nil {
		return errorResult(err, fmt.Sprintf("Failed to stop app: %s", bundleID))
	}

	return successResult(fmt.Sprintf("Stopped app: %s", bundleID), nil)
}

func (d *Driver) killApp(step *flow.KillAppStep) *core.CommandResult {
	bundleID := step.AppID
	if bundleID == "" {
		return errorResult(fmt.Errorf("bundleID required"), "Bundle ID is required for killApp")
	}

	if err := d.terminateApp(bundleID); err != nil {
		return errorResult(err, fmt.Sprintf("Failed to kill app: %s", bundleID))
	}

	return successResult(fmt.Sprintf("Killed app: %s", bundleID), nil)
}

// terminateApp terminates an app via WDA session if available, otherwise falls back
// to xcrun simctl terminate (simulators) or devicectl (real devices).
// This handles the case where stopApp/killApp is called before any launchApp
// (e.g. "- stopApp" as the first step in a flow).
func (d *Driver) terminateApp(bundleID string) error {
	if d.client.HasSession() {
		return d.client.TerminateApp(bundleID)
	}

	// No WDA session — fall back to device-level terminate
	if d.info != nil && d.info.IsSimulator {
		cmd := exec.Command("xcrun", "simctl", "terminate", d.udid, bundleID)
		if output, err := cmd.CombinedOutput(); err != nil {
			// Ignore errors — app might not be running
			logger.Debug("simctl terminate %s: %v: %s", bundleID, err, string(output))
		}
		return nil
	}

	// Real device without session — nothing we can do, succeed silently.
	// The next launchApp will create a session and handle it.
	logger.Debug("no WDA session for terminateApp on real device, skipping")
	return nil
}

func (d *Driver) clearState(step *flow.ClearStateStep) *core.CommandResult {
	bundleID := step.AppID
	if bundleID == "" {
		return errorResult(fmt.Errorf("bundleID required"), "Bundle ID is required for clearState")
	}

	// Terminate app first
	_ = d.terminateApp(bundleID)

	return d.clearAppState(bundleID)
}

// clearAppState uninstalls and reinstalls an app to clear its state.
//   - Simulator: auto-discovers the installed .app via `simctl get_app_container`
//     when --app-file isn't provided (or when it points inside the live sim
//     container, which would be deleted by the uninstall step). Matches
//     Maestro CLI's auto-stage behavior so flows like `- clearState` work
//     without any extra flags.
//   - Real device: Apple seals the .app on device, with no public API to
//     extract it back to the host, so the reinstall needs the build: the
//     --app-file, else (maestro-d) the build the daemon's installApp last
//     installed for this app on this device.
func (d *Driver) clearAppState(bundleID string) *core.CommandResult {
	if d.info.IsSimulator {
		return d.clearAppStateSimulator(bundleID)
	}
	appFile := d.appFile
	if appFile == "" && d.buildSource != nil {
		appFile = d.buildSource(bundleID)
	}
	if appFile == "" && d.buildSource != nil {
		return errorResult(fmt.Errorf("clearState on a physical iOS device needs the build of %s: install it on this device with installApp (url and appId) first", bundleID),
			"clearState on a physical iOS device reinstalls the app from the build installApp last installed on it, "+
				"and this device's hub keeps none for "+bundleID+": run installApp with its url and appId first")
	}
	if appFile == "" {
		return errorResult(fmt.Errorf("clearState on real iOS devices requires --app-file"),
			"clearState on real iOS devices requires --app-file — the installed bundle "+
				"isn't reachable from the host. On simulators no flag is needed.\n"+
				"Usage: maestro-runner --app-file <path-to-ipa-or-app> --platform ios test <flow-files>")
	}
	return d.clearAppStateDevice(bundleID, appFile)
}

func (d *Driver) clearAppStateSimulator(bundleID string) *core.CommandResult {
	appFile, cleanup, err := d.resolveSimAppFile(bundleID)
	if err != nil {
		return errorResult(err, fmt.Sprintf("clearState: %v", err))
	}
	if cleanup != nil {
		defer cleanup()
	}

	cmd := exec.Command("xcrun", "simctl", "uninstall", d.udid, bundleID)
	if output, err := cmd.CombinedOutput(); err != nil {
		return errorResult(fmt.Errorf("simctl uninstall failed: %w: %s", err, string(output)),
			"Failed to uninstall app on simulator")
	}

	cmd = exec.Command("xcrun", "simctl", "install", d.udid, appFile)
	if output, err := cmd.CombinedOutput(); err != nil {
		return errorResult(fmt.Errorf("simctl install failed: %w: %s", err, string(output)),
			"Failed to reinstall app on simulator")
	}

	return successResult(fmt.Sprintf("Cleared state for %s (uninstall+reinstall)", bundleID), nil)
}

// resolveSimAppFile returns the .app path to feed into `simctl install` after
// uninstall, plus an optional cleanup closure for any temp staging directory.
//
// The selection logic:
//  1. --app-file points to an external location (not inside this sim's
//     container) → use it as-is, no staging. Same speed as before.
//  2. --app-file is empty OR points inside /CoreSimulator/Devices/<udid>/ →
//     discover the installed .app via `simctl get_app_container <udid> <id>`
//     and stage a copy to a temp dir. The uninstall step would otherwise
//     delete the path before install reads it.
//
// Staging uses APFS clone (`cp -c`) — sim container and `os.MkdirTemp` both
// land on the same APFS volume, so the copy is effectively zero-cost. Falls
// back to `cp -R` if clone isn't supported.
func (d *Driver) resolveSimAppFile(bundleID string) (string, func(), error) {
	containerMarker := fmt.Sprintf("/CoreSimulator/Devices/%s/", d.udid)
	pointsAtLiveContainer := d.appFile != "" && strings.Contains(d.appFile, containerMarker)

	if d.appFile != "" && !pointsAtLiveContainer {
		return d.appFile, nil, nil
	}

	installed, err := d.simulatorInstalledAppPath(bundleID)
	if err != nil {
		if d.appFile == "" {
			return "", nil, fmt.Errorf("could not locate installed app for %s on simulator: %w (provide --app-file or install the app first)", bundleID, err)
		}
		// Fall back to the user-supplied --app-file even though it looked
		// like a container path; let `simctl install` produce the actual
		// error if it really is unreachable.
		return d.appFile, nil, nil
	}

	tmpDir, err := os.MkdirTemp("", "maestro-runner-clearstate-*")
	if err != nil {
		return "", nil, fmt.Errorf("create temp dir for clearState staging: %w", err)
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }

	staged := filepath.Join(tmpDir, filepath.Base(installed))
	if err := stageAppBundle(installed, staged); err != nil {
		cleanup()
		return "", nil, fmt.Errorf("stage app bundle for clearState: %w", err)
	}
	return staged, cleanup, nil
}

// simulatorInstalledAppPath returns the .app bundle path for the installed
// app, via `xcrun simctl get_app_container <udid> <bundleID>`. Returns an
// error when the app isn't installed or simctl fails.
func (d *Driver) simulatorInstalledAppPath(bundleID string) (string, error) {
	cmd := exec.Command("xcrun", "simctl", "get_app_container", d.udid, bundleID)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("simctl get_app_container: %w", err)
	}
	path := strings.TrimSpace(string(out))
	if path == "" {
		return "", fmt.Errorf("simctl returned empty container path")
	}
	return path, nil
}

// stageAppBundle copies a .app bundle from src to dst, preferring APFS
// clone-on-write (cp -c) for near-zero-cost staging on modern macOS. Falls
// back to a plain recursive copy if clone isn't supported (e.g. cross-volume).
func stageAppBundle(src, dst string) error {
	if err := exec.Command("cp", "-c", "-R", src, dst).Run(); err == nil {
		return nil
	}
	if out, err := exec.Command("cp", "-R", src, dst).CombinedOutput(); err != nil {
		return fmt.Errorf("cp -R %s %s: %w: %s", src, dst, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// clearKeychain handles the standalone clearKeychain step. Unsupported on
// real devices (iOS keychain is sandboxed and can't be reset via public API).
func (d *Driver) clearKeychain(_ *flow.ClearKeychainStep) *core.CommandResult {
	return d.resetKeychain()
}

// resetKeychain runs `xcrun simctl keychain <udid> reset` on the simulator.
// Shared by the standalone step and the launchApp clearKeychain: true option.
func (d *Driver) resetKeychain() *core.CommandResult {
	if !d.info.IsSimulator {
		return &core.CommandResult{
			Success: false,
			Error:   fmt.Errorf("clearKeychain is not supported on real iOS devices"),
			Message: "clearKeychain requires an iOS Simulator — the iOS keychain is sandboxed on real devices and cannot be reset programmatically. Use clearState to reinstall the app, which drops its keychain entries.",
		}
	}
	if d.udid == "" {
		return errorResult(fmt.Errorf("simulator UDID required"), "clearKeychain requires a booted simulator")
	}
	cmd := exec.Command("xcrun", "simctl", "keychain", d.udid, "reset")
	if output, err := cmd.CombinedOutput(); err != nil {
		return errorResult(fmt.Errorf("simctl keychain reset failed: %w: %s", err, string(output)),
			"Failed to reset simulator keychain")
	}
	return successResult("Simulator keychain reset", nil)
}

func (d *Driver) clearAppStateDevice(bundleID, appFile string) *core.CommandResult {
	// Uninstall via xcrun devicectl (uses remoted, doesn't disrupt usbmuxd port forwarding)
	cmd := execCommand("xcrun", "devicectl", "device", "uninstall", "app",
		"--device", d.udid, bundleID)
	if output, err := cmd.CombinedOutput(); err != nil {
		return errorResult(fmt.Errorf("devicectl uninstall failed: %w: %s", err, string(output)),
			"Failed to uninstall app on device")
	}

	// Reinstall via xcrun devicectl
	cmd = execCommand("xcrun", "devicectl", "device", "install", "app",
		"--device", d.udid, appFile)
	if output, err := cmd.CombinedOutput(); err != nil {
		return errorResult(fmt.Errorf("devicectl install failed: %w: %s", err, string(output)),
			"Failed to reinstall app on device")
	}

	return successResult(fmt.Sprintf("Cleared state for %s (uninstall+reinstall)", bundleID), nil)
}

// Clipboard

func (d *Driver) copyTextFrom(step *flow.CopyTextFromStep) *core.CommandResult {
	info, err := d.findElement(step.Selector, false, step.TimeoutMs)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Element not found: %s", selectorDesc(step.Selector)))
	}

	return &core.CommandResult{
		Success: true,
		Message: fmt.Sprintf("Copied text: %s", info.Text),
		Data:    info.Text,
		Element: info,
	}
}

// pasteFirstWait is how long pasteText waits for the edit menu after its
// first tap, which only moves the caret when it was elsewhere; pasteMenuWait
// how long it waits after the second tap (on the caret, which opens the
// menu) and after the long press; pastePoll how often it looks; and
// pasteLongPressSec how long the long press holds.
var (
	pasteFirstWait    = time.Second
	pasteMenuWait     = 2 * time.Second
	pastePoll         = 200 * time.Millisecond
	pasteLongPressSec = 1.0
)

// pasteItemChains find the edit menu's Paste item, among menu items only:
// a button an app shows itself, even one labelled "Paste", is a Button,
// never a MenuItem, and menu items exist only while a menu is open. The
// first finds it by its icon, the SF Symbol doc.on.clipboard, which iOS 26
// shows in it whatever the device's language (recorded in English in
// testdata/ios26-edit-menu.json and in German, "Einsetzen", in
// testdata/ios26-edit-menu-de.json); the second by its English label, for a
// menu without icons.
var pasteItemChains = []string{
	"**/XCUIElementTypeMenuItem[$type == 'XCUIElementTypeImage' AND name == 'doc.on.clipboard'$]",
	"**/XCUIElementTypeMenuItem[`label == 'Paste'`]",
}

// menuItemChain finds every item of an open menu; keyboardChain the
// software keyboard.
const (
	menuItemChain = "**/XCUIElementTypeMenuItem"
	keyboardChain = "**/XCUIElementTypeKeyboard"
)

// pasteText's failures when no gesture showed a Paste item: an edit menu
// without one, or no menu at all.
var (
	errNoPasteItem = errors.New("the edit menu opened without a Paste item: the pasteboard is empty, " +
		"or the menu shows no paste icon (iOS before 26) and the device's language is not English, " +
		"where the item is found by its English label")
	errNoEditMenu = errors.New("no edit menu opened in the focused field after a tap, a second tap and a long press: " +
		"iOS shows none when it has nothing to offer (an empty field and an empty pasteboard), " +
		"or the gestures did not land in the field")
	errFieldHidden = errors.New("the focused field is not on screen above the keyboard; scroll it into view first")
)

// pasteEndInset is how far inside the field's visible trailing edge
// pasteText's gestures land; pasteButtonClear is how far left of the centre
// of a button inside a one-line field's trailing half (a clear, dictation
// or reveal button) they stay: half the 44-point target iOS gives such a
// button, which answers taps outside its frame (the dictation button of
// Settings' search field took one 10 points left of it), and 8 more.
const (
	pasteEndInset    = 44.0
	pasteButtonClear = 30.0
)

// pasteButtonsPredicate finds the buttons inside a one-line field, of which
// pasteText reads at most pasteMaxButtons; pasteButtonFields are the
// element types it looks in (a web view region, a cell or a text view has
// no buttons of its own to stay clear of, and may hold many).
const (
	pasteButtonsPredicate = "type == 'XCUIElementTypeButton'"
	pasteMaxButtons       = 3
)

var pasteButtonFields = map[string]bool{
	"XCUIElementTypeTextField":       true,
	"XCUIElementTypeSearchField":     true,
	"XCUIElementTypeSecureTextField": true,
}

// pasteRegion is the part of the field at x, y, w, h that pasteText may
// touch: clipped to the screen (screenW x screenH, unclipped when unknown)
// and to above the software keyboard's top (kbTop, 0 when none shows). It
// reports false when nothing of the field is left.
func pasteRegion(x, y, w, h, screenW, screenH, kbTop int) (int, int, int, int, bool) {
	left, top, right, bottom := x, y, x+w, y+h
	left, top = max(left, 0), max(top, 0)
	if screenW > 0 && screenH > 0 {
		right, bottom = min(right, screenW), min(bottom, screenH)
	}
	if kbTop > 0 {
		bottom = min(bottom, kbTop)
	}
	if right-left < 1 || bottom-top < 1 {
		return 0, 0, 0, 0, false
	}
	return left, top, right - left, bottom - top, true
}

// pastePoint is where pasteText taps (and long-presses) the visible part of
// a focused field, x, y, w, h (pasteRegion), whose buttons are centred at
// the x of buttonCentres: pasteEndInset inside its right edge (at most
// halfway across), and pasteButtonClear left of the leftmost button in its
// right half (but never outside the field); on its middle line, or, when
// it is taller than 44 points, 22 points above its visible bottom. The
// caret goes where iOS puts it for a tap there: after the text when the
// text ends before that point (an empty field, a short left-to-right
// value), else at the word boundary nearest the point.
func pastePoint(x, y, w, h int, buttonCentres []float64) (float64, float64) {
	left, width := float64(x), float64(w)
	px := left + width - math.Min(pasteEndInset, width/2)
	for _, c := range buttonCentres {
		if c > left+width/2 {
			px = math.Min(px, c-pasteButtonClear)
		}
	}
	px = math.Max(px, left+math.Min(8, width/2))
	py := float64(y) + float64(h) - math.Min(float64(h)/2, pasteEndInset/2)
	return px, py
}

// fieldButtonCentres returns the x of the centre of each button inside a
// one-line field (pasteButtonFields), at most pasteMaxButtons of them; none
// for any other element or when they cannot be read.
func (d *Driver) fieldButtonCentres(elemID string) []float64 {
	if typ, err := d.client.ElementName(elemID); err != nil || !pasteButtonFields[typ] {
		return nil
	}
	ids, err := d.client.FindChildElements(elemID, "predicate string", pasteButtonsPredicate)
	if err != nil {
		return nil
	}
	var centres []float64
	for _, id := range ids[:min(len(ids), pasteMaxButtons)] {
		if bx, _, bw, _, err := d.client.ElementRect(id); err == nil {
			centres = append(centres, float64(bx)+float64(bw)/2)
		}
	}
	return centres
}

// keyboardTop returns the y of the software keyboard's top edge, or 0 when
// no keyboard shows or it cannot be read.
func (d *Driver) keyboardTop() int {
	ids, err := d.client.FindElements("class chain", keyboardChain)
	if err != nil || len(ids) == 0 {
		return 0
	}
	_, y, _, h, err := d.client.ElementRect(ids[0])
	if err != nil || h <= 0 {
		return 0
	}
	return y
}

// pasteText pastes the device pasteboard into the focused field the way a
// user does: it taps the visible part of the field (pasteRegion: on
// screen and above the keyboard) near its right end, short of a clear or
// dictation button in it (pastePoint). A tap that moved the caret opens no
// menu, so after pasteFirstWait it taps the same point again, on the caret,
// which does; if still none opened, it long-presses there. It then taps the
// menu's Paste item (pasteItemChains). The paste goes where the tap left the
// caret: after the text only when the text ends before the tap point.
// A paste the user starts from the edit menu never raises iOS's "Allow
// Paste" prompt. Data is the field's value read back. (The executor types a
// flow's copiedText itself and only reaches this step when it has none.)
func (d *Driver) pasteText(_ *flow.PasteTextStep) *core.CommandResult {
	if d.isTV {
		return errorResult(fmt.Errorf("pasteText not supported via WDA on tvOS"), "tvOS has no edit menu to paste with")
	}
	elemID, err := d.client.GetActiveElement()
	if err != nil {
		return errorResult(err, "No focused element to paste into")
	}
	x, y, w, h, err := d.client.ElementRect(elemID)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to read the focused element's bounds: %v", err))
	}
	screenW, screenH, _ := d.screenSize()
	rx, ry, rw, rh, ok := pasteRegion(x, y, w, h, screenW, screenH, d.keyboardTop())
	if !ok {
		return errorResult(errFieldHidden, errFieldHidden.Error())
	}
	cx, cy := pastePoint(rx, ry, rw, rh, d.fieldButtonCentres(elemID))
	if err := d.client.Tap(cx, cy); err != nil {
		return errorResult(err, fmt.Sprintf("Failed to tap the focused element: %v", err))
	}
	item := d.waitForPasteItem(pasteFirstWait)
	if item == "" {
		if err := d.client.Tap(cx, cy); err != nil {
			return errorResult(err, fmt.Sprintf("Failed to tap the focused element: %v", err))
		}
		item = d.waitForPasteItem(pasteMenuWait)
	}
	if item == "" {
		if err := d.client.LongPress(cx, cy, pasteLongPressSec); err != nil {
			return errorResult(err, fmt.Sprintf("Failed to long-press the focused element: %v", err))
		}
		item = d.waitForPasteItem(pasteMenuWait)
	}
	if item == "" {
		if ids, err := d.client.FindElements("class chain", menuItemChain); err == nil && len(ids) > 0 {
			return errorResult(errNoPasteItem, errNoPasteItem.Error())
		}
		return errorResult(errNoEditMenu, errNoEditMenu.Error())
	}
	if err := d.client.ElementClick(item); err != nil {
		return errorResult(err, fmt.Sprintf("Failed to tap Paste: %v", err))
	}
	result := successResult("Pasted the device pasteboard", nil)
	if value, err := d.client.ElementAttribute(elemID, "value"); err == nil {
		result.Data = value
	}
	return result
}

// waitForPasteItem looks for the edit menu's Paste item (pasteItemChains)
// for up to wait and returns its element id, or "" when none appeared.
func (d *Driver) waitForPasteItem(wait time.Duration) string {
	ctx, cancel := context.WithTimeout(d.parentContext(), wait)
	defer cancel()
	for {
		for _, chain := range pasteItemChains {
			if ids, err := d.client.FindElements("class chain", chain); err == nil && len(ids) > 0 {
				return ids[0]
			}
		}
		select {
		case <-ctx.Done():
			return ""
		case <-time.After(pastePoll):
		}
	}
}

// setClipboard writes the text to the device pasteboard through
// WebDriverAgent (writePasteboard) and keeps it for GetState.
func (d *Driver) setClipboard(step *flow.SetClipboardStep) *core.CommandResult {
	if d.isTV {
		return errorResult(fmt.Errorf("setClipboard not supported via WDA on tvOS"), "tvOS has no pasteboard WebDriverAgent can write")
	}
	if step.Text == "" {
		return errorResult(fmt.Errorf("no text specified"), "setClipboard requires text")
	}
	note, err := d.writePasteboard(step.Text)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to set clipboard: %v", err))
	}
	d.clipboard = step.Text
	msg := fmt.Sprintf("Set clipboard to: %s", step.Text)
	if note != "" {
		msg += " (" + note + ")"
	}
	return successResult(msg, nil)
}

// defaultRunnerApp is WebDriverAgent's runner app when it is built with its
// own bundle identifier.
const defaultRunnerApp = "com.facebook.WebDriverAgentRunner.xctrunner"

// RunnerAppID is the bundle id of the runner app WebDriverAgent installs when
// it is built with wdaBundleID ("" for its own).
func RunnerAppID(wdaBundleID string) string {
	if wdaBundleID == "" {
		return defaultRunnerApp
	}
	return wdaBundleID + ".xctrunner"
}

// SetRunnerApp names WebDriverAgent's runner app (RunnerAppID), which
// setClipboard brings to the front on a physical device.
func (d *Driver) SetRunnerApp(bundleID string) { d.runnerApp = bundleID }

// pasteboardFrontTimeout bounds the foreground-app lookup around a physical
// device's pasteboard write.
const pasteboardFrontTimeout = 10 * time.Second

// writePasteboard puts text on the pasteboard. A simulator takes it from
// WebDriverAgent in the background. A physical iPhone drops a write from an
// app that is not in front, so there the runner app is brought to the front
// for the write and the app that was in front is brought back. Only an
// answer naming the home screen ends the write with the home button. When
// the lookup fails or names no app, the app the session last launched is brought back; with
// none, the runner is left in front and the returned note says so.
func (d *Driver) writePasteboard(text string) (note string, err error) {
	if d.info != nil && d.info.IsSimulator {
		return "", d.client.SetPasteboard(text)
	}
	ctx, cancel := context.WithTimeout(d.parentContext(), pasteboardFrontTimeout)
	front, lookupErr := d.client.ActiveAppID(ctx)
	cancel()
	if lookupErr == nil && front == "" {
		lookupErr = errors.New("WebDriverAgent named no app")
	}
	if lookupErr != nil {
		front = d.lastLaunch.bundleID
		if front != "" {
			logger.Warn("[wda] setClipboard: the app in front is unknown (%v); bringing back %s, the app last launched", lookupErr, front)
		}
	}
	runner := d.runnerApp
	if runner == "" {
		runner = defaultRunnerApp
	}
	if err := d.client.ActivateApp(runner); err != nil {
		return "", fmt.Errorf("bring WebDriverAgent's runner %s to the front: %w", runner, err)
	}
	setErr := d.client.SetPasteboard(text)
	var backErr error
	switch {
	case front == runner:
	case lookupErr != nil && front == "":
		note = fmt.Sprintf("the app in front was unknown (%v) and no app was launched, so WebDriverAgent's runner is left in front", lookupErr)
	case front == springboardBundleID:
		backErr = d.client.Home()
	default:
		if backErr = d.client.ActivateApp(front); backErr == nil {
			d.waitForFront(front)
		}
	}
	if setErr != nil {
		return "", setErr
	}
	if backErr != nil {
		return "", fmt.Errorf("bring %s back to the front: %w", frontName(front), backErr)
	}
	return note, nil
}

// pasteboardBackWait bounds writePasteboard's wait for the app it brought
// back to be the one WebDriverAgent describes.
var pasteboardBackWait = 5 * time.Second

// waitForFront waits until WebDriverAgent names bundleID as the app in
// front, so the step after setClipboard reads that app's hierarchy and not
// the runner's, which WebDriverAgent goes on describing for a moment after
// the activation returns. It gives up after pasteboardBackWait with a
// warning: the pasteboard is written either way.
func (d *Driver) waitForFront(bundleID string) {
	ctx, cancel := context.WithTimeout(d.parentContext(), pasteboardBackWait)
	defer cancel()
	for {
		if id, err := d.client.ActiveAppID(ctx); err == nil && id == bundleID {
			return
		}
		select {
		case <-ctx.Done():
			logger.Warn("[wda] setClipboard: %s is not described as in front %s after it was brought back", bundleID, pasteboardBackWait)
			return
		case <-time.After(pastePoll):
		}
	}
}

// frontName names the app writePasteboard brought back, for its error.
func frontName(front string) string {
	if front == springboardBundleID {
		return "the home screen"
	}
	return front
}

// Device control

func (d *Driver) setOrientation(step *flow.SetOrientationStep) *core.CommandResult {
	// Whatever WDA answers, the interface may have started to turn.
	defer d.invalidateViewport()

	if err := d.client.SetOrientation(wdaOrientation(step.Orientation)); err != nil {
		return errorResult(err, "Set orientation failed")
	}

	return successResult(fmt.Sprintf("Set orientation to %s", step.Orientation), nil)
}

// wdaOrientations maps maestro's orientation names to the keys the bundled
// WebDriverAgent accepts on POST /orientation (FBOrientationCommands.m). WDA's
// LANDSCAPE is UIDeviceOrientationLandscapeLeft.
var wdaOrientations = map[string]string{
	"PORTRAIT":        "PORTRAIT",
	"LANDSCAPE":       "LANDSCAPE",
	"LANDSCAPE_LEFT":  "LANDSCAPE",
	"LANDSCAPE_RIGHT": "UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT",
	"UPSIDE_DOWN":     "UIA_DEVICE_ORIENTATION_PORTRAIT_UPSIDEDOWN",
}

// wdaOrientation returns WDA's key for a maestro orientation name, in any
// case. A name it does not know (one of WDA's own keys, say) passes through.
func wdaOrientation(name string) string {
	if key, ok := wdaOrientations[strings.ToUpper(name)]; ok {
		return key
	}
	return name
}

// setLocation sets the device's simulated GPS location.
//   - Simulator: runs `xcrun simctl location <udid> set <lat>,<lon>` —
//     same mechanism Maestro uses (LocalSimulatorUtils.kt).
//   - Real device: returns an unsupported error. Apple's public tooling
//     (devicectl / instruments / WDA) doesn't expose a way to override GPS
//     on a real device, so there's nothing to call into; Maestro's own
//     real-device path is a `TODO("Not yet implemented")` stub for the
//     same reason.
func (d *Driver) setLocation(step *flow.SetLocationStep) *core.CommandResult {
	if step.Latitude == "" || step.Longitude == "" {
		return errorResult(
			fmt.Errorf("latitude and longitude required"),
			"setLocation requires both latitude and longitude",
		)
	}

	lat, err := strconv.ParseFloat(step.Latitude, 64)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Invalid latitude: %s", step.Latitude))
	}
	lon, err := strconv.ParseFloat(step.Longitude, 64)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Invalid longitude: %s", step.Longitude))
	}

	if d.info == nil || !d.info.IsSimulator {
		return errorResult(
			fmt.Errorf("setLocation not supported on iOS real devices"),
			"setLocation isn't supported on iOS real devices: Apple's public tooling "+
				"(devicectl / instruments / WDA) doesn't expose a way to override GPS on "+
				"a real device. Run the flow on an iOS simulator, or mock location at the app level.",
		)
	}

	if d.udid == "" {
		return errorResult(
			fmt.Errorf("device UDID not configured"),
			"setLocation requires a simulator UDID",
		)
	}

	cmd := execCommand("xcrun", "simctl", "location", d.udid, "set", fmt.Sprintf("%f,%f", lat, lon))
	if output, err := cmd.CombinedOutput(); err != nil {
		return errorResult(
			fmt.Errorf("simctl location: %w: %s", err, strings.TrimSpace(string(output))),
			"Failed to set simulator location",
		)
	}

	return successResult(fmt.Sprintf("Set location to (%.6f, %.6f)", lat, lon), nil)
}

func (d *Driver) openLink(step *flow.OpenLinkStep) *core.CommandResult {
	link := step.Link
	if link == "" {
		return errorResult(fmt.Errorf("no link specified"), "No link to open")
	}

	if err := d.openURL(link); err != nil {
		return errorResult(err, fmt.Sprintf("Failed to open link: %s", link))
	}

	// If autoVerify is enabled, wait briefly for page load
	if step.AutoVerify != nil && *step.AutoVerify {
		time.Sleep(2 * time.Second)
	}

	msg := fmt.Sprintf("Opened link: %s", link)
	if step.Browser != nil && *step.Browser {
		msg += " (browser flag set, but the system default handler is used)"
	}
	return successResult(msg, nil)
}

// openURL dispatches a URL to the iOS device.
//
//   - Simulators: shell out to `xcrun simctl openurl <udid> <url>`. Bypasses
//     WDA entirely so deep links keep working even when the user-installed
//     WDA build (e.g. via `maestro-runner wda update` on a different version)
//     has dropped or relocated the `/url` route. Matches Maestro CLI's
//     behaviour and avoids the version-coupling between maestro-runner and
//     the WebDriverAgent endpoint shape.
//   - Real devices: continue using the WDA `/url` POST. simctl doesn't reach
//     real devices, and there's no equivalent host-side primitive for
//     deep-link delivery.
func (d *Driver) openURL(url string) error {
	if d.info != nil && d.info.IsSimulator && d.udid != "" {
		cmd := exec.Command("xcrun", "simctl", "openurl", d.udid, url)
		if output, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("simctl openurl: %w: %s", err, strings.TrimSpace(string(output)))
		}
		return nil
	}
	return d.client.DeepLink(url)
}

func (d *Driver) openBrowser(step *flow.OpenBrowserStep) *core.CommandResult {
	url := step.URL
	if url == "" {
		return errorResult(fmt.Errorf("no URL specified"), "No URL to open")
	}

	if err := d.openURL(url); err != nil {
		return errorResult(err, fmt.Sprintf("Failed to open browser: %s", url))
	}

	return successResult(fmt.Sprintf("Opened browser: %s", url), nil)
}

// Wait commands

func (d *Driver) waitUntil(step *flow.WaitUntilStep) *core.CommandResult {
	timeoutMs := step.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = DefaultFindTimeout
	}
	timeout := time.Duration(timeoutMs) * time.Millisecond

	ctx, cancel := context.WithTimeout(d.parentContext(), timeout)
	defer cancel()

	// Determine selector for error messages
	var selector *flow.Selector
	waitingForVisible := step.Visible != nil
	if waitingForVisible {
		selector = step.Visible
	} else {
		selector = step.NotVisible
	}

	for {
		select {
		case <-ctx.Done():
			// Clean, clear error message with timeout value
			if waitingForVisible {
				return errorResult(
					context.DeadlineExceeded,
					fmt.Sprintf("Element '%s' not visible within %v", selector.Describe(), timeout),
				)
			}
			return errorResult(
				context.DeadlineExceeded,
				fmt.Sprintf("Element '%s' still visible after %v", selector.Describe(), timeout),
			)
		default:
			if waitingForVisible {
				// Single attempt - context controls overall timeout
				info, err := d.findElementOnce(*step.Visible)
				if err == nil && info != nil {
					return successResult("Element became visible", info)
				}
			} else {
				// Single attempt for not visible check
				info, err := d.findElementOnce(*step.NotVisible)
				if err != nil || info == nil {
					return successResult("Element became not visible", nil)
				}
			}
			// HTTP round-trip (~100ms) is natural rate limit, no sleep needed
		}
	}
}

func (d *Driver) waitForAnimationToEnd(step *flow.WaitForAnimationToEndStep) *core.CommandResult {
	timeoutMs := step.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 15000
	}
	const threshold = 0.005

	deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond)
	start := time.Now()
	for time.Now().Before(deadline) {
		prev, err := d.client.Screenshot()
		if err != nil {
			return errorResult(err, fmt.Sprintf("Screenshot failed: %v", err))
		}
		curr, err := d.client.Screenshot()
		if err != nil {
			return errorResult(err, fmt.Sprintf("Screenshot failed: %v", err))
		}
		diff := core.ImageDifference(prev, curr)
		if diff <= threshold {
			elapsed := time.Since(start)
			return successResult(fmt.Sprintf("Animation ended (%.1f%% diff, %dms)", diff*100, elapsed.Milliseconds()), nil)
		}
	}

	return successResult(fmt.Sprintf("Animation did not settle within %dms — continuing", timeoutMs), nil)
}

// Media

func (d *Driver) takeScreenshot(step *flow.TakeScreenshotStep) *core.CommandResult {
	data, err := d.client.Screenshot()
	if err != nil {
		return errorResult(err, "Screenshot failed")
	}

	if step.CropOn != nil {
		info, findErr := d.findElement(*step.CropOn, false, 0)
		if findErr != nil || info == nil {
			return errorResult(findErr, fmt.Sprintf("cropOn: element not found: %v", findErr))
		}
		sw, sh, dimErr := d.screenSize()
		if dimErr != nil {
			return errorResult(dimErr, "cropOn requires screen dimensions")
		}
		bounds, sw, sh, turn := d.screenshotCropSpace(data, info.Bounds, sw, sh)
		// The crop is cut from the portrait framebuffer and turned back so it
		// looks the way the element does on screen.
		cropped, cropErr := core.CropRotatedScreenshot(data, bounds, sw, sh, turn)
		if cropErr != nil {
			return errorResult(cropErr, fmt.Sprintf("cropOn: %v", cropErr))
		}
		data = cropped
	}

	return &core.CommandResult{
		Success: true,
		Message: "Screenshot captured",
		Data:    data,
	}
}

// screenshotCropSpace converts an element's bounds, in interface-orientation
// points on a viewW×viewH viewport, into the space of the screenshot WDA
// took: it returns the bounds, the screen size CropScreenshot scales
// against, and the clockwise turn (0, 90, 180 or 270) that brings the crop
// back to the interface orientation. WDA's screenshot is the raw portrait
// framebuffer, so when the app is rotated the bounds are rotated to match, by
// the rotation GET /rotation reports. When the screenshot cannot be read or
// the rotation is unknown the bounds are returned unchanged, with no turn.
func (d *Driver) screenshotCropSpace(data []byte, b core.Bounds, viewW, viewH int) (core.Bounds, int, int, int) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Height <= cfg.Width {
		return b, viewW, viewH, 0
	}
	rotation, err := d.client.GetRotation()
	if err != nil {
		return b, viewW, viewH, 0
	}
	pb, pw, ph := portraitCropBounds(b, rotation, viewW, viewH)
	return pb, pw, ph, framebufferTurn(rotation, viewW, viewH)
}

// framebufferTurn is how far the interface on a viewW×viewH viewport is
// turned clockwise from the portrait framebuffer, for WDA's GET /rotation z:
// 90 and 270 count only on a landscape viewport, 180 only on a portrait one,
// and anything else is 0. portraitCropBounds maps bounds for exactly these
// turns, and a crop of the framebuffer turned clockwise by this many degrees
// is upright again.
func framebufferTurn(rotation, viewW, viewH int) int {
	landscape := viewW > viewH
	switch {
	case (rotation == 90 || rotation == 270) && landscape:
		return rotation
	case rotation == 180 && !landscape:
		return 180
	}
	return 0
}

// portraitCropBounds maps bounds on a viewW×viewH interface viewport turned
// by rotation degrees (WDA's GET /rotation z) into the device's portrait
// framebuffer, returning the mapped bounds and the portrait screen size.
//
//   - 90: interface landscape-left (the top of the device on the right).
//     Interface x runs up the portrait screen, interface y left to right.
//   - 270: interface landscape-right (the top of the device on the left).
//     Interface x runs down the portrait screen, interface y right to left.
//   - 180: portrait upside down; both axes reverse.
//
// The 90 and 270 maps apply only to a landscape viewport, the 180 map only to
// a portrait one; any other combination already matches the framebuffer.
func portraitCropBounds(b core.Bounds, rotation, viewW, viewH int) (core.Bounds, int, int) {
	switch framebufferTurn(rotation, viewW, viewH) {
	case 90:
		// Portrait size is viewH wide, viewW tall.
		return core.Bounds{
			X:      b.Y,
			Y:      viewW - (b.X + b.Width),
			Width:  b.Height,
			Height: b.Width,
		}, viewH, viewW
	case 270:
		return core.Bounds{
			X:      viewH - (b.Y + b.Height),
			Y:      b.X,
			Width:  b.Height,
			Height: b.Width,
		}, viewH, viewW
	case 180:
		return core.Bounds{
			X:      viewW - (b.X + b.Width),
			Y:      viewH - (b.Y + b.Height),
			Width:  b.Width,
			Height: b.Height,
		}, viewW, viewH
	}
	return b, viewW, viewH
}

// Helper functions

func selectorDesc(sel flow.Selector) string {
	if sel.Text != "" {
		return fmt.Sprintf("text='%s'", sel.Text)
	}
	if sel.ID != "" {
		return fmt.Sprintf("id='%s'", sel.ID)
	}
	return "selector"
}

func randomString(length int) string {
	return core.RandomString(length)
}

func randomEmail() string {
	return core.RandomEmail()
}

func randomNumber(length int) string {
	return core.RandomNumber(length)
}

func randomPersonName() string {
	return core.RandomPersonName()
}

func parsePercentageCoords(coord string) (float64, float64, error) {
	return core.ParsePercentageCoords(coord)
}

// Airplane mode

// findAirplaneModeSwitch activates Settings and finds the Airplane Mode switch row.
// Returns the element ID and rect. Retries up to 5 times (1s apart) for Settings load time.
// The row element's `name` is "com.apple.settings.airplaneMode", `label` is "Airplane Mode".
// The actual toggle widget is a child at the right edge of the row.
func (d *Driver) findAirplaneModeSwitch() (elemID string, x, y, w, h int, err error) {
	if activateErr := d.client.ActivateApp("com.apple.Preferences"); activateErr != nil {
		return "", 0, 0, 0, 0, fmt.Errorf("failed to open Settings: %w", activateErr)
	}
	time.Sleep(500 * time.Millisecond)

	var findErr error
	for attempt := 0; attempt < 5; attempt++ {
		elemID, findErr = d.client.FindElement("predicate string",
			"type == 'XCUIElementTypeSwitch' AND label == 'Airplane Mode'")
		if findErr == nil && elemID != "" {
			x, y, w, h, err = d.client.ElementRect(elemID)
			if err != nil {
				return "", 0, 0, 0, 0, fmt.Errorf("failed to get switch rect: %w", err)
			}
			return elemID, x, y, w, h, nil
		}
		logger.Debug("findAirplaneModeSwitch: attempt %d - not found: %v", attempt+1, findErr)
		time.Sleep(1 * time.Second)
	}
	return "", 0, 0, 0, 0, findErr
}

// tapAirplaneModeToggle taps the actual toggle widget on the right side of the
// Airplane Mode row. The FindElement matches the full-width row (x=16, w=343),
// but the physical toggle is a child at the far right (~x=282, w=63).
// ElementClick hits the row center (the label text) which doesn't flip the switch.
func (d *Driver) tapAirplaneModeToggle(x, y, w, h int) error {
	// Tap the right portion of the row where the toggle widget lives
	tapX := float64(x+w) - 30.0
	tapY := float64(y) + float64(h)/2.0
	return d.client.Tap(tapX, tapY)
}

func (d *Driver) setAirplaneMode(step *flow.SetAirplaneModeStep) *core.CommandResult {
	if d.info != nil && d.info.IsSimulator {
		return successResult("setAirplaneMode: simulators don't have airplane mode (skipped)", nil)
	}

	elemID, x, y, w, h, findErr := d.findAirplaneModeSwitch()
	if findErr != nil || elemID == "" {
		return errorResult(findErr, "Failed to find Airplane Mode switch in Settings")
	}

	value, err := d.client.ElementAttribute(elemID, "value")
	if err != nil {
		return errorResult(err, "Failed to read Airplane Mode switch state")
	}

	isOn := value == "1"
	if isOn == step.Enabled {
		state := "enabled"
		if !step.Enabled {
			state = "disabled"
		}
		return successResult(fmt.Sprintf("Airplane mode already %s", state), nil)
	}

	if err := d.tapAirplaneModeToggle(x, y, w, h); err != nil {
		return errorResult(err, "Failed to toggle Airplane Mode switch")
	}

	state := "enabled"
	if !step.Enabled {
		state = "disabled"
	}
	return successResult(fmt.Sprintf("Airplane mode %s", state), nil)
}

func (d *Driver) toggleAirplaneMode(_ *flow.ToggleAirplaneModeStep) *core.CommandResult {
	if d.info != nil && d.info.IsSimulator {
		return successResult("toggleAirplaneMode: simulators don't have airplane mode (skipped)", nil)
	}

	_, x, y, w, h, findErr := d.findAirplaneModeSwitch()
	if findErr != nil {
		return errorResult(findErr, "Failed to find Airplane Mode switch in Settings")
	}

	if err := d.tapAirplaneModeToggle(x, y, w, h); err != nil {
		return errorResult(err, "Failed to toggle Airplane Mode switch")
	}

	return successResult("Toggled airplane mode", nil)
}

// setPermissions sets app permissions.
// On simulators, uses xcrun simctl privacy. On real devices, relies on WDA's
// defaultAlertAction set at session creation time.
func (d *Driver) setPermissions(step *flow.SetPermissionsStep) *core.CommandResult {
	appID := step.AppID
	if appID == "" {
		return errorResult(fmt.Errorf("no appId specified"), "No app ID for permissions")
	}

	if d.udid == "" {
		return &core.CommandResult{
			Success: true,
			Message: "setPermissions skipped (no UDID)",
		}
	}

	if len(step.Permissions) == 0 {
		return errorResult(fmt.Errorf("no permissions specified"), "No permissions to set")
	}

	// Real device: permissions are handled by WDA's defaultAlertAction at session creation
	if !d.info.IsSimulator {
		action := resolveAlertAction(step.Permissions)
		if action == "" {
			logger.Warn("Mixed permissions not supported on real iOS devices — permission dialogs must be handled manually")
		}
		return &core.CommandResult{
			Success: true,
			Message: "setPermissions on real device: handled by WDA alert monitor",
		}
	}

	// Simulator: same logic as launchApp —
	//   "unset" → do nothing (hands off)
	//   otherwise → reset all, then grant only "allow" ones
	if hasAllValue(step.Permissions, "unset") {
		return &core.CommandResult{
			Success: true,
			Message: "setPermissions: unset — no permissions changed",
		}
	}

	// Reset all to clean slate
	for _, perm := range getIOSPermissions() {
		_ = d.resetIOSPermission(appID, perm)
	}

	// Apply allow/deny permissions; unspecified stay as "not determined"
	var applied, errors []string
	for name, value := range step.Permissions {
		lower := strings.ToLower(value)
		if lower == "unset" {
			continue // already reset above; leave it "not determined"
		}
		if !iosPermissionValueSupported(name, lower) {
			logger.Warn("setPermissions: ignoring unsupported value %q for permission %q", value, name)
			continue
		}
		if strings.ToLower(name) == "all" {
			for _, perm := range getIOSPermissions() {
				if err := d.applyIOSPermission(appID, perm, lower); err != nil {
					errors = append(errors, fmt.Sprintf("%s: %v", perm, err))
				} else {
					applied = append(applied, perm)
				}
			}
		} else {
			for _, perm := range resolveIOSPermissionShortcut(name) {
				if err := d.applyIOSPermission(appID, perm, lower); err != nil {
					errors = append(errors, fmt.Sprintf("%s: %v", perm, err))
				} else {
					applied = append(applied, perm)
				}
			}
		}
	}

	msg := fmt.Sprintf("Permissions set: %d applied, all others reset", len(applied))
	if len(errors) > 0 {
		msg += fmt.Sprintf(", %d errors", len(errors))
	}

	return &core.CommandResult{
		Success: true,
		Message: msg,
	}
}

// iosPermissionAction resolves a permission value to a simctl action. The
// table is shared with the DeviceLab iOS driver in pkg/core.
func iosPermissionAction(service, value string) (string, string, bool) {
	return core.IOSPrivacyAction(service, value)
}

// iosPermissionValueSupported reports whether value means anything for the
// permission named in the flow. Checked against the first service the shortcut
// resolves to, since a shortcut never mixes location with anything else.
func iosPermissionValueSupported(name, value string) bool {
	if strings.ToLower(name) == "all" {
		_, _, ok := iosPermissionAction("camera", value)
		return ok
	}
	services := resolveIOSPermissionShortcut(name)
	if len(services) == 0 {
		return false
	}
	_, _, ok := iosPermissionAction(services[0], value)
	return ok
}

// applyIOSPermission grants or revokes a single permission using xcrun simctl privacy.
func (d *Driver) applyIOSPermission(appID, permission, value string) error {
	action, service, ok := iosPermissionAction(permission, value)
	if !ok {
		return fmt.Errorf("invalid value %q for permission %q", value, permission)
	}

	// xcrun simctl privacy <device> <action> <service> <bundle-id>
	cmd := exec.Command("xcrun", "simctl", "privacy", d.udid, action, service, appID)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s: %s", err, string(output))
	}
	return nil
}

// resolveIOSPermissionShortcut maps a flow permission name to iOS privacy
// service names. Shared with the DeviceLab iOS driver via pkg/core.
func resolveIOSPermissionShortcut(shortcut string) []string {
	return core.IOSPrivacyServices(shortcut)
}

func hasAllValue(permissions map[string]string, value string) bool {
	for _, v := range permissions {
		if strings.ToLower(v) != value {
			return false
		}
	}
	return len(permissions) > 0
}

// resetIOSPermission resets a single permission to "not determined" using xcrun simctl privacy.
func (d *Driver) resetIOSPermission(appID, permission string) error {
	cmd := exec.Command("xcrun", "simctl", "privacy", d.udid, "reset", permission, appID)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s: %s", err, string(output))
	}
	return nil
}

// resolveAlertAction determines the WDA defaultAlertAction from a permission map.
// Returns "accept" for all-allow, "dismiss" for all-deny, "" for mixed.
func resolveAlertAction(permissions map[string]string) string {
	if len(permissions) == 0 {
		return "accept"
	}

	// Check for "all" key
	if val, ok := permissions["all"]; ok && len(permissions) == 1 {
		switch strings.ToLower(val) {
		case "allow":
			return "accept"
		case "deny":
			return "dismiss"
		}
	}

	// Check if all values are the same
	var lastVal string
	for _, v := range permissions {
		lower := strings.ToLower(v)
		if lastVal == "" {
			lastVal = lower
		} else if lastVal != lower {
			return "" // Mixed permissions
		}
	}
	switch lastVal {
	case "allow":
		return "accept"
	case "deny":
		return "dismiss"
	default:
		return ""
	}
}

// getIOSPermissions returns all common iOS privacy services.
// getIOSPermissions lists the privacy services simctl will accept for a
// reset-everything pass. Deliberately excludes `notifications` and `faceid`:
// simctl rejects both, and including them meant every reset logged failures
// nobody could act on.
func getIOSPermissions() []string {
	return []string{
		"location-always",
		"camera",
		"microphone",
		"photos",
		"contacts",
		"calendar",
		"reminders",
	}
}

// ============================================================================
// Dark mode (Maestro #2507)
// ============================================================================

// Appearance is only settable on simulators under this driver, because
// `simctl ui` has no real-device equivalent and WebDriverAgent exposes no
// endpoint for it. iOS itself can do this on a device — XCUIDevice has an
// appearance property — which is why the devicelab_ios driver, whose runner is
// a UI test, supports real hardware. Here a physical device gets a clear error
// rather than a silent no-op that would make a flow look like it passed in the
// wrong appearance.
func (d *Driver) setDarkMode(step *flow.SetDarkModeStep) *core.CommandResult {
	if err := d.requireSimulatorForAppearance("setDarkMode"); err != nil {
		return errorResult(err, err.Error())
	}
	out, err := exec.Command("xcrun", "simctl", "ui", d.udid, "appearance",
		core.IOSAppearanceValue(step.Enabled)).CombinedOutput()
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to set dark mode: %v: %s", err, strings.TrimSpace(string(out))))
	}
	return successResult(fmt.Sprintf("Set %s mode", core.DarkModeStateName(step.Enabled)), nil)
}

func (d *Driver) toggleDarkMode(_ *flow.ToggleDarkModeStep) *core.CommandResult {
	current, err := d.currentDarkMode()
	if err != nil {
		return errorResult(err, err.Error())
	}
	return d.setDarkMode(&flow.SetDarkModeStep{Enabled: !current})
}

func (d *Driver) assertDarkMode(_ *flow.AssertDarkModeStep) *core.CommandResult {
	return d.assertDarkModeIs(true)
}

func (d *Driver) assertLightMode(_ *flow.AssertLightModeStep) *core.CommandResult {
	return d.assertDarkModeIs(false)
}

func (d *Driver) assertDarkModeIs(want bool) *core.CommandResult {
	got, err := d.currentDarkMode()
	if err != nil {
		return errorResult(err, err.Error())
	}
	if got != want {
		assertErr := core.DarkModeAssertionError(want, got)
		return errorResult(assertErr, assertErr.Error())
	}
	return successResult(fmt.Sprintf("Device is in %s mode", core.DarkModeStateName(want)), nil)
}

func (d *Driver) currentDarkMode() (bool, error) {
	if err := d.requireSimulatorForAppearance("dark mode"); err != nil {
		return false, err
	}
	out, err := exec.Command("xcrun", "simctl", "ui", d.udid, "appearance").CombinedOutput()
	if err != nil {
		return false, fmt.Errorf("failed to read appearance: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return core.ParseIOSAppearance(string(out))
}

func (d *Driver) requireSimulatorForAppearance(what string) error {
	if d.info == nil || !d.info.IsSimulator {
		return fmt.Errorf("%s is not supported on a physical device with the wda driver — "+
			"WebDriverAgent has no appearance endpoint; use --driver devicelab_ios for dark mode on real hardware", what)
	}
	if d.udid == "" {
		return fmt.Errorf("%s requires a simulator UDID", what)
	}
	return nil
}
