package core

import (
	"fmt"
	"strings"
)

// AndroidOpenLink runs `am start` for a VIEW intent on link: with
// BROWSABLE when browser, and with -p pkg when pkg is set. Without -W,
// am start writes an unresolvable intent ("Error: Activity not started,
// unable to resolve Intent …") to its error stream, often with exit
// status 0, so the -p start appends " 2>&1" (merged by the device shell).
// A zero exit returns that output from Shell; a non-zero exit returns it
// only in the shell error's text (adb's "adb shell …: exit status N:
// <output>"), so am's "Error" line is read from both. When am printed
// one, a package the step named (explicit) fails with "openLink: no
// activity in <pkg> opens <link>: <am's line>", and a default package
// runs the start again without -p, whose result is the step's. Any other
// shell error (the device offline, a killed or timed-out adb, which may
// come after am delivered the intent) fails the step with "openLink: am
// start -p <pkg> <link> failed: <shell error>" and never starts the link
// a second time.
func AndroidOpenLink(sh Shell, link, pkg string, explicit, browser bool) error {
	base := "am start -a android.intent.action.VIEW"
	if browser {
		base += " -c android.intent.category.BROWSABLE"
	}
	if pkg != "" {
		cmd := fmt.Sprintf("%s -p %s -d %s 2>&1", base, ShellQuote(pkg), ShellQuote(link))
		out, err := sh.Shell(cmd)
		line := amErrorLine(out)
		if line == "" && err != nil {
			line = amErrorLine(err.Error())
		}
		switch {
		case err == nil && line == "":
			return nil
		case line == "":
			return fmt.Errorf("openLink: am start -p %s %s failed: %w", pkg, link, err)
		case explicit:
			return fmt.Errorf("openLink: no activity in %s opens %s: %s", pkg, link, line)
		}
	}
	cmd := fmt.Sprintf("%s -d %s", base, ShellQuote(link))
	if _, err := sh.Shell(cmd); err != nil {
		return fmt.Errorf("Failed to open link: %w", err)
	}
	return nil
}

// amErrorLine is am start's first "Error" line in text, or "" when there
// is none: a line that starts with "Error", or the rest of a line from
// ": Error" on, as when the output follows adb's "exit status N: " on the
// first line of a shell error. adb's own errors ("error: device offline")
// are lower case.
func amErrorLine(text string) string {
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "Error") {
			return line
		}
		if i := strings.Index(line, ": Error"); i >= 0 {
			return line[i+2:]
		}
	}
	return ""
}
