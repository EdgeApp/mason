package cli

// maestro-d addition. This file is not part of upstream maestro-runner.
// Extra flags for the browser: --browser-arg, and extra.browserArgs of an
// attach.

import (
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	cdpdriver "github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/urfave/cli/v2"
)

const browserArgUsage = "Extra flag for the browser, --browser-arg=--name or --browser-arg=--name=value (repeatable; web only, on this machine)"

// argList is a repeatable flag's values as given. The library's string
// slice splits a value at its commas (--window-size=1440,900).
type argList []string

func (l *argList) Set(v string) error { *l = append(*l, v); return nil }
func (l *argList) String() string     { return "" }

// browserArgFlag is test's --browser-arg. The root command has the same
// flag, so a value given before the command's name joins those after it.
var browserArgFlag = &cli.GenericFlag{Name: "browser-arg", Usage: browserArgUsage, Value: &argList{}}

// browserArgsOf is every --browser-arg on c's command line, in order.
func browserArgsOf(c *cli.Context) []string {
	if l, ok := c.Generic(browserArgFlag.Name).(*argList); ok && l != nil {
		return *l
	}
	return nil
}

// checkBrowserArgs is CheckLaunchArgs as a usage error.
func checkBrowserArgs(args []string) error {
	if err := cdpdriver.CheckLaunchArgs(args); err != nil {
		return daemon.Errorf(daemon.CodeUsage, "%v", err)
	}
	return nil
}

// attachBrowserArgs is an attach's extra.browserArgs, a list of flags.
func attachBrowserArgs(extra map[string]any) ([]string, error) {
	raw, ok := extra["browserArgs"]
	if !ok {
		return nil, nil
	}
	args := stringList(raw)
	n := -1
	switch l := raw.(type) {
	case []string:
		n = len(l)
	case []any:
		n = len(l)
	}
	if n != len(args) {
		return nil, daemon.Errorf(daemon.CodeUsage, "extra.browserArgs must be a list of strings, each --name or --name=value")
	}
	return args, checkBrowserArgs(args)
}
