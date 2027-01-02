package uiautomator2

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

// firstRunPhone is a phone on which Chrome comes up with the first run's
// screens, and with its page once each was declined.
type firstRunPhone struct {
	shellMock
	d       *Driver
	started time.Time
	after   time.Duration // when Chrome's window comes up
	screens []string      // the first run's screens still to come, by name
	late    time.Duration // how long the page shows before the next screen
	turned  time.Time     // when the last one was declined
	never   bool          // Chrome shows none of its views
	gone    bool          // another app comes to the front once every screen was declined
	both    bool          // both screens show and no tap works
	noTap   bool          // a screen's button is not found
	findErr error         // what every find gives
	button  bool          // the page holds every button too
	lost    int           // taps that do nothing
	tapErr  error
	taps    int
	finds   int
}

const (
	chromeWindow  = "      - ActivityRecord{1 u0 com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity t1}\n"
	welcome       = "welcome screen"
	notifications = "notifications dialog"
)

func newFirstRunPhone(opens string, screens ...string) *firstRunPhone {
	p := &firstRunPhone{started: time.Now(), screens: screens}
	p.responses = map[string]string{"dumpsys activity processes": chromeWindow, "resolve-activity": "priority=0 preferredOrder=0\n" + opens + "\n"}
	client := &MockUIA2Client{}
	client.findElementFunc = func(_, selector string) (*uiautomator2.Element, error) {
		p.finds++
		if p.findErr != nil {
			return nil, p.findErr
		}
		if !p.shows(selector) {
			return nil, errors.New("no such element")
		}
		button := &uiautomator2.Element{}
		button.SetClickFunc(func() error {
			p.taps++
			switch {
			case p.tapErr != nil:
			case p.both:
			case p.lost > 0:
				p.lost--
			case len(p.screens) > 0:
				p.screens, p.turned = p.screens[1:], time.Now()
			}
			return p.tapErr
		})
		return button, nil
	}
	p.d = New(client, &core.PlatformInfo{}, p)
	p.d.SetPassFirstRun(true)
	p.d.firstRun.limit, p.d.firstRun.retap, p.d.firstRun.still = 2*time.Second, 200*time.Millisecond, 400*time.Millisecond
	return p
}

func (p *firstRunPhone) shows(selector string) bool {
	if p.never || time.Since(p.started) < p.after || p.gone && len(p.screens) == 0 {
		return false
	}
	if p.both {
		return selector != chromePageView
	}
	if p.noTap && (selector == firstRunScreens[0].decline || selector == firstRunScreens[1].decline) {
		return false
	}
	isPage := len(p.screens) == 0 || time.Since(p.turned) < p.late
	if selector == chromePageView {
		return isPage
	}
	for _, screen := range firstRunScreens {
		if selector == screen.view || selector == screen.decline {
			if isPage && p.button || !isPage && p.screens[0] == screen.name {
				return true
			}
		}
	}
	return false
}

const inChrome = chromePackage + "/com.google.android.apps.chrome.IntentDispatcher"

// ran returns the first command run that holds part.
func (p *firstRunPhone) ran(part string) string {
	for _, command := range p.commands {
		if strings.Contains(command, part) {
			return command
		}
	}
	return ""
}

func (p *firstRunPhone) open(t *testing.T, step *flow.OpenLinkStep) {
	t.Helper()
	if result := p.d.openLink(step); !result.Success {
		t.Fatalf("openLink: %v", result.Error)
	}
}

func TestOpenLinkAnswersChromesFirstRun(t *testing.T) {
	link := &flow.OpenLinkStep{Link: "https://example.test/"}
	for name, open := range map[string]func(d *Driver) *core.CommandResult{
		"openLink":    func(d *Driver) *core.CommandResult { return d.openLink(link) },
		"openBrowser": func(d *Driver) *core.CommandResult { return d.openBrowser(&flow.OpenBrowserStep{URL: link.Link}) },
		"in the named app": func(d *Driver) *core.CommandResult {
			return d.openLink(&flow.OpenLinkStep{Link: link.Link, AppID: chromePackage})
		},
	} {
		t.Run(name, func(t *testing.T) {
			p := newFirstRunPhone(inChrome, welcome, notifications)
			p.after = 150 * time.Millisecond
			if result := open(p.d); !result.Success {
				t.Fatal(result.Error)
			}
			if p.taps != 2 || len(p.screens) != 0 {
				t.Errorf("%d taps, left: %q", p.taps, p.screens)
			}
		})
	}
}

// Once Chrome showed a page, a link costs what it did before, until Chrome
// is stopped.
func TestOpenLinkAsksOnceASession(t *testing.T) {
	link := &flow.OpenLinkStep{Link: "https://example.test/"}
	p := newFirstRunPhone(inChrome)
	p.button = true // a page that holds the buttons, by their ids, is not tapped
	p.open(t, link)
	if p.finds != 1 || p.taps != 0 {
		t.Errorf("the first link made %d finds and %d taps, want one find", p.finds, p.taps)
	}
	p = newFirstRunPhone(inChrome)
	p.responses["dumpsys activity processes"] = "      - ActivityRecord{1 u0 com.android.chrome/com.google.android.apps.chrome.Main t1}\n"
	if p.open(t, link); p.finds != 1 {
		t.Errorf("the first link made %d finds where the icon opened Chrome, want one", p.finds)
	}
	commands := len(p.commands)
	p.open(t, link)
	if p.finds != 1 || len(p.commands) != commands+1 {
		t.Errorf("the second link made %d finds and ran %q", p.finds-1, p.commands[commands:])
	}

	for name, clear := range map[string]func(app string) *core.CommandResult{
		"clearState": func(app string) *core.CommandResult { return p.d.clearState(&flow.ClearStateStep{AppID: app}) },
		"launchApp": func(app string) *core.CommandResult {
			return p.d.launchApp(&flow.LaunchAppStep{AppID: app, ClearState: true})
		},
		"launchApp, which stops it": func(app string) *core.CommandResult { return p.d.launchApp(&flow.LaunchAppStep{AppID: app}) },
		"stopApp":                   func(app string) *core.CommandResult { return p.d.stopApp(&flow.StopAppStep{AppID: app}) },
		"killApp":                   func(app string) *core.CommandResult { return p.d.killApp(&flow.KillAppStep{AppID: app}) },
	} {
		if clear("com.example.app"); !p.d.firstRun.done {
			t.Errorf("%s of another app forgot Chrome's first run", name)
		}
		if clear(chromePackage); p.d.firstRun.done {
			t.Errorf("%s of Chrome kept its first run as done", name)
		}
		p.screens = []string{welcome}
		p.open(t, link)
		if len(p.screens) != 0 {
			t.Errorf("the first run after %s was not answered", name)
		}
	}
}

func TestOpenLinkLeavesOtherScreensAlone(t *testing.T) {
	for _, tt := range []struct {
		name, opens string
		step        flow.OpenLinkStep
		prepare     func(p *firstRunPhone)
	}{
		{name: "a phone no hub shares", opens: inChrome, step: flow.OpenLinkStep{Link: "https://example.test/"},
			prepare: func(p *firstRunPhone) { p.d.SetPassFirstRun(false) }},
		{name: "another app opens the link", opens: "com.example.app/.Links", step: flow.OpenLinkStep{Link: "https://example.test/"}},
		{name: "another app is named", opens: inChrome, step: flow.OpenLinkStep{Link: "https://example.test/", AppID: "com.example.app"}},
		{name: "an app's own link", opens: inChrome, step: flow.OpenLinkStep{Link: "example://x"}},
		{name: "the look-up fails", opens: inChrome, step: flow.OpenLinkStep{Link: "https://example.test/"},
			prepare: func(p *firstRunPhone) { p.errors = map[string]error{"resolve-activity": errors.New("offline")} }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			p := newFirstRunPhone(tt.opens, welcome)
			if tt.prepare != nil {
				tt.prepare(p)
			}
			p.open(t, &tt.step)
			if p.finds != 0 || p.taps != 0 {
				t.Errorf("%d finds and %d taps, want none", p.finds, p.taps)
			}
			if asked := p.ran("dumpsys activity processes"); asked != "" {
				t.Errorf("ran %q", asked)
			}
		})
	}
}

// The look-up names the intent that am start resolves.
func TestOpenLinkLooksUpTheSameIntent(t *testing.T) {
	yes := true
	for want, step := range map[string]flow.OpenLinkStep{
		"-c android.intent.category.DEFAULT -d 'https://example.test/'":                                      {Link: "https://example.test/"},
		"-c android.intent.category.DEFAULT -c android.intent.category.BROWSABLE -d 'https://example.test/'": {Link: "https://example.test/", Browser: &yes},
	} {
		p := newFirstRunPhone(inChrome)
		p.open(t, &step)
		if got := p.ran("resolve-activity"); !strings.HasSuffix(got, "-a android.intent.action.VIEW "+want) {
			t.Errorf("looked up with %q, want %q", got, want)
		}
	}
}

func TestOpenLinkFirstRunEnds(t *testing.T) {
	link := &flow.OpenLinkStep{Link: "https://example.test/"}
	t.Run("a tap is lost", func(t *testing.T) {
		p := newFirstRunPhone(inChrome, welcome)
		p.lost = 1
		p.open(t, link)
		if p.taps != 2 {
			t.Errorf("%d taps, want a second one", p.taps)
		}
	})
	t.Run("the page shows before the next screen", func(t *testing.T) {
		p := newFirstRunPhone(inChrome, welcome, notifications)
		p.late = 200 * time.Millisecond
		p.open(t, link)
		if len(p.screens) != 0 {
			t.Errorf("left: %q", p.screens)
		}
	})
	t.Run("the dialog comes up after the page in a new window", func(t *testing.T) {
		p := newFirstRunPhone(inChrome, notifications)
		p.responses["dumpsys activity processes"] = "      - ActivityRecord{1 u0 com.android.chrome/org.chromium.chrome.browser.firstrun.FirstRunActivity t1}\n"
		p.turned, p.late = time.Now(), 200*time.Millisecond
		p.open(t, link)
		if len(p.screens) != 0 {
			t.Errorf("left: %q", p.screens)
		}
	})
	t.Run("the look for Chrome's window fails", func(t *testing.T) {
		p := newFirstRunPhone(inChrome)
		p.errors = map[string]error{"dumpsys activity processes": errors.New("offline")}
		began := time.Now()
		if p.open(t, link); time.Since(began) < p.d.firstRun.still {
			t.Error("a page in what may be a new window was not watched")
		}
	})
	t.Run("the page comes at the last moment", func(t *testing.T) {
		p := newFirstRunPhone(inChrome, welcome)
		p.d.firstRun.limit, p.d.firstRun.still = 300*time.Millisecond, 600*time.Millisecond
		p.open(t, link)
	})
	t.Run("only the dialog is left", func(t *testing.T) {
		p := newFirstRunPhone(inChrome, notifications)
		p.open(t, link)
		if p.taps != 1 || len(p.screens) != 0 {
			t.Errorf("%d taps, left: %q", p.taps, p.screens)
		}
	})
	for name, tt := range map[string]struct {
		prepare func(p *firstRunPhone)
		screen  string
		want    string
	}{
		"a tap is refused":           {func(p *firstRunPhone) { p.tapErr = errors.New("refused") }, welcome, "first-run welcome screen could not be declined: refused"},
		"a button is not found":      {func(p *firstRunPhone) { p.noTap = true }, notifications, "first-run notifications dialog could not be declined: no such element"},
		"it can only be continued":   {func(p *firstRunPhone) { p.noTap = true }, welcome, "first-run welcome screen could not be declined: no such element"},
		"no tap works":               {func(p *firstRunPhone) { p.lost = 1000 }, welcome, "first-run welcome screen is still there"},
		"two screens stay at a time": {func(p *firstRunPhone) { p.both = true }, welcome, "first-run welcome screen is still there"},
	} {
		t.Run(name, func(t *testing.T) {
			p := newFirstRunPhone(inChrome, tt.screen)
			p.d.firstRun.limit = 500 * time.Millisecond
			tt.prepare(p)
			began := time.Now()
			result := p.d.openLink(link)
			if result.Success || !strings.Contains(result.Message, tt.want) {
				t.Errorf("openLink: %+v, want %q", result, tt.want)
			}
			if took := time.Since(began); took > 4*p.d.firstRun.limit {
				t.Errorf("took %s, want an end after at most three limits", took)
			}
			if result := p.d.openBrowser(&flow.OpenBrowserStep{URL: link.Link}); result.Success {
				t.Error("openBrowser succeeded")
			}
		})
	}
	t.Run("the page hands over to an app", func(t *testing.T) {
		p := newFirstRunPhone(inChrome, welcome, notifications)
		p.d.firstRun.limit, p.gone = 500*time.Millisecond, true
		if p.open(t, link); p.taps != 2 {
			t.Errorf("%d taps, want 2", p.taps)
		}
	})
	t.Run("UiAutomator does not answer", func(t *testing.T) {
		p := newFirstRunPhone(inChrome, welcome)
		p.d.firstRun.limit, p.findErr = 300*time.Millisecond, errors.New("timed out")
		if p.open(t, link); p.taps != 0 || p.d.firstRun.blank || p.d.firstRun.done {
			t.Errorf("%d taps, blank %v, done %v, want nothing concluded", p.taps, p.d.firstRun.blank, p.d.firstRun.done)
		}
	})
	t.Run("Chrome was stopped after a wait in vain", func(t *testing.T) {
		p := newFirstRunPhone(inChrome, welcome)
		p.after, p.d.firstRun.blank = 300*time.Millisecond, true
		p.d.stopApp(&flow.StopAppStep{AppID: chromePackage})
		if p.open(t, link); len(p.screens) != 0 {
			t.Errorf("left: %q", p.screens)
		}
	})
	t.Run("the dialog comes up after the page in a window a step made", func(t *testing.T) {
		p := newFirstRunPhone(inChrome)
		p.open(t, link)
		p.d.launchApp(&flow.LaunchAppStep{AppID: chromePackage})
		p.screens, p.turned, p.late = []string{notifications}, time.Now(), 200*time.Millisecond
		if p.open(t, link); len(p.screens) != 0 {
			t.Errorf("left: %q", p.screens)
		}
	})
	for name, stop := range map[string]bool{"a step's new window": true, "a link's new window": false} {
		t.Run("the dialog comes up after the page once a wait was in vain, in "+name, func(t *testing.T) {
			p := newFirstRunPhone(inChrome)
			p.d.firstRun.limit, p.never = 300*time.Millisecond, true
			if stop {
				p.d.stopApp(&flow.StopAppStep{AppID: chromePackage})
			} else {
				p.responses["dumpsys activity processes"] = ""
			}
			p.open(t, link)
			p.responses["dumpsys activity processes"] = chromeWindow
			p.never, p.screens, p.turned, p.late = false, []string{notifications}, time.Now(), 200*time.Millisecond
			if p.open(t, link); len(p.screens) != 0 {
				t.Errorf("left: %q", p.screens)
			}
		})
	}
	t.Run("an unknown screen stays in front", func(t *testing.T) {
		p := newFirstRunPhone(inChrome)
		p.never, p.d.firstRun.limit, p.responses["dumpsys activity processes"] = true, 500*time.Millisecond, ""
		began := time.Now()
		for range 5 {
			p.open(t, link)
		}
		if took := time.Since(began); took > 2*p.d.firstRun.limit {
			t.Errorf("five links took %s, want one wait", took)
		}
	})
	t.Run("Chrome shows neither", func(t *testing.T) {
		p := newFirstRunPhone(inChrome)
		p.never = true
		began := time.Now()
		p.open(t, link)
		if took := time.Since(began); took < p.d.firstRun.limit {
			t.Errorf("waited %s, want %s", took, p.d.firstRun.limit)
		}
		began, finds := time.Now(), p.finds
		p.open(t, link)
		if took := time.Since(began); took > p.d.firstRun.limit/2 || p.finds != finds+1+len(firstRunScreens) {
			t.Errorf("the next link took %s and %d finds, want one look and no wait", took, p.finds-finds)
		}
		p.never, p.screens = false, []string{welcome, notifications}
		if p.open(t, link); len(p.screens) != 0 || !p.d.firstRun.done {
			t.Errorf("a later link left %q", p.screens)
		}
	})
	t.Run("the step is cancelled", func(t *testing.T) {
		p := newFirstRunPhone(inChrome)
		p.never = true
		ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
		defer cancel()
		p.d.SetContext(ctx)
		if result := p.d.openLink(link); !errors.Is(result.Error, context.DeadlineExceeded) {
			t.Errorf("openLink: %v, want the context's error", result.Error)
		}
	})
}
