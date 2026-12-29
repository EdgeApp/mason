package cdp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// emulationServer serves a page that carries the Accept-Language it was
// asked with, and /download, an attachment.
func emulationServer(t *testing.T) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/download" {
			w.Header().Set("Content-Disposition", "attachment; filename=a.bin")
			fmt.Fprint(w, "data")
			return
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<!DOCTYPE html><html><body data-al=%q style="padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)">page</body></html>`, r.Header.Get("Accept-Language"))
	}))
	t.Cleanup(ts.Close)
	return ts
}

// pageReading is what a page sees of the emulated settings.
type pageReading struct {
	Zone     string
	Offset   int // of 2026-01-01, in minutes
	Locale   string
	Language string
	Langs    string
	Accept   string // the Accept-Language the page was requested with
	Motion   bool
	Contrast bool
	Dark     bool
	Forced   bool
	Print    bool
	Coarse   bool
	NoHover  bool
	Points   int
	Padding  string
	UA       string
	Brands   string
}

func readPage(t *testing.T, page *rod.Page) pageReading {
	t.Helper()
	obj, err := page.Timeout(10 * time.Second).Eval(`() => {
		const mm = (q) => matchMedia(q).matches, o = Intl.DateTimeFormat().resolvedOptions()
		return JSON.stringify({
			Zone: o.timeZone, Offset: new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset(), Locale: o.locale,
			Language: navigator.language, Langs: navigator.languages.join(), Accept: document.body.dataset.al ?? '',
			Motion: mm('(prefers-reduced-motion: reduce)'), Contrast: mm('(prefers-contrast: more)'),
			Dark: mm('(prefers-color-scheme: dark)'), Forced: mm('(forced-colors: active)'), Print: mm('print'),
			Coarse: mm('(pointer: coarse)'), NoHover: mm('(hover: none)'), Points: navigator.maxTouchPoints,
			Padding: getComputedStyle(document.body).padding, UA: navigator.userAgent, Brands: JSON.stringify(navigator.userAgentData ?? null),
		})
	}`)
	if err != nil {
		t.Fatalf("read the page: %v", err)
	}
	var r pageReading
	if err := json.Unmarshal([]byte(obj.Value.Str()), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// intl is a page's Intl locale and zone.
func intl(t *testing.T, page *rod.Page) string {
	t.Helper()
	r := readPage(t, page)
	return r.Locale + " " + r.Zone
}

// touchReset is want as a page reads it once touch has been reset without a
// reload: a headless browser on a Linux host with no mouse has no hover until
// its next document (sendTouch).
func touchReset(want, got pageReading) pageReading {
	if runtime.GOOS == "linux" {
		want.NoHover = got.NoHover
	}
	return want
}

func everyKey() flow.DeviceEmulation {
	return flow.DeviceEmulation{
		Timezone: "America/New_York", Locale: "en-GB", Media: "print",
		MediaFeatures: map[string]string{
			flow.FeatureReducedMotion: "reduce", flow.FeatureContrast: "more", flow.FeatureColorScheme: "dark", flow.FeatureForcedColors: "active",
		},
		Touch:          &flow.TouchEmulation{Enabled: true, MaxTouchPoints: 5},
		SafeAreaInsets: &flow.SafeAreaInsets{Top: 59, Bottom: 34},
	}
}

// emulated is base under everyKey, on a document requested with accept.
func emulated(base pageReading, accept string) pageReading {
	return pageReading{
		Zone: "America/New_York", Offset: 300, Locale: "en-GB", Language: "en-GB", Langs: "en-GB,en", Accept: accept,
		Motion: true, Contrast: true, Dark: true, Forced: true, Print: true, Coarse: true, NoHover: true, Points: 5,
		Padding: "59px 0px 34px", UA: base.UA, Brands: base.Brands,
	}
}

const acceptGB = "en-GB,en;q=0.9"

// cdpCall is one CDP call the recorder saw.
type cdpCall struct{ session, method, params string }

// callRecorder is the browser's CDP client with every call noted, and
// refusals answered for the methods named in refuse.
type callRecorder struct {
	*rod.Browser
	mu     sync.Mutex
	calls  []cdpCall
	refuse map[string]error
	fail   func(cdpCall) error // the refusal of one call
	after  func(cdpCall)
	early  func(cdpCall) <-chan error // what answers a call that Chrome has not answered yet
}

func (c *callRecorder) Event() <-chan *rodcdp.Event { return nil }

func (c *callRecorder) Call(ctx context.Context, session, method string, params interface{}) ([]byte, error) {
	raw, _ := json.Marshal(params)
	call := cdpCall{session, method, string(raw)}
	c.mu.Lock()
	c.calls = append(c.calls, call)
	err := c.refuse[method+string(raw)] // by params, by method, by session and method
	for _, key := range []string{method, session + " " + method} {
		if err == nil {
			err = c.refuse[key]
		}
	}
	if err == nil && c.fail != nil {
		err = c.fail(call)
	}
	after := c.after
	var early <-chan error
	if c.early != nil {
		early = c.early(call)
	}
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if early != nil {
		return c.callUntil(ctx, early, session, method, params)
	}
	res, err := c.Browser.Call(ctx, session, method, params)
	if after != nil {
		after(call)
	}
	return res, err
}

// callUntil is a call that early may answer before Chrome does.
func (c *callRecorder) callUntil(ctx context.Context, early <-chan error, session, method string, params interface{}) ([]byte, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type answer struct {
		res []byte
		err error
	}
	answered := make(chan answer, 1)
	go func() {
		res, err := c.Browser.Call(ctx, session, method, params)
		answered <- answer{res, err}
	}()
	select {
	case a := <-answered:
		return a.res, a.err
	case err := <-early:
		return nil, err
	}
}

// take returns the emulation calls since the last take, those to page only
// when it names one.
func (c *callRecorder) take(page *rod.Page) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	calls := c.calls
	c.calls = nil
	var out []string
	for _, call := range calls {
		if page != nil && call.session != string(page.SessionID) {
			continue
		}
		switch call.method {
		case "Emulation.setDeviceMetricsOverride", "Emulation.setFocusEmulationEnabled":
		default:
			if name, ok := strings.CutPrefix(call.method, "Emulation."); ok {
				out = append(out, name)
			}
		}
	}
	return out
}

// recordCalls puts a recorder between d and its browser.
func recordCalls(d *Driver) *callRecorder {
	c := &callRecorder{Browser: d.browser.Context(d.browser.GetContext()), refuse: map[string]error{}}
	d.browser.Client(c)
	return c
}

func (c *callRecorder) set(f func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	f()
}

func ok(t *testing.T, r *core.CommandResult) {
	t.Helper()
	if !r.Success {
		t.Fatalf("step failed: %v", r.Error)
	}
}

func openTab(t *testing.T, d *Driver, url, label string) *rod.Page {
	t.Helper()
	ok(t, d.Execute(&flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}, URL: url, TabLabel: label}))
	return d.page
}

func switchStep(label string) *flow.SwitchTabStep {
	return &flow.SwitchTabStep{BaseStep: flow.BaseStep{StepType: flow.StepSwitchTab}, TabLabel: label}
}

func closeStep() *flow.CloseTabStep {
	return &flow.CloseTabStep{BaseStep: flow.BaseStep{StepType: flow.StepCloseTab}}
}

func darkStep(on bool) *flow.SetDarkModeStep {
	return &flow.SetDarkModeStep{BaseStep: flow.BaseStep{StepType: flow.StepSetDarkMode}, Enabled: on}
}

// openPopup opens a popup from the current page, in the page's process, and
// switches to it.
func openPopup(t *testing.T, d *Driver, url string) (opener, popup *rod.Page) {
	t.Helper()
	opener = d.page
	if _, err := opener.Eval(`(u) => { window.popup = window.open(u) }`, url); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if r := d.Execute(&flow.SwitchTabStep{BaseStep: flow.BaseStep{StepType: flow.StepSwitchTab}, URL: url}); r.Success {
			if err := d.page.WaitLoad(); err != nil {
				t.Fatal(err)
			}
			return opener, d.page
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("the popup never opened")
	return nil, nil
}

// oneHolder fails when any tab but the current one holds the time zone or
// the locale, or the current one does not hold the state's.
func oneHolder(t *testing.T, d *Driver) {
	t.Helper()
	e := &d.emulation
	e.mu.Lock()
	defer e.mu.Unlock()
	for id, tab := range e.tabs {
		if id != d.page.TargetID && tab.holds.holdsShared() {
			t.Errorf("a tab that is not current holds %s", tab.holds)
		}
	}
	if tab := e.tabs[d.page.TargetID]; tab == nil || tab.holds.Timezone != e.state.Timezone || tab.holds.Locale != e.state.Locale {
		t.Errorf("the current tab does not hold %s", e.state)
	}
}

func TestEmulation_EveryKeyAcrossNavigation(t *testing.T) {
	ts := emulationServer(t)
	d := newTestDriver(t, ts.URL)
	base := readPage(t, d.page)
	ok(t, d.SetDeviceEmulation(everyKey(), "com.ignored"))
	if got := d.DeviceEmulation(); got.String() != everyKey().String() || got.AppID != "" {
		t.Errorf("state = %s", got)
	}
	want := emulated(base, base.Accept)
	if got := readPage(t, d.page); got != want {
		t.Errorf("page = %+v\nwant   %+v", got, want)
	}
	want.Accept = acceptGB
	for _, url := range []string{ts.URL + "/2", strings.Replace(ts.URL, "127.0.0.1", "localhost", 1) + "/3"} {
		ok(t, d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: url}))
		if got := readPage(t, d.page); got != want {
			t.Errorf("%s = %+v\nwant   %+v", url, got, want)
		}
	}
	// One zone reset leaves the rest; a bare reset gives back the first
	// reading, with no reload.
	ok(t, d.ResetDeviceEmulation([]string{flow.EmulationTimezone}))
	want.Zone, want.Offset = base.Zone, base.Offset
	if got := readPage(t, d.page); got != want {
		t.Errorf("zone reset = %+v\nwant   %+v", got, want)
	}
	ok(t, d.ResetDeviceEmulation(nil))
	wantReset := base
	wantReset.Accept = acceptGB
	if got := readPage(t, d.page); got != touchReset(wantReset, got) {
		t.Errorf("reset = %+v\nwant   %+v", got, wantReset)
	}
	ok(t, d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: ts.URL + "/4"}))
	if got := readPage(t, d.page); got != base {
		t.Errorf("the next document after a reset = %+v\nwant   %+v", got, base)
	}
	if got := d.DeviceEmulation(); !got.IsZero() || len(d.emulation.tabs) != 0 {
		t.Errorf("state after reset = %s, %d tabs", got, len(d.emulation.tabs))
	}
}

func TestEmulation_SharesDarkModeInEitherOrder(t *testing.T) {
	d := newTestDriver(t, emulationServer(t).URL)
	base := readPage(t, d.page)
	motion := flow.DeviceEmulation{MediaFeatures: map[string]string{flow.FeatureReducedMotion: "reduce"}}
	for name, steps := range map[string][]func() *core.CommandResult{
		"dark first":   {func() *core.CommandResult { return d.Execute(darkStep(!base.Dark)) }, func() *core.CommandResult { return d.SetDeviceEmulation(motion, "") }},
		"motion first": {func() *core.CommandResult { return d.SetDeviceEmulation(motion, "") }, func() *core.CommandResult { return d.Execute(darkStep(!base.Dark)) }},
	} {
		for _, step := range steps {
			ok(t, step())
		}
		if got := readPage(t, d.page); !got.Motion || got.Dark == base.Dark {
			t.Errorf("%s = %+v", name, got)
		}
		if got := d.DeviceEmulation().Keys(); !slices.Equal(got, []string{flow.FeatureReducedMotion, flow.FeatureColorScheme}) {
			t.Errorf("%s: state = %v", name, got)
		}
		ok(t, d.Execute(&flow.ToggleDarkModeStep{BaseStep: flow.BaseStep{StepType: flow.StepToggleDarkMode}}))
		if got := readPage(t, d.page); !got.Motion || got.Dark != base.Dark {
			t.Errorf("%s, toggled = %+v", name, got)
		}
		ok(t, d.ResetDeviceEmulation([]string{flow.EmulationMediaFeatures}))
		if got := readPage(t, d.page); got != base {
			t.Errorf("%s, reset = %+v", name, got)
		}
	}
}

// Forced colours and the locale go without a reload, each on its own.
func TestEmulation_ResetsForcedColorsAndLocaleLive(t *testing.T) {
	d := newTestDriver(t, emulationServer(t).URL)
	base := readPage(t, d.page)
	ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{Locale: "de", MediaFeatures: map[string]string{flow.FeatureForcedColors: "active", flow.FeatureContrast: "more"}}, ""))
	if got := readPage(t, d.page); got.Langs != "de" || got.Locale != "de" || !got.Forced {
		t.Fatalf("set = %+v", got)
	}
	ok(t, d.ResetDeviceEmulation([]string{flow.FeatureForcedColors}))
	if got := readPage(t, d.page); got.Forced || !got.Contrast || got.Locale != "de" {
		t.Errorf("forced colours reset = %+v", got)
	}
	ok(t, d.ResetDeviceEmulation([]string{flow.EmulationLocale}))
	if got := readPage(t, d.page); got.Locale != base.Locale || got.Langs != base.Langs || !got.Contrast {
		t.Errorf("locale reset = %+v", got)
	}
}

func TestEmulation_RefusedWrites(t *testing.T) {
	d := newTestDriver(t, emulationServer(t).URL)
	rec := recordCalls(d)
	base := readPage(t, d.page)

	// A Chrome without the safe-area override: nothing else is sent.
	rec.set(func() {
		rec.refuse["Emulation.setSafeAreaInsetsOverride"] = &rodcdp.Error{Code: cdpMethodNotFound, Message: "wasn't found"}
	})
	rec.take(nil)
	r := d.SetDeviceEmulation(everyKey(), "")
	var unsupported *core.UnsupportedError
	if r.Success || !errors.As(r.Error, &unsupported) || r.Message != "setDeviceEmulation: this web device cannot emulate safeAreaInsets; nothing was changed" {
		t.Fatalf("no safe-area support = %+v", r)
	}
	if got := rec.take(nil); !slices.Equal(got, []string{"setSafeAreaInsetsOverride"}) {
		t.Errorf("calls = %v", got)
	}

	// A write refused halfway: the ones before it are undone, and what the
	// session had before the step stays.
	rec.set(func() { rec.refuse = map[string]error{} })
	ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{Timezone: "UTC", MediaFeatures: map[string]string{flow.FeatureContrast: "more"}}, ""))
	rec.set(func() {
		rec.refuse["Emulation.setLocaleOverride"] = errors.New("Another locale override is already in effect")
	})
	r = d.SetDeviceEmulation(everyKey(), "")
	if r.Success || !strings.HasPrefix(r.Message, "setDeviceEmulation: Another locale override") {
		t.Fatalf("refused locale = %+v", r)
	}
	if got := d.DeviceEmulation().String(); got != "timezone UTC, prefers-contrast more" {
		t.Errorf("state = %s", got)
	}
	want := base
	want.Zone, want.Offset, want.Contrast = "UTC", 0, true
	if got := readPage(t, d.page); got != touchReset(want, got) {
		t.Errorf("page = %+v\nwant   %+v", got, want)
	}

	// A key that cannot be put back stays in the state.
	rec.set(func() {
		rec.refuse[`Emulation.setTouchEmulationEnabled{"enabled":false}`] = errors.New("no")
	})
	if r := d.SetDeviceEmulation(everyKey(), ""); r.Success {
		t.Fatal("the set succeeded")
	}
	if got := d.DeviceEmulation().Keys(); !slices.Equal(got, []string{flow.EmulationTimezone, flow.FeatureContrast, flow.EmulationTouch}) {
		t.Errorf("state = %v", got)
	}
	// A reset goes on past a refusal, and fails with it.
	if r := d.ResetDeviceEmulation(nil); r.Success || d.DeviceEmulation().String() != "touch 5 points" {
		t.Errorf("reset = %+v, state %s", r, d.DeviceEmulation())
	}
	// A dark mode the browser refuses fails as itself.
	rec.set(func() { rec.refuse = map[string]error{"Emulation.setEmulatedMedia": errors.New("no media")} })
	if r := d.Execute(darkStep(true)); r.Success || r.Message != "Failed to set dark mode: no media" {
		t.Errorf("setDarkMode = %+v", r)
	}
	// The page's languages that cannot be read fail the locale.
	rec.set(func() { rec.refuse = map[string]error{"Runtime.callFunctionOn": errors.New("no script")} })
	if r := d.SetDeviceEmulation(flow.DeviceEmulation{Locale: "fr"}, ""); r.Success || !strings.Contains(r.Message, "read the page's languages") {
		t.Errorf("unread languages = %+v", r)
	}
}

// openTab's first request and document have the emulation, and every tab
// step leaves the zone and the locale with the current tab alone.
func TestEmulation_FollowsTheCurrentTab(t *testing.T) {
	ts := emulationServer(t)
	d := newTestDriver(t, ts.URL)
	d.tabLabels["first"] = d.page
	base := readPage(t, d.page)
	ok(t, d.SetDeviceEmulation(everyKey(), ""))
	want := emulated(base, acceptGB)
	first := d.page
	second := openTab(t, d, ts.URL+"/second", "second")
	oneHolder(t, d)
	if got := readPage(t, second); got != want {
		t.Errorf("new tab = %+v\nwant   %+v", got, want)
	}
	ok(t, d.Execute(switchStep("first")))
	oneHolder(t, d)
	if got := readPage(t, first); got.Zone != want.Zone || got.Locale != want.Locale || !got.Motion {
		t.Errorf("first tab = %+v", got)
	}
	if got := readPage(t, second); got.Langs != "en-GB,en" || !got.Contrast {
		t.Errorf("a tab left behind keeps its other keys: %+v", got)
	}
	ok(t, d.Execute(switchStep("second")))
	oneHolder(t, d)
	ok(t, d.Execute(closeStep()))
	oneHolder(t, d)
	if d.page != first || intl(t, first) != "en-GB America/New_York" {
		t.Errorf("after closeTab: %s", intl(t, first))
	}
	// Reset clears a tab that is not current too.
	third := openTab(t, d, ts.URL+"/third", "third")
	ok(t, d.ResetDeviceEmulation(nil))
	for _, p := range []*rod.Page{first, third} {
		got := readPage(t, p)
		got.Accept = base.Accept
		if got != touchReset(base, got) {
			t.Errorf("after reset = %+v\nwant   %+v", got, base)
		}
	}
}

// A popup shares its opener's process, and with it one zone and one locale.
func TestEmulation_PopupInTheSameProcess(t *testing.T) {
	ts := emulationServer(t)
	const emulatedIntl = "de-DE Asia/Tokyo"
	set := flow.DeviceEmulation{Timezone: "Asia/Tokyo", Locale: "de-DE"}
	for name, leave := range map[string]func(t *testing.T, d *Driver, popup *rod.Page){
		"closeTab": func(t *testing.T, d *Driver, _ *rod.Page) { ok(t, d.Execute(closeStep())) },
		"switchTab, then window.close": func(t *testing.T, d *Driver, popup *rod.Page) {
			ok(t, d.Execute(switchStep("opener")))
			oneHolder(t, d)
			_, _ = popup.Eval(`() => { window.close() }`)
			select {
			case <-popup.GetContext().Done():
			case <-time.After(5 * time.Second):
				t.Fatal("the popup did not close")
			}
		},
		"window.close, then switchTab": func(t *testing.T, d *Driver, popup *rod.Page) {
			_, _ = popup.Eval(`() => { window.close() }`)
			<-popup.GetContext().Done()
			ok(t, d.Execute(switchStep("opener")))
		},
	} {
		t.Run(name, func(t *testing.T) {
			d := newTestDriver(t, ts.URL)
			d.tabLabels["opener"] = d.page
			ok(t, d.SetDeviceEmulation(set, ""))
			opener, popup := openPopup(t, d, ts.URL+"/popup")
			oneHolder(t, d)
			if got := intl(t, popup); got != emulatedIntl {
				t.Errorf("popup = %s", got)
			}
			ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{Locale: "fr-FR"}, ""))
			if got := intl(t, popup); got != "fr-FR Asia/Tokyo" {
				t.Errorf("popup, changed = %s", got)
			}
			leave(t, d, popup)
			oneHolder(t, d)
			for _, when := range []string{"at once", "after a navigation"} {
				if got := intl(t, opener); got != "fr-FR Asia/Tokyo" {
					t.Errorf("the opener %s = %s", when, got)
				}
				ok(t, d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: ts.URL + "/next"}))
			}
		})
	}
}

// With nothing emulated no tab step sends an emulation call, a popup is
// never attached for one, and a tab that closed itself gets none.
func TestEmulation_SendsNoNeedlessCall(t *testing.T) {
	ts := emulationServer(t)
	d := newTestDriver(t, ts.URL)
	d.tabLabels["first"] = d.page
	rec := recordCalls(d)
	first := d.page
	openTab(t, d, ts.URL+"/second", "second")
	ok(t, d.Execute(switchStep("first")))
	ok(t, d.Execute(switchStep("second")))
	ok(t, d.Execute(closeStep()))
	ok(t, d.ResetDeviceEmulation(nil))
	if got := rec.take(nil); len(got) != 0 {
		t.Errorf("calls with nothing emulated = %v", got)
	}

	ok(t, d.Execute(darkStep(true)))
	if got := rec.take(nil); !slices.Equal(got, []string{"setEmulatedMedia"}) {
		t.Errorf("setDarkMode = %v", got)
	}
	ok(t, d.Execute(darkStep(true)))
	if got := rec.take(nil); len(got) != 0 {
		t.Errorf("the same dark mode again = %v", got)
	}

	if _, err := first.Eval(`() => { window.open('/popup') }`); err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	rec.set(func() { rec.calls = nil })
	ok(t, d.SetDeviceEmulation(everyKey(), ""))
	ok(t, d.ResetDeviceEmulation(nil))
	rec.set(func() {
		for _, c := range rec.calls {
			if c.method == "Target.attachToTarget" || c.method == "Target.getTargets" {
				t.Errorf("a set or reset sent %s", c.method)
			}
		}
	})

	ok(t, d.Execute(darkStep(true)))
	_, popup := openPopup(t, d, ts.URL+"/closes")
	ok(t, d.Execute(switchStep("first")))
	_, _ = popup.Eval(`() => { window.close() }`)
	<-popup.GetContext().Done()
	rec.take(nil)
	ok(t, d.ResetDeviceEmulation(nil))
	if got := rec.take(popup); len(got) != 0 {
		t.Errorf("a tab that closed itself was sent %v", got)
	}
}

// showAlert leaves an alert open on page that no step knows of.
func showAlert(t *testing.T, d *Driver, page *rod.Page) {
	t.Helper()
	if _, err := page.Eval(`() => { setTimeout(() => alert('busy'), 0) }`); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for d.openDialog(page) == nil {
		if time.Now().After(deadline) {
			t.Fatal("no alert")
		}
		time.Sleep(10 * time.Millisecond)
	}
	d.dialogClosed(page)
}

// spin keeps page's thread busy for ms.
func spin(t *testing.T, page *rod.Page, ms int) {
	t.Helper()
	if _, err := page.Eval(`(ms) => { setTimeout(() => { const t = Date.now(); while (Date.now() - t < ms) {} }, 0) }`, ms); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
}

// Four tabs that are not current, one with an alert open and one in a
// script loop, delay a reset by otherTabWait once. The two are then left
// alone until they are made current, which clears them.
func TestEmulation_ResetWithBusyTabs(t *testing.T) {
	ts := emulationServer(t)
	d := newTestDriver(t, ts.URL)
	d.tabLabels["idle"] = d.page
	base := readPage(t, d.page)
	set := flow.DeviceEmulation{Timezone: "Asia/Tokyo", Locale: "de-DE", MediaFeatures: map[string]string{flow.FeatureReducedMotion: "reduce"}}
	ok(t, d.SetDeviceEmulation(set, ""))
	idle := d.page
	alert := openTab(t, d, ts.URL+"/alert", "alert")
	loop := openTab(t, d, ts.URL+"/loop", "loop")
	idle2 := openTab(t, d, ts.URL+"/idle2", "idle2")
	current := openTab(t, d, ts.URL+"/current", "current")
	rec := recordCalls(d)
	showAlert(t, d, alert)
	spin(t, loop, 7000)
	busy := time.Now()

	start := time.Now()
	ok(t, d.ResetDeviceEmulation(nil))
	if took := time.Since(start); took > 5*time.Second || took < otherTabWait {
		t.Errorf("the reset took %s", took)
	}
	counts := map[string]int{}
	rec.set(func() {
		for _, c := range rec.calls {
			if strings.HasPrefix(c.method, "Emulation.") {
				counts[c.session]++
			}
		}
		rec.calls = nil
	})
	for p, want := range map[*rod.Page]int{current: 4, idle: 2, idle2: 2, alert: 1, loop: 1} {
		if got := counts[string(p.SessionID)]; got != want {
			t.Errorf("%d calls to a tab, want %d (%v)", got, want, counts)
		}
	}
	if !d.DeviceEmulation().IsZero() {
		t.Errorf("state = %s", d.DeviceEmulation())
	}

	start = time.Now()
	ok(t, d.SetDeviceEmulation(set, ""))
	if took := time.Since(start); took > otherTabWait {
		t.Errorf("a set beside unanswered tabs took %s", took)
	}
	if a, l := rec.take(alert), rec.take(loop); len(a)+len(l) != 0 {
		t.Errorf("an unanswered tab was called: %v %v", a, l)
	}
	ok(t, d.ResetDeviceEmulation(nil))

	// Free again, and made current: cleared, with nothing in force.
	if err := (proto.PageHandleJavaScriptDialog{Accept: true}).Call(alert); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Until(busy.Add(7500 * time.Millisecond)))
	for label, p := range map[string]*rod.Page{"alert": alert, "loop": loop} {
		ok(t, d.Execute(switchStep(label)))
		if got := readPage(t, p); got.Motion || got.Langs != base.Langs || got.Locale != base.Locale || got.Zone != base.Zone {
			t.Errorf("%s, once current = %+v", label, got)
		}
	}
	if len(d.emulation.tabs) != 0 {
		t.Errorf("%d tabs left in the set", len(d.emulation.tabs))
	}
}

// Leaving a busy tab that holds the locale costs otherTabWait, and the tab
// switched to gets the emulation.
func TestEmulation_SwitchAwayFromABusyTab(t *testing.T) {
	ts := emulationServer(t)
	for name, occupy := range map[string]func(*testing.T, *Driver, *rod.Page){
		"alert": showAlert,
		"loop":  func(t *testing.T, _ *Driver, p *rod.Page) { spin(t, p, 6000) },
	} {
		t.Run(name, func(t *testing.T) {
			d := newTestDriver(t, ts.URL)
			d.tabLabels["first"] = d.page
			busy := openTab(t, d, ts.URL+"/busy", "busy")
			ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{Timezone: "Asia/Tokyo", Locale: "de-DE"}, ""))
			occupy(t, d, busy)
			start := time.Now()
			ok(t, d.Execute(switchStep("first")))
			if took := time.Since(start); took > 5*time.Second {
				t.Errorf("switchTab took %s", took)
			}
			if got := intl(t, d.page); got != "de-DE Asia/Tokyo" {
				t.Errorf("the tab switched to = %s", got)
			}
		})
	}
}

// A current tab that never answers ends the step as a stall. While it is
// stuck the state and the session's end answer at once, and after the end
// no step sends another call.
func TestEmulation_StuckStepAndTheEnd(t *testing.T) {
	ts := emulationServer(t)
	contrast := flow.DeviceEmulation{MediaFeatures: map[string]string{flow.FeatureContrast: "more"}}
	for name, step := range map[string]func(d *Driver) *core.CommandResult{
		"set":     func(d *Driver) *core.CommandResult { return d.SetDeviceEmulation(contrast, "") },
		"reset":   func(d *Driver) *core.CommandResult { return d.ResetDeviceEmulation(nil) },
		"setDark": func(d *Driver) *core.CommandResult { return d.Execute(darkStep(false)) },
	} {
		t.Run(name, func(t *testing.T) {
			d := stallDriver(t, ts.URL, Config{})
			ok(t, d.Execute(darkStep(true)))
			rec := recordCalls(d)
			spin(t, d.page, 60000)
			rec.take(nil)
			r := step(d)
			if stallOf(r) == nil || r.Evidence == nil || !r.Evidence.Stalled {
				t.Fatalf("%s on a busy tab = %+v", name, r)
			}
			start := time.Now()
			if got := d.DeviceEmulation().String(); got != "prefers-color-scheme dark" {
				t.Errorf("state = %s", got)
			}
			if err := d.EndDeviceEmulation(context.Background()); err != nil {
				t.Error(err)
			}
			if took := time.Since(start); took > 100*time.Millisecond {
				t.Errorf("the state and the end took %s", took)
			}
			if got := rec.take(nil); len(got) != 1 {
				t.Errorf("calls = %v, want the stuck one", got)
			}
		})
	}
}

func TestEmulation_NothingAfterTheEnd(t *testing.T) {
	ts := emulationServer(t)
	d := newTestDriver(t, ts.URL)
	d.tabLabels["first"] = d.page
	rec := recordCalls(d)
	ok(t, d.SetDeviceEmulation(everyKey(), ""))
	rec.take(nil)
	for range 2 {
		if err := d.EndDeviceEmulation(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	for name, r := range map[string]*core.CommandResult{
		"set":    d.SetDeviceEmulation(everyKey(), ""),
		"reset":  d.ResetDeviceEmulation(nil),
		"dark":   d.Execute(darkStep(true)),
		"toggle": d.Execute(&flow.ToggleDarkModeStep{BaseStep: flow.BaseStep{StepType: flow.StepToggleDarkMode}}),
	} {
		if r.Success || !errors.Is(r.Error, core.ErrSessionEnding) || !strings.Contains(r.Message, "the session is ending") {
			t.Errorf("%s = %+v", name, r)
		}
	}
	openTab(t, d, ts.URL+"/tab", "")
	ok(t, d.Execute(switchStep("first")))
	if got := rec.take(nil); len(got) != 0 || !d.DeviceEmulation().IsZero() {
		t.Errorf("calls after the end = %v, state %s", got, d.DeviceEmulation())
	}

	// A step still running at the end starts no further call, not even to
	// undo what it did.
	d = newTestDriver(t, ts.URL)
	rec = recordCalls(d)
	rec.set(func() {
		rec.after = func(c cdpCall) {
			if c.method == "Emulation.setEmulatedMedia" {
				_ = d.EndDeviceEmulation(context.Background())
			}
		}
	})
	if r := d.SetDeviceEmulation(everyKey(), ""); !errors.Is(r.Error, core.ErrSessionEnding) {
		t.Errorf("a set cut short = %+v", r)
	}
	if got := rec.take(nil); !slices.Equal(got, []string{"setSafeAreaInsetsOverride", "setEmulatedMedia"}) {
		t.Errorf("calls = %v", got)
	}
}

// openTab to a download, or to a host that refuses the connection, fails
// and leaves the tabs, the current one and its emulation as they were. So
// does a tab that refuses the emulation, and switchTab to one.
func TestEmulation_FailedTabStepsLeaveTheCurrentTab(t *testing.T) {
	ts := emulationServer(t)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	refused := "http://" + l.Addr().String()
	_ = l.Close()
	for name, set := range map[string]flow.DeviceEmulation{"nothing emulated": {}, "emulated": {Timezone: "Asia/Tokyo", Locale: "de-DE"}} {
		t.Run(name, func(t *testing.T) {
			d := newTestDriver(t, ts.URL)
			first := d.page
			if !set.IsZero() {
				ok(t, d.SetDeviceEmulation(set, ""))
			}
			before := readPage(t, first)
			fails := func(what string, step flow.Step) {
				t.Helper()
				pages, _ := d.browser.Pages()
				r := d.Execute(step)
				after, err := d.browser.Pages()
				if r.Success || err != nil || len(after) != len(pages) || d.page != first {
					t.Errorf("%s: %+v, %d tabs, were %d (%v)", what, r, len(after), len(pages), err)
				}
				if got := readPage(t, first); got != before || d.DeviceEmulation().String() != set.String() {
					t.Errorf("%s: the current tab = %+v\nwant   %+v", what, got, before)
				}
			}
			tab := func(url string) *flow.OpenTabStep {
				return &flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}, URL: url, TabLabel: "new"}
			}
			fails("a download", tab(ts.URL+"/download"))
			fails("a refused port", tab(refused))
			if d.tabLabels["new"] != nil {
				t.Error("a failed tab kept its label")
			}
			if set.IsZero() {
				return
			}
			second := openTab(t, d, ts.URL+"/second", "second")
			d.tabLabels["first"] = first
			ok(t, d.Execute(switchStep("first")))
			before = readPage(t, first)
			rec := recordCalls(d)
			rec.set(func() { rec.refuse[string(second.SessionID)+" Emulation.setTimezoneOverride"] = errors.New("no") })
			fails("switchTab to a tab that refuses", switchStep("second"))
		})
	}
}

// When the tab closeTab makes current refuses the emulation, the error says
// that the tab was closed and which one is current. A reset then takes the
// keys that tab does not hold out of the state all the same.
func TestEmulation_CloseTabWhoseNextTabRefuses(t *testing.T) {
	ts := emulationServer(t)
	d := newTestDriver(t, ts.URL)
	first := d.page
	openTab(t, d, ts.URL+"/second", "second")
	ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{Timezone: "Asia/Tokyo", MediaFeatures: map[string]string{flow.FeatureContrast: "more"}}, ""))
	rec := recordCalls(d)
	rec.set(func() { rec.refuse["Emulation.setTimezoneOverride"] = errors.New("no") })
	r := d.Execute(closeStep())
	if r.Success || d.page.TargetID != first.TargetID || !strings.Contains(r.Error.Error(), "the tab was closed and "+ts.URL) {
		t.Fatalf("closeTab = %+v", r)
	}
	if got := d.DeviceEmulation().Timezone; got != "Asia/Tokyo" {
		t.Errorf("zone in force = %q", got)
	}
	ok(t, d.ResetDeviceEmulation([]string{flow.EmulationTimezone}))
	if got := d.DeviceEmulation().String(); got != "prefers-contrast more" {
		t.Errorf("after the reset: %s", got)
	}
	ok(t, d.ResetDeviceEmulation(nil))
	if got := d.DeviceEmulation(); !got.IsZero() {
		t.Errorf("after the full reset: %s", got)
	}
}

// A next tab in a script loop stalls closeTab, which says the same.
func TestEmulation_CloseTabWhoseNextTabIsBusy(t *testing.T) {
	ts := emulationServer(t)
	d := stallDriver(t, ts.URL, Config{StallTimeout: 2 * time.Second})
	first := d.page
	openTab(t, d, ts.URL+"/second", "second")
	ok(t, d.Execute(darkStep(true)))
	spin(t, first, 60000)
	r := d.Execute(closeStep())
	if stallOf(r) == nil || !strings.Contains(r.Message, "the tab was closed and "+ts.URL) {
		t.Fatalf("closeTab = %+v", r)
	}
	if r := d.Execute(darkStep(false)); stallOf(r) == nil || strings.Contains(r.Message, "the tab was closed") {
		t.Errorf("the next step = %+v", r)
	}
}

// redirectServer is emulationServer with pages that send themselves to /end
// before their load event, which /slow.png holds up, and /slow, which does not.
func redirectServer(t *testing.T) *httptest.Server {
	t.Helper()
	pages := emulationServer(t)
	mux := http.NewServeMux()
	mux.Handle("/", pages.Config.Handler)
	mux.HandleFunc("/slow.png", func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
		}
	})
	script := func(path, js string) {
		mux.HandleFunc(path, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprintf(w, `<!DOCTYPE html><html><body><img src="/slow.png"><script>%s</script></body></html>`, js)
		})
	}
	script("/delayed", `setTimeout(() => location.replace('/end'), 200)`)
	script("/inline", `location.replace('/end')`)
	script("/twice", `setTimeout(() => location.replace('/delayed'), 200)`)
	script("/slow", "")
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts
}

// openTab to a page that sends itself elsewhere before its load event waits
// for the page it ends on, which has the emulation. One that is closed as it
// loads fails, and leaves the tabs as they were.
func TestOpenTab_PageRedirectsBeforeItsLoad(t *testing.T) {
	ts := redirectServer(t)
	d := newTestDriver(t, ts.URL)
	ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{Timezone: "Asia/Tokyo", Locale: "de-DE"}, ""))
	for _, path := range []string{"/delayed", "/inline", "/twice"} {
		for range 3 {
			page := openTab(t, d, ts.URL+path, "tab")
			var at string
			if obj, err := page.Eval(`() => location.pathname + ' ' + document.readyState`); err != nil {
				t.Fatal(err)
			} else {
				at = obj.Value.Str()
			}
			if at != "/end complete" || d.tabLabels["tab"] != page {
				t.Errorf("%s: at %q, label %v", path, at, d.tabLabels["tab"])
			}
			if got := readPage(t, page); got.Zone != "Asia/Tokyo" || got.Locale != "de-DE" || !strings.HasPrefix(got.Accept, "de-DE,") {
				t.Errorf("%s: %+v", path, got)
			}
			oneHolder(t, d)
			ok(t, d.Execute(closeStep()))
		}
	}
	first := d.page
	closed := make(chan error, 1)
	go func() {
		for range 100 {
			time.Sleep(50 * time.Millisecond)
			targets, err := proto.TargetGetTargets{}.Call(d.browser)
			if err != nil {
				closed <- err
				return
			}
			for _, target := range targets.TargetInfos {
				if target.URL == ts.URL+"/slow" {
					_, err := proto.TargetCloseTarget{TargetID: target.TargetID}.Call(d.browser)
					closed <- err
					return
				}
			}
		}
		closed <- errors.New("the tab never opened")
	}()
	r := d.Execute(&flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}, URL: ts.URL + "/slow"})
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
	if pages, err := d.browser.Pages(); r.Success || err != nil || len(pages) != 1 || d.page != first {
		t.Errorf("a tab that was closed as it loaded: %+v, %d tabs (%v)", r, len(pages), err)
	}
	if got := intl(t, first); got != "de-DE Asia/Tokyo" {
		t.Errorf("the current tab = %s", got)
	}
}

// switchTab and closeTab to a tab that is leaving its document give it the
// emulation: the read of its languages is tried again on the next one.
func TestEmulation_TabThatNavigatesAsItIsMadeCurrent(t *testing.T) {
	ts := emulationServer(t)
	d := newTestDriver(t, ts.URL)
	first := d.page
	second := openTab(t, d, ts.URL+"/second", "second")
	d.tabLabels["first"] = first
	ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{Locale: "de-DE"}, ""))
	rec := recordCalls(d)
	failed := false
	rec.set(func() {
		rec.fail = func(c cdpCall) error {
			if failed || c.session != string(first.SessionID) || !strings.Contains(c.params, "navigator.languages") {
				return nil
			}
			failed = true
			return &rodcdp.Error{Code: -32000, Message: "Inspected target navigated or closed"}
		}
	})
	for _, step := range []flow.Step{switchStep("first"), closeStep()} {
		d.setPage(second)
		d.emulation.forget(first)
		rec.set(func() { failed = false })
		ok(t, d.Execute(step))
		if got := readPage(t, first); !failed || d.page.TargetID != first.TargetID || got.Langs != "de-DE,de" {
			t.Errorf("%s: failed once %v, languages %s", step.Type(), failed, got.Langs)
		}
	}
}
