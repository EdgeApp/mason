package core

import (
	"fmt"
	"strings"
)

// AndroidOpenLink runs `am start` for a VIEW intent on link: with
// BROWSABLE when browser, and with -p pkg when pkg is set. Without -W,
// am start writes an unresolvable intent ("Error: Activity not started,
// unable to resolve Intent …") to its error stream, often with exit
// status 0, and Shell returns only stdout on a zero exit; so the -p start
// appends " 2>&1" (merged by the device shell) and a line starting
// "Error" in that output fails the start, as does a shell error (a
// non-zero am exit reaches Shell as an error). A package the step named
// (explicit) fails with "openLink: no activity in <pkg> opens <link>:
// <am's line or the shell error>"; for a default package, either failure
// runs the start again without -p, and that second start's result is the
// step's.
func AndroidOpenLink(sh Shell, link, pkg string, explicit, browser bool) error {
	base := "am start -a android.intent.action.VIEW"
	if browser {
		base += " -c android.intent.category.BROWSABLE"
	}
	if pkg != "" {
		cmd := fmt.Sprintf("%s -p %s -d %s 2>&1", base, ShellQuote(pkg), ShellQuote(link))
		out, err := sh.Shell(cmd)
		reason := ""
		if err != nil {
			reason = err.Error()
		} else {
			reason = amErrorLine(out)
		}
		if reason == "" {
			return nil
		}
		if explicit {
			return fmt.Errorf("openLink: no activity in %s opens %s: %s", pkg, link, reason)
		}
	}
	cmd := fmt.Sprintf("%s -d %s", base, ShellQuote(link))
	if _, err := sh.Shell(cmd); err != nil {
		return fmt.Errorf("Failed to open link: %w", err)
	}
	return nil
}

// amErrorLine is the first line of am start's output that starts with
// "Error", or "" when there is none.
func amErrorLine(out string) string {
	for _, line := range strings.Split(out, "\n") {
		if line = strings.TrimSpace(line); strings.HasPrefix(line, "Error") {
			return line
		}
	}
	return ""
}
