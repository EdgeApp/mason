package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The extra flags a local caller starts the browser with
// (Config.LaunchArgs).

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/launcher/flags"
)

// launchArg is one flag, --name or --name=value. The name starts with a
// letter or digit: go-rod drops leading dashes, so ---headless would be
// headless.
var launchArg = regexp.MustCompile(`(?s)^--([A-Za-z0-9][A-Za-z0-9_-]*)(?:=(.*))?$`)

// ownedLaunchFlags are the flags the driver sets itself: the profile, the
// DevTools connection and whether there is a window.
var ownedLaunchFlags = []string{
	string(flags.UserDataDir), string(flags.Headless), string(flags.RemoteDebuggingPort),
	"remote-debugging-pipe", "remote-debugging-address",
}

// errWebOnlyLaunchArgs refuses launch arguments for a remote caller's
// browser: a flag can run a program on the host or read its files.
var errWebOnlyLaunchArgs = errors.New("a web-only browser takes no launch arguments")

// CheckLaunchArgs reports the first of args that is not a flag, or is one
// the driver sets itself. The error never shows a value, which may be a
// secret.
func CheckLaunchArgs(args []string) error {
	for i, arg := range args {
		m := launchArg.FindStringSubmatch(arg)
		if m == nil || strings.ContainsRune(arg, 0) {
			return fmt.Errorf("browser argument %d is not of the form --name or --name=value", i+1)
		}
		name := strings.ToLower(m[1])
		switch {
		case name == string(flags.UserDataDir):
			return errors.New("browser argument --user-data-dir is set by the driver: name the profile with --user-data-dir or extra.userDataDir")
		case name == string(flags.Headless):
			return errors.New("browser argument --headless is set by the driver: show the window with --headed or extra.headed")
		case slices.Contains(ownedLaunchFlags, name), strings.HasPrefix(name, "rod-"): // rod-: the launcher's own settings
			return fmt.Errorf("browser argument --%s is set by the driver", name)
		case listFlag(name) && !strings.Contains(arg, "="):
			return fmt.Errorf("browser argument --%s needs a list", name)
		}
	}
	return nil
}

// listFlag reports whether a flag holds a comma-separated list that the
// driver has entries of its own in: features, and the Blink settings that give
// headless Chrome on Linux a mouse (finePointerSettings).
func listFlag(name string) bool {
	return name == "enable-features" || name == "disable-features" || name == "blink-settings"
}

// applyLaunchArgs gives l the flags args name, which CheckLaunchArgs has
// passed. A list is added to the launcher's own, whose entries a later one
// overrides; any other flag replaces the launcher's. Chrome's flags are in
// lower case, and names are taken so.
func applyLaunchArgs(l *launcher.Launcher, args []string) *launcher.Launcher {
	for _, arg := range args {
		name, value, hasValue := strings.Cut(strings.TrimPrefix(arg, "--"), "=")
		name = strings.ToLower(name)
		switch {
		case listFlag(name):
			l = l.Append(flags.Flag(name), strings.Split(value, ",")...)
		case hasValue:
			l = l.Set(flags.Flag(name), value)
		default:
			l = l.Set(flags.Flag(name))
		}
	}
	return l
}
