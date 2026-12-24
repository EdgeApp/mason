package uiautomator2

// maestro-d: focusing the field inputText's selector matched when UiAutomator
// has no element for it: a field of a web page, or a native one found only in
// the page source. Text typed into whatever else has the focus would be lost
// and reported as entered, so a field that does not take the focus fails.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

const (
	// focusWait is how long a tapped field has to take the focus.
	focusWait = time.Second
	focusPoll = 100 * time.Millisecond
	// focusSourceLimit bounds the read of the hierarchy that tells which view
	// has the focus.
	focusSourceLimit = 5 * time.Second
)

// focusByTap taps the middle of the match and waits for a field to take the
// focus from the tap.
func (d *Driver) focusByTap(match *core.ElementInfo) error {
	if match == nil {
		return errors.New("inputText: nil element info")
	}
	x, y := match.Bounds.Center()
	var focused func(last bool) bool
	if !match.InWebPage {
		focused = d.nativeFocus(x, y)
	} else {
		held, release, err := d.webPages.holdPoint(d.parentContext(), match.PageNo, x, y)
		if err != nil {
			return fmt.Errorf("inputText: the page did not say what is at the field: %w", err)
		}
		defer release()
		focused = held
	}
	if err := d.client.Click(x, y); err != nil {
		return fmt.Errorf("inputText: failed to tap the field: %w", err)
	}
	for deadline := time.Now().Add(focusWait); ; {
		last := !time.Now().Before(deadline)
		if focused(last) {
			return nil
		}
		if err := d.parentContext().Err(); err != nil {
			return err
		}
		if last {
			return errors.New("inputText: the field did not take focus after the tap")
		}
		time.Sleep(focusPoll)
	}
}

// nativeFocus reports whether a tap at a point gave a native field the focus:
// the focused element is another one than before, or is a field at the point. A
// focused container around the point is neither.
func (d *Driver) nativeFocus(x, y int) func(bool) bool {
	rect := func(e *uiautomator2.Element) core.Bounds {
		r, err := e.Rect()
		if err != nil {
			return core.Bounds{}
		}
		return core.Bounds{X: r.X, Y: r.Y, Width: r.Width, Height: r.Height}
	}
	var beforeID string
	var beforeBox core.Bounds
	if before, err := d.client.ActiveElement(); err == nil && before != nil {
		beforeID, beforeBox = before.ID(), rect(before)
	}
	return func(bool) bool {
		now, err := d.client.ActiveElement()
		if err != nil || now == nil {
			return false
		}
		box := rect(now)
		// The server may name one element anew each time it is asked.
		if now.ID() != beforeID && box != beforeBox {
			return true
		}
		class, err := now.Attribute("className")
		return err == nil && isTextFieldClass(class) && box.Contains(x, y)
	}
}

func isTextFieldClass(class string) bool {
	return strings.HasSuffix(class, "EditText") || strings.HasSuffix(class, "AutoCompleteTextView")
}

// activeScript gives the page's focused element, that of a shadow root or a
// frame of the same origin included.
const activeScript = `(() => {
  let el = document.activeElement
  while (el != null) {
    let inner = el.shadowRoot?.activeElement
    try { inner ??= el.contentDocument?.activeElement } catch {}
    if (inner == null) break
    el = inner
  }
  return el
})`

// editableScript reports whether an element is a field that can be changed.
const editableScript = `(el => {
  const types = ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
  return el != null && !el.readOnly && (el.isContentEditable || el.localName === 'textarea' ||
    (el.localName === 'input' && !types.includes(el.type)))
})`

// pageFocusScript says where the focus is: "elsewhere" when the page does not
// have it, "field" when a field in it does or may, else "page". A page has the
// focus while its view does, whichever window is on top. What has it in a frame
// of another origin or a closed shadow root is not known. Such a root shows
// only as its host: a custom element, or one that takes no focus by itself.
const pageFocusScript = `(() => {
  if (!document.hasFocus()) return 'elsewhere'
  const el = ` + activeScript + `()
  if (el == null) return 'page'
  const frame = ['iframe', 'frame', 'object', 'embed', 'fencedframe'].includes(el.localName) && el.contentDocument == null
  const host = el.shadowRoot == null && (el.localName.includes('-') || (!el.hasAttribute('tabindex') &&
    /^(article|aside|blockquote|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(el.localName)))
  return frame || host || ` + editableScript + `(el) ? 'field' : 'page'
})()`

// holdPointScript holds the element at a point of the page, and the focused
// one, for focusedScript, and notes a click there. The point is in CSS pixels.
const holdPointScript = `((x, y) => {
  const active = ` + activeScript + `
  const editable = ` + editableScript + `
  let target = document.elementFromPoint(x, y)
  while (target != null) {
    let inner = target.shadowRoot?.elementFromPoint(x, y)
    if (inner == null || inner === target) {
      let page
      try { page = target.contentDocument } catch {}
      if (page == null) break
      const box = target.getBoundingClientRect()
      const style = getComputedStyle(target)
      // The frame may be drawn at a scale.
      const sx = box.width / target.offsetWidth || 1
      const sy = box.height / target.offsetHeight || 1
      x = (x - box.left) / sx - target.clientLeft - parseFloat(style.paddingLeft)
      y = (y - box.top) / sy - target.clientTop - parseFloat(style.paddingTop)
      inner = page.elementFromPoint(x, y)
      if (inner == null) break
    }
    target = inner
  }
  const held = { target, active, editable, before: active() }
  target?.ownerDocument.defaultView.addEventListener('click', () => { held.clicked = true }, { capture: true, once: true })
  return held
})`

// focusedScript reports, on what holdPointScript held, whether a field took
// the focus from a tap at the point: an editable element that was not focused
// before, or that is the held one, inside it, around it or labelled by it. The
// tap leaves the caret where it landed, so the first true answer moves it to
// the end, where text is appended as in a native field. That waits for the
// tap's click, which would move the caret again. The last call goes on without
// it, as the page may suppress it, but not with a field that had the focus in a
// page that has lost it: the tap went to another view. Selection.modify does it
// for the input types that refuse setSelectionRange too.
const focusedScript = `function (last) {
  const now = this.active()
  if (!this.editable(now)) return false
  const holds = (outer, el) => {
    for (; el != null; el = el.parentNode ?? el.host ?? el.defaultView?.frameElement) if (el === outer) return true
    return false
  }
  const root = ['html', 'body'].includes(this.target?.localName)
  if (now === this.before && !holds(now, this.target) && (root || !holds(this.target, now)) &&
    this.target?.closest?.('label')?.control !== now) return false
  if (!this.clicked && (!last || (now === this.before && !now.ownerDocument.hasFocus()))) return false
  now.ownerDocument.getSelection().modify('move', 'forward', 'documentboundary')
  return true
}`

// holdPoint holds what is at a point of the screen in a match's web page: the
// source had the pages last read in the order of their views. Which of two
// views is on top the source does not say. focused then reports whether a tap
// at the point focused a field, and release lets the page's objects go.
func (w *webPages) holdPoint(parent context.Context, pageNo, x, y int) (focused func(last bool) bool, release func(), err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	pages := inSourceOrder(w.lastRead)
	if pageNo < 1 || pageNo > len(pages) || !pages[pageNo-1].place.visibleArea.Contains(x, y) {
		return nil, nil, errors.New("no page was read there")
	}
	read := pages[pageNo-1]
	session := read.session
	cssX, cssY := read.place.inPage(x, y)
	id, err := session.hold(parent, fmt.Sprintf("%s(%g, %g)", holdPointScript, cssX, cssY))
	if err != nil {
		return nil, nil, err
	}
	return func(last bool) bool {
			var yes bool
			raw, err := session.callOn(parent, id, focusedScript, last)
			return err == nil && json.Unmarshal(raw, &yes) == nil && yes
		}, func() {
			ctx, cancel := context.WithTimeout(parent, pageAnswerLimit)
			defer cancel()
			_, _ = session.client.Call(ctx, "", "Runtime.releaseObject", map[string]any{"objectId": id})
		}, nil
}

// endScrollsPage reports whether Ctrl+End is known to scroll a web page: a web
// view has the focus, and its page says that none of its fields does. Whatever
// leaves a doubt makes it false.
func (d *Driver) endScrollsPage() bool {
	if d.webPages == nil {
		return false
	}
	scrolls, err := d.webPages.focusedOffField(d.parentContext())
	if err == nil && scrolls {
		scrolls, err = d.webViewFocused()
	}
	if err != nil {
		logger.Info("eraseText: whether a web page has the focus is not known: %v", err)
	}
	return err == nil && scrolls
}

// focusedOffField reports whether a page on screen has the focus and none of
// its fields does. Every page must answer.
func (w *webPages) focusedOffField(parent context.Context) (bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	ctx, cancel := context.WithTimeout(parent, pageLookUpLimit)
	defer cancel()
	pkg, err := w.frontApp(ctx)
	if err != nil {
		return false, err
	}
	pages, err := w.shownPages(ctx, pkg)
	if err != nil {
		return false, err
	}
	off := false
	for _, p := range pages {
		if p.session == nil {
			return false, p.orNil()
		}
		answer, err := p.session.evaluate(ctx, pageFocusScript, pageAnswerLimit, false)
		if err != nil {
			return false, err
		}
		switch at := string(answer.Result.Value); at {
		case `"field"`:
			return false, nil
		case `"page"`:
			off = true
		case `"elsewhere"`:
		default:
			return false, fmt.Errorf("the page answered %q", truncate(at, 200))
		}
	}
	return off, nil
}

// webViewFocused reports whether a web view, or an element in one, has the
// focus and no native text field does. The keyboard has a focused view of its
// own, so the server's active element does not tell.
func (d *Driver) webViewFocused() (bool, error) {
	ctx, cancel := context.WithTimeout(d.parentContext(), focusSourceLimit)
	defer cancel()
	source, err := d.client.SourceOnce(ctx)
	if err != nil {
		return false, err
	}
	elements, err := ParsePageSource(source)
	if err != nil {
		return false, err
	}
	focused := false
	for _, e := range elements {
		if !e.Focused {
			continue
		}
		in := e
		for in != nil && in.ClassName != webViewClass && !strings.HasSuffix(in.ResourceID, compositorID) {
			in = in.Parent
		}
		if in != nil {
			focused = true
		} else if isTextFieldClass(e.ClassName) {
			return false, nil
		}
	}
	return focused, nil
}

// hold evaluates expression and returns the id of the object it gives.
func (s *webSession) hold(ctx context.Context, expression string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, pageAnswerLimit)
	defer cancel()
	raw, err := s.client.Call(ctx, "", "Runtime.evaluate", map[string]any{"expression": expression})
	if err != nil {
		return "", err
	}
	var answer struct {
		Result struct {
			ObjectID string `json:"objectId"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return "", err
	}
	if answer.Result.ObjectID == "" {
		return "", fmt.Errorf("the page answered %s", truncate(string(raw), 200))
	}
	return answer.Result.ObjectID, nil
}

// callOn calls a function of one argument on a held object and returns its
// value.
func (s *webSession) callOn(ctx context.Context, objectID, function string, arg any) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, pageAnswerLimit)
	defer cancel()
	raw, err := s.client.Call(ctx, "", "Runtime.callFunctionOn", map[string]any{
		"objectId": objectID, "functionDeclaration": function, "returnByValue": true,
		"arguments": []map[string]any{{"value": arg}},
	})
	if err != nil {
		return nil, err
	}
	var answer struct {
		Result remoteObject `json:"result"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return nil, err
	}
	return answer.Result.Value, nil
}
