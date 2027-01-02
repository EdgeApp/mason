package uiautomator2

// maestro-d: Chrome's first run. While its data is new, or was cleared, Chrome
// shows its welcome screen ("Make Chrome your own") in place of the page, and
// then a dialog about notifications that hides the page from UiAutomator. On a
// phone a hub shares, opening a link answers both as a tester would, with "Stay
// signed out" and "No thanks": no account is added and nothing is allowed.

import (
	"fmt"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

const (
	chromePackage = "com.android.chrome"
	chromeView    = `new UiSelector().resourceId("` + chromePackage
	// chromePageView is the view Chrome draws its pages in. UiAutomator shows
	// it on neither of the first run's screens, and a page's own elements are
	// always inside it.
	chromePageView = chromeView + compositorID + `")`

	// firstRunPoll is the pause between two looks at the screen.
	firstRunPoll = 100 * time.Millisecond
)

// firstRunScreens are the first run's screens, each with a view only it has
// and the button that declines. The labels are translated; the ids are not.
// The welcome screen has no such button where sign-in is off or forced by a
// policy; its other one is never tapped, since it may sign in.
var firstRunScreens = []struct{ name, view, decline string }{
	{"welcome screen", `new UiSelector().resourceIdMatches("` + chromePackage + `:id/signin_fre_(dismiss|continue)_button")`, chromeView + `:id/signin_fre_dismiss_button")`},
	{"notifications dialog", chromeView + `:id/notification_permission_rationale_title")`, chromeView + `:id/negative_button")`},
}

// firstRun is what a session knows of Chrome's first run.
type firstRun struct {
	pass  bool          // a link may answer its screens
	done  bool          // Chrome showed a page since it was last stopped
	fresh bool          // Chrome's window is a new one and has shown no page yet
	blank bool          // a link waited limit in vain: the next ones look without waiting
	limit time.Duration // how long Chrome has to show a page or a screen
	retap time.Duration // how long a tap on a button has to work
	still time.Duration // how long a page shows, after an answer or in a new window, until no more screens follow
}

// SetPassFirstRun lets openLink and openBrowser answer Chrome's first-run
// screens, which accepts Chrome's terms. It is for a hub's shared devices only.
func (d *Driver) SetPassFirstRun(pass bool) {
	d.firstRun = firstRun{pass: pass, limit: 10 * time.Second, retap: 2 * time.Second, still: time.Second}
}

// chromeStopped notes that appID was stopped, which clearing its data does
// too: Chrome's next window may show a first-run screen again.
func (d *Driver) chromeStopped(appID string) {
	if appID == chromePackage {
		d.firstRun.done, d.firstRun.blank, d.firstRun.fresh = false, false, true
	}
}

// firstRunAhead reports, before link is started, whether a first-run screen
// may come up with it, and notes whether the link makes Chrome's window. Once
// Chrome showed a page, and for a link that is no web page's, it asks the
// phone nothing.
func (d *Driver) firstRunAhead(link, pkg string, browsable bool) bool {
	if !d.firstRun.pass || d.firstRun.done || !d.opensInChrome(link, pkg, browsable) {
		return false
	}
	// The notifications dialog comes up with a new window, and may come back
	// days after it was declined. Chrome's process alone does not tell:
	// services keep it without a window.
	out, err := d.device.Shell("dumpsys activity processes " + chromePackage + " | grep ActivityRecord")
	open := err == nil && (strings.Contains(out, chromePackage+"/org.chromium.chrome.browser.ChromeTabbedActivity") ||
		strings.Contains(out, chromePackage+"/com.google.android.apps.chrome.Main")) // its name when the icon opened it
	d.firstRun.fresh = d.firstRun.fresh || !open
	return true
}

// answerFirstRun waits until Chrome shows a page after a link was started in
// it, declining its first-run screens on the way. Once a page showed, no later
// link looks until Chrome is stopped. It fails only when a screen does not go.
func (d *Driver) answerFirstRun() error {
	logger.Info("looking for Chrome's first-run screens")
	ctx := d.parentContext()
	deadline := time.Now()
	if !d.firstRun.blank {
		deadline = deadline.Add(d.firstRun.limit)
	}
	tapped := map[string]firstRunTap{} // the last tap on each screen's button
	var shownSince time.Time
	for {
		// The page's view is asked for first: a screen's button is tapped only
		// when that view is known to be away, whatever a page shows.
		var screen string
		shown, err := d.shows(chromePageView)
		if shown {
			if shownSince.IsZero() {
				shownSince = time.Now()
			}
			if len(tapped) == 0 && !d.firstRun.fresh || time.Since(shownSince) >= d.firstRun.still {
				d.firstRun.done, d.firstRun.fresh = true, false
				return nil
			}
		} else {
			shownSince = time.Time{}
			if err == nil {
				answers := len(tapped)
				if screen, err = d.declineFirstRun(tapped); len(tapped) > answers {
					deadline = time.Now().Add(d.firstRun.limit) // for what comes next
				}
			}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !shown && !time.Now().Before(deadline) {
			return d.firstRunLeft(screen, err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(firstRunPoll):
		}
	}
}

// firstRunLeft ends a wait that saw no page: screen is the first-run screen
// still on show, if any, and err what its button's tap or the last look gave.
func (d *Driver) firstRunLeft(screen string, err error) error {
	switch {
	case screen != "" && err != nil:
		return fmt.Errorf("Chrome's first-run %s could not be declined: %w", screen, err)
	case screen != "":
		return fmt.Errorf("Chrome's first-run %s is still there after its button was tapped", screen)
	case err != nil:
		logger.Warn("no look at Chrome's first run: %v", err)
	default:
		// Something else is in front, such as the lock screen or an app the
		// page handed over to. One wait is enough.
		logger.Info("Chrome shows neither a page nor a first-run screen")
		d.firstRun.blank = true
	}
	return nil
}

// firstRunTap is a tap on a first-run screen's button, and what it gave.
type firstRunTap struct {
	at  time.Time
	err error
}

// declineFirstRun names the first-run screen on show, if any, and taps its
// declining button, unless tapped has a tap on it that may still work. The
// error is the one of the last tap.
func (d *Driver) declineFirstRun(tapped map[string]firstRunTap) (string, error) {
	for _, screen := range firstRunScreens {
		if shown, err := d.shows(screen.view); err != nil {
			return "", err
		} else if !shown {
			continue
		}
		if tap, ok := tapped[screen.name]; ok && time.Since(tap.at) < d.firstRun.retap {
			return screen.name, tap.err
		}
		button, err := d.client.FindElement(uiautomator2.StrategyUIAutomator, screen.decline)
		if err != nil {
			return screen.name, err
		}
		logger.Info("declining Chrome's first-run %s", screen.name)
		err = button.Click()
		tapped[screen.name] = firstRunTap{at: time.Now(), err: err}
		return screen.name, err
	}
	return "", nil
}

// opensInChrome reports whether Android opens link, a web page's, in Chrome. It
// asks with the categories the start has; am start adds DEFAULT itself.
func (d *Driver) opensInChrome(link, pkg string, browsable bool) bool {
	scheme, _, _ := strings.Cut(strings.ToLower(link), ":")
	if scheme != "http" && scheme != "https" {
		return false
	}
	if pkg != "" {
		return pkg == chromePackage
	}
	cmd := "cmd package resolve-activity --brief -a android.intent.action.VIEW -c android.intent.category.DEFAULT"
	if browsable {
		cmd += " -c android.intent.category.BROWSABLE"
	}
	out, err := d.device.Shell(cmd + " -d " + core.ShellQuote(link))
	return err == nil && strings.Contains("\n"+out, "\n"+chromePackage+"/")
}
