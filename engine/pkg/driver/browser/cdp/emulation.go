package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// setDeviceEmulation, resetDeviceEmulation and getDeviceEmulation on the
// browser, and setDarkMode and toggleDarkMode, which share their state: CDP
// overrides (the Emulation domain) on the current tab.
//
// An override belongs to one tab's DevTools session, so the driver keeps
// the state in force and, for each tab it wrote to, what that tab holds.
// giveTab sends a tab only what differs. openTab, switchTab and closeTab
// give the state to the tab they make current (emulateTab).
//
// Tabs that share a renderer process share one time zone and one Intl
// locale. A second tab's setLocaleOverride is refused while the first holds
// one, and closing the tab that set them takes both from the others. So
// only the current tab ever holds those two: before either is sent to a
// tab, every other holder is cleared of both. A tab left behind keeps its
// other overrides.
//
// Chromium answers no emulation call for a tab that is busy or shows a
// dialog. The current tab's calls have no limit of their own: a step that
// waits on them stalls (stall.go). Any other tab is only ever cleared,
// within otherTabWait, and one that does not answer is left alone until it
// is made current.
//
// A DevTools frontend may share a tab, and what the tab holds is sent again
// once it has gone (devtools.go). So that no old value goes last, whatever
// writes to a tab holds the tab's send lock (tabNotes) around its writes and
// the record of them: giveTab, clearTab, emulateFocus, resendTab, and
// tabView's send, clear and layOut (viewport.go). Each takes the lock of the one tab
// it writes to. giveTab keeps its own while clearHolders takes the others',
// which leave that tab out. Driver.followMu, where it is held too, is taken
// first: who holds a send lock never waits for it.
//
// emulation.mu guards the state in memory and is never held across a CDP
// call or a wait for a send lock, so getDeviceEmulation and the session's
// end answer at once while a step is stuck.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"maps"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// otherTabWait bounds all the calls a step makes to one tab that is not the
// current one. Tests shorten it.
var otherTabWait = 2 * time.Second

// cdpMethodNotFound is the code of a CDP method the browser does not have.
const cdpMethodNotFound = -32601

// tabSettings are the overrides a tab holds. Locale is Intl's; language is
// the locale navigator.languages and Accept-Language follow, which a tab
// that is no longer current keeps.
type tabSettings struct {
	flow.DeviceEmulation
	language string
}

// settingsOf is what the current tab holds with state in force.
func settingsOf(state flow.DeviceEmulation) tabSettings {
	return tabSettings{DeviceEmulation: state.Clone(), language: state.Locale}
}

func (s tabSettings) clone() tabSettings {
	return tabSettings{DeviceEmulation: s.Clone(), language: s.language}
}

func (s tabSettings) empty() bool { return s.IsZero() && s.language == "" }

// without is s with keys taken out, every key when there are none.
func (s tabSettings) without(keys []string) tabSettings {
	out := tabSettings{DeviceEmulation: s.Without(keys), language: s.language}
	if len(keys) == 0 || slices.Contains(keys, flow.EmulationLocale) {
		out.language = ""
	}
	return out
}

// holdsShared reports whether s has an override that tabs of one process
// share.
func (s tabSettings) holdsShared() bool { return s.Timezone != "" || s.Locale != "" }

// withoutShared is s as a tab keeps it once another is made current.
func (s tabSettings) withoutShared() tabSettings {
	return tabSettings{DeviceEmulation: s.Without([]string{flow.EmulationTimezone, flow.EmulationLocale}), language: s.language}
}

// emulatedTab is one tab the emulation has been applied to.
type emulatedTab struct {
	page  *rod.Page
	holds tabSettings
	// languages are the page's own navigator.languages, read before the
	// first locale.
	languages string
	// unanswered marks a tab that did not answer a clear in time. It is
	// left alone until it is made current.
	unanswered bool
}

// emulation is the driver's emulation state.
type emulation struct {
	mu    sync.Mutex
	ended bool
	state flow.DeviceEmulation
	tabs  map[proto.TargetTargetID]*emulatedTab
	notes map[proto.TargetTargetID]*tabNotes
}

// tabNotes is a tab's send lock, and what Mason has set on the tab beside
// its emulation. Unlike an emulatedTab, which goes once the tab holds
// nothing, it is kept from its first use until the tab closes: a lock that
// was made anew would not hold off who has the old one.
type tabNotes struct {
	page *rod.Page
	held chan struct{} // the lock: full while it is held

	// focus is set once a clipboard grant has turned focus emulation on,
	// for good. emulation.mu guards it.
	focus bool
	// owed is set while the end of a frontend's session has left the tab's
	// viewport to be sent (resendTab). emulation.mu guards it.
	owed bool
}

func (n *tabNotes) lock(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case n.held <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (n *tabNotes) unlock() { <-n.held }

// notesOn returns the notes of page's tab.
func (d *Driver) notesOn(page *rod.Page) *tabNotes {
	e := &d.emulation
	e.mu.Lock()
	n := e.notes[page.TargetID]
	e.mu.Unlock()
	if n != nil {
		return n
	}
	// page may be a copy with a time limit of its own. go-rod keeps the
	// tab's.
	if tab, err := page.Browser().PageFromTarget(page.TargetID); err == nil {
		page = tab
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if n = e.notes[page.TargetID]; n == nil {
		e.pruneLocked()
		n = &tabNotes{page: page, held: make(chan struct{}, 1)}
		if e.notes == nil {
			e.notes = map[proto.TargetTargetID]*tabNotes{}
		}
		e.notes[page.TargetID] = n
	}
	return n
}

// heldOn is what a tab holds, and whether Mason emulates focus there. One
// that did not answer a clear holds nothing: Chrome does the clear once the
// tab is free.
func (d *Driver) heldOn(target string) (holds tabSettings, focus bool) {
	e := &d.emulation
	e.mu.Lock()
	defer e.mu.Unlock()
	if tab := e.tabs[proto.TargetTargetID(target)]; tab != nil && !tab.unanswered {
		holds = tab.holds.clone()
	}
	n := e.notes[proto.TargetTargetID(target)]
	return holds, n != nil && n.focus
}

// emulateFocus makes page answer as the focused one until it closes.
func (d *Driver) emulateFocus(page *rod.Page) error {
	n := d.notesOn(page)
	if err := n.lock(page.GetContext()); err != nil {
		return err
	}
	defer n.unlock()
	if err := (proto.EmulationSetFocusEmulationEnabled{Enabled: true}).Call(page); err != nil {
		return err
	}
	d.emulation.mu.Lock()
	n.focus = true
	d.emulation.mu.Unlock()
	d.devtools.focusHeld(page.TargetID)
	return nil
}

// emulationWrite is one CDP call of an emulation, and what it leaves the
// tab holding.
type emulationWrite struct {
	shared bool // the time zone or Intl's locale (tabSettings.holdsShared)
	send   func(d *Driver, page *rod.Page, tab *emulatedTab) error
	done   func(*tabSettings)
}

// emulationWrites are the calls that take a tab from what it holds to what
// it is to hold, in the order they are sent. safeAreaInsets comes first:
// an older Chrome does not have its method, and the step is then refused
// with nothing else changed.
func emulationWrites(holds, want tabSettings) []emulationWrite {
	var writes []emulationWrite
	add := func(shared bool, send func(*Driver, *rod.Page, *emulatedTab) error, done func(*tabSettings)) {
		writes = append(writes, emulationWrite{shared: shared, send: send, done: done})
	}
	if !reflect.DeepEqual(holds.SafeAreaInsets, want.SafeAreaInsets) {
		insets := want.SafeAreaInsets
		add(false, func(_ *Driver, page *rod.Page, _ *emulatedTab) error { return sendSafeAreaInsets(page, insets) },
			func(s *tabSettings) { s.SafeAreaInsets = insets })
	}
	if holds.Media != want.Media || !maps.Equal(holds.MediaFeatures, want.MediaFeatures) {
		media := func(features map[string]string) {
			add(false, func(_ *Driver, page *rod.Page, _ *emulatedTab) error { return sendMedia(page, want.Media, features) },
				func(s *tabSettings) { s.Media, s.MediaFeatures = want.Media, maps.Clone(features) })
		}
		if holds.MediaFeatures[flow.FeatureForcedColors] == "active" && want.MediaFeatures[flow.FeatureForcedColors] == "" {
			// Forced colours stay active once they are only left out.
			off := map[string]string{flow.FeatureForcedColors: "none"}
			maps.Copy(off, want.MediaFeatures)
			media(off)
		}
		media(want.MediaFeatures)
	}
	if !reflect.DeepEqual(holds.Touch, want.Touch) {
		touch := want.Touch
		add(false, func(_ *Driver, page *rod.Page, _ *emulatedTab) error { return sendTouch(page, touch) },
			func(s *tabSettings) { s.Touch = touch })
	}
	if holds.Timezone != want.Timezone {
		add(true, func(_ *Driver, page *rod.Page, _ *emulatedTab) error {
			return proto.EmulationSetTimezoneOverride{TimezoneID: want.Timezone}.Call(page)
		}, func(s *tabSettings) { s.Timezone = want.Timezone })
	}
	if holds.Locale != want.Locale {
		add(true, func(_ *Driver, page *rod.Page, _ *emulatedTab) error {
			return proto.EmulationSetLocaleOverride{Locale: want.Locale}.Call(page)
		}, func(s *tabSettings) { s.Locale = want.Locale })
	}
	if holds.language != want.language {
		add(false, func(d *Driver, page *rod.Page, tab *emulatedTab) error {
			return d.sendLanguage(page, tab, want.language)
		},
			func(s *tabSettings) { s.language = want.language })
	}
	return writes
}

// sendSafeAreaInsets overrides env(safe-area-inset-*), or with nil insets
// removes the override. go-rod has no type for the method.
func sendSafeAreaInsets(page *rod.Page, insets *flow.SafeAreaInsets) error {
	_, err := page.Call(page.GetContext(), string(page.SessionID), methodInsets, map[string]any{"insets": insetsOf(insets)})
	var cdpErr *rodcdp.Error
	if errors.As(err, &cdpErr) && cdpErr.Code == cdpMethodNotFound {
		return &core.UnsupportedError{Msg: core.UnsupportedEmulationMessage("web", []string{flow.EmulationSafeAreaInsets})}
	}
	return err
}

// sendMedia overrides the media type and features. The call replaces the
// whole override, so it carries every feature in force.
func sendMedia(page *rod.Page, media string, features map[string]string) error {
	req := proto.EmulationSetEmulatedMedia{Media: media}
	for _, name := range flow.MediaFeatureNames {
		if v := features[name]; v != "" {
			req.Features = append(req.Features, &proto.EmulationMediaFeature{Name: name, Value: v})
		}
	}
	return req.Call(page)
}

// sendTouch emulates a touch screen, or none. Taking the override back makes
// Chromium read the host's own pointers again, over the mouse that
// finePointerSettings gives headless Chrome on Linux: on a host with none,
// the open page has no pointer and no hover until its next document. No CDP
// call sets them.
func sendTouch(page *rod.Page, touch *flow.TouchEmulation) error {
	return touchCall(touch).Call(page)
}

// touchCall is the call that emulates touch, or none.
func touchCall(touch *flow.TouchEmulation) proto.EmulationSetTouchEmulationEnabled {
	req := proto.EmulationSetTouchEmulationEnabled{}
	if touch != nil && touch.Enabled {
		req.Enabled, req.MaxTouchPoints = true, &touch.MaxTouchPoints
	}
	return req
}

// sendLanguage makes navigator.language(s) and Accept-Language follow
// locale, or sets the page's own languages again: an empty override would
// leave the emulated ones on the page until its next document. The empty
// user agent keeps the browser's own, with its client hints.
func (d *Driver) sendLanguage(page *rod.Page, tab *emulatedTab, locale string) error {
	e := &d.emulation
	e.mu.Lock()
	languages := tab.languages
	e.mu.Unlock()
	if languages == "" {
		// A page made current may be on its way to another document.
		obj, err := evalPageRetry(page, rod.Eval(`() => navigator.languages.join(',')`))
		if err != nil {
			return fmt.Errorf("read the page's languages: %w", err)
		}
		languages = obj.Value.Str()
		e.mu.Lock()
		tab.languages = languages
		e.mu.Unlock()
		if err := d.emulationReady(page); err != nil {
			return err
		}
	}
	if locale != "" {
		languages = acceptLanguages(locale)
	}
	return proto.EmulationSetUserAgentOverride{AcceptLanguage: languages}.Call(page)
}

// acceptLanguages is a locale's language list: en-GB,en.
func acceptLanguages(locale string) string {
	if base, _, ok := strings.Cut(locale, "-"); ok {
		return locale + "," + base
	}
	return locale
}

// emulationReady is checked before each call to page: it fails once the
// session's end has run, and when the page is gone.
func (d *Driver) emulationReady(page *rod.Page) error {
	d.emulation.mu.Lock()
	defer d.emulation.mu.Unlock()
	if d.emulation.ended {
		return core.ErrSessionEnding
	}
	return page.GetContext().Err()
}

// pruneLocked forgets the tabs that have closed. e.mu is held.
func (e *emulation) pruneLocked() {
	maps.DeleteFunc(e.tabs, func(_ proto.TargetTargetID, t *emulatedTab) bool { return t.page.GetContext().Err() != nil })
	maps.DeleteFunc(e.notes, func(_ proto.TargetTargetID, n *tabNotes) bool { return n.page.GetContext().Err() != nil })
}

// forget drops a closed tab. Its notes go with its page (pruneLocked): one
// that did not close after all keeps its lock.
func (e *emulation) forget(page *rod.Page) {
	e.mu.Lock()
	defer e.mu.Unlock()
	delete(e.tabs, page.TargetID)
}

// emulating reports whether any tab holds, or may still hold, an override.
func (e *emulation) emulating() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.tabs) > 0
}

// inForce reports whether a tab made current now has an override to take or
// to lose.
func (e *emulation) inForce() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return !e.ended && (!e.state.IsZero() || len(e.tabs) > 0)
}

// writeTab sends one write to tab and records what it left there, and with
// inForce in the state too. The caller holds the tab's send lock.
func (d *Driver) writeTab(page *rod.Page, tab *emulatedTab, w emulationWrite, inForce bool) error {
	if err := d.emulationReady(page); err != nil {
		return err
	}
	if err := w.send(d, page, tab); err != nil {
		return err
	}
	e := &d.emulation
	e.mu.Lock()
	before := tab.holds.clone()
	w.done(&tab.holds)
	media := before.Media != tab.holds.Media || !maps.Equal(before.MediaFeatures, tab.holds.MediaFeatures)
	insets := !reflect.DeepEqual(before.SafeAreaInsets, tab.holds.SafeAreaInsets)
	touch := !reflect.DeepEqual(before.Touch, tab.holds.Touch)
	if inForce && !e.ended {
		state := settingsOf(e.state)
		w.done(&state)
		e.state = state.DeviceEmulation
	}
	e.mu.Unlock()
	d.devtools.emulationChanged(page.TargetID, media, insets, touch)
	return nil
}

// giveTab takes page to want, with no time limit of its own. With inForce
// the page is the current one, and each write that succeeds is the state in
// force from then on. It stops at the first write that fails, or with
// keepGoing sends the rest too and answers the first error.
func (d *Driver) giveTab(page *rod.Page, want tabSettings, inForce, keepGoing bool) error {
	n := d.notesOn(page)
	if err := n.lock(page.GetContext()); err != nil {
		return err
	}
	defer n.unlock()
	e := &d.emulation
	e.mu.Lock()
	if e.ended {
		e.mu.Unlock()
		return core.ErrSessionEnding
	}
	e.pruneLocked()
	tab := e.tabs[page.TargetID]
	if tab == nil {
		tab = &emulatedTab{page: page}
	}
	writes := emulationWrites(tab.holds, want)
	if len(writes) > 0 {
		if e.tabs == nil {
			e.tabs = map[proto.TargetTargetID]*emulatedTab{}
		}
		e.tabs[page.TargetID] = tab
	}
	e.mu.Unlock()

	var first error
	cleared := false
	for _, w := range writes {
		if w.shared && !cleared {
			d.clearHolders(page)
			cleared = true
		}
		if err := d.writeTab(page, tab, w, inForce); err != nil {
			if first == nil {
				first = err
			}
			if !keepGoing || errors.Is(err, core.ErrSessionEnding) {
				break
			}
		}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if tab.holds.empty() {
		delete(e.tabs, page.TargetID)
	}
	return first
}

// clearHolders takes the time zone and Intl's locale from every tab but
// page that holds either.
func (d *Driver) clearHolders(page *rod.Page) {
	d.clearTabs(page, func(holds tabSettings) tabSettings {
		if holds.holdsShared() {
			return holds.withoutShared()
		}
		return holds
	})
}

// clearTabs takes every tab but page, and but those that no longer answer,
// to what keep leaves of its overrides, all of them side by side.
func (d *Driver) clearTabs(page *rod.Page, keep func(tabSettings) tabSettings) {
	e := &d.emulation
	var wg sync.WaitGroup
	e.mu.Lock()
	e.pruneLocked()
	for id, tab := range e.tabs {
		if id == page.TargetID || tab.unanswered {
			continue
		}
		if writes := emulationWrites(tab.holds, keep(tab.holds.clone())); len(writes) > 0 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				d.clearTab(tab, writes)
			}()
		}
	}
	e.mu.Unlock()
	wg.Wait()
}

// clearTab sends one tab its writes within otherTabWait. A tab that fails
// one is logged and marked unanswered, never the step's failure. The time
// zone and the locale go first and side by side, so that both are cleared
// once a busy tab is free, whether or not it answered in time. The time
// starts once it has the tab's send lock, which resendTab holds for no
// longer than recordCallWait, so both are always sent.
func (d *Driver) clearTab(tab *emulatedTab, writes []emulationWrite) {
	n := d.notesOn(tab.page)
	if n.lock(tab.page.GetContext()) != nil {
		return // it has closed
	}
	defer n.unlock()
	ctx, cancel := context.WithTimeout(tab.page.GetContext(), otherTabWait)
	defer cancel()
	page := tab.page.Context(ctx)
	errs := make([]error, len(writes))
	var wg sync.WaitGroup
	for i, w := range writes {
		if w.shared {
			wg.Add(1)
			go func() {
				defer wg.Done()
				errs[i] = d.writeTab(page, tab, w, false)
			}()
		}
	}
	wg.Wait()
	err := errors.Join(errs...)
	for _, w := range writes {
		if err == nil && !w.shared {
			err = d.writeTab(page, tab, w, false)
		}
	}
	e := &d.emulation
	e.mu.Lock()
	defer e.mu.Unlock()
	switch {
	case tab.page.GetContext().Err() != nil || err == nil && tab.holds.empty():
		delete(e.tabs, tab.page.TargetID)
	case err != nil && !errors.Is(err, core.ErrSessionEnding):
		tab.unanswered = true
		log.Printf("[browser] a tab that is not current did not clear its emulation, and is left alone until it is made current: %v", err)
	}
}

// emulateTab gives page, which is about to be or has just been made
// current, the emulation in force. It sends nothing when there is none and
// the page holds none. A tab that did not answer an earlier clear is
// cleared first.
func (d *Driver) emulateTab(page *rod.Page) error {
	e := &d.emulation
	e.mu.Lock()
	want := settingsOf(e.state)
	tab := e.tabs[page.TargetID]
	unanswered := tab != nil && tab.unanswered
	idle := e.ended || want.empty() && tab == nil
	e.mu.Unlock()
	if idle {
		return nil
	}
	if unanswered {
		if err := d.giveTab(page, tabSettings{}, false, false); err != nil {
			return err
		}
		e.mu.Lock()
		tab.unanswered = false
		e.mu.Unlock()
	}
	return d.giveTab(page, want, false, false)
}

// returnEmulation gives the current tab its emulation back after a step
// that could not leave it.
func (d *Driver) returnEmulation() {
	if err := d.emulateTab(d.page); err != nil {
		log.Printf("[browser] the current tab did not get its emulation back: %v", err)
	}
}

// changeEmulation merges want into the state on the current tab. When the
// browser refuses a write, the ones this call had already made are undone.
func (d *Driver) changeEmulation(want flow.DeviceEmulation) error {
	page := d.page
	e := &d.emulation
	e.mu.Lock()
	before := tabSettings{}
	if tab := e.tabs[page.TargetID]; tab != nil {
		before = tab.holds.clone()
	}
	next := settingsOf(e.state.Merge(want))
	e.mu.Unlock()
	err := d.giveTab(page, next, true, false)
	if err != nil && !errors.Is(err, core.ErrSessionEnding) {
		if undo := d.giveTab(page, before, true, true); undo != nil {
			log.Printf("[browser] a failed emulation was not undone: %v", undo)
		}
	}
	return err
}

// clearEmulation takes keys, or every key, out of the state on the current
// tab and off every other tab that holds them.
func (d *Driver) clearEmulation(keys []string) error {
	e := &d.emulation
	e.mu.Lock()
	next := settingsOf(e.state.Without(keys))
	e.mu.Unlock()
	err := d.giveTab(d.page, next, true, true)
	d.dropUnheld(next)
	if !errors.Is(err, core.ErrSessionEnding) {
		d.clearTabs(d.page, func(holds tabSettings) tabSettings { return holds.without(keys) })
	}
	return err
}

// dropUnheld takes out of the state each key that next, the state after a
// reset, does not name and the current tab does not hold: giveTab makes no
// write for one, as after a closeTab whose next tab took no emulation.
func (d *Driver) dropUnheld(next tabSettings) {
	e := &d.emulation
	e.mu.Lock()
	defer e.mu.Unlock()
	keep := next.Keys()
	if tab := e.tabs[d.page.TargetID]; tab != nil {
		keep = append(keep, tab.holds.Keys()...)
	}
	for _, key := range e.state.Keys() {
		if !slices.Contains(keep, key) {
			e.state = e.state.Without([]string{key})
		}
	}
}

// emulationStep runs one of the steps the executor calls directly as
// Execute runs any other: under the stall watchdog, with a dialog left open
// between steps accepted first.
func (d *Driver) emulationStep(step flow.Step, change func() error) *core.CommandResult {
	fail := func(err error) *core.CommandResult {
		if !strings.HasPrefix(err.Error(), string(step.Type())+":") {
			err = fmt.Errorf("%s: %w", step.Type(), err)
		}
		return errorResult(err, err.Error())
	}
	e := &d.emulation
	e.mu.Lock()
	ended := e.ended
	e.mu.Unlock()
	if ended {
		return fail(core.ErrSessionEnding)
	}
	return d.watch(step, func() *core.CommandResult {
		start := time.Now()
		defer d.beginStep(step)()
		d.followForStep(step) // viewport.go
		result := successResult("", nil)
		if err := change(); err != nil {
			result = fail(err)
		}
		result.Duration = time.Since(start)
		return result
	})
}

// UnsupportedEmulation implements core.DeviceEmulator. The browser takes
// every key. A Chrome without the safe-area override says so when it is
// set, before anything else is.
func (d *Driver) UnsupportedEmulation(flow.DeviceEmulation) ([]string, error) { return nil, nil }

// SetDeviceEmulation implements core.DeviceEmulator. A browser has no
// per-app locale, so an app id means nothing here.
func (d *Driver) SetDeviceEmulation(want flow.DeviceEmulation, _ string) *core.CommandResult {
	want.AppID = ""
	step := &flow.SetDeviceEmulationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetDeviceEmulation}, DeviceEmulation: want}
	return d.emulationStep(step, func() error { return d.changeEmulation(want) })
}

// ResetDeviceEmulation implements core.DeviceEmulator.
func (d *Driver) ResetDeviceEmulation(keys []string) *core.CommandResult {
	step := &flow.ResetDeviceEmulationStep{BaseStep: flow.BaseStep{StepType: flow.StepResetDeviceEmulation}, Keys: keys}
	return d.emulationStep(step, func() error { return d.clearEmulation(keys) })
}

// DeviceEmulation implements core.DeviceEmulator.
func (d *Driver) DeviceEmulation() flow.DeviceEmulation {
	d.emulation.mu.Lock()
	defer d.emulation.mu.Unlock()
	return d.emulation.state.Clone()
}

// EndDeviceEmulation implements core.DeviceEmulator. It sends nothing: the
// overrides live in the browser's DevTools sessions, and Close closes the
// browser next.
func (d *Driver) EndDeviceEmulation(context.Context) error {
	e := &d.emulation
	e.mu.Lock()
	defer e.mu.Unlock()
	e.ended, e.state, e.tabs = true, flow.DeviceEmulation{}, nil
	return nil
}
