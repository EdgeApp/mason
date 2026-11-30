package cmds

import (
	"fmt"

	"github.com/urfave/cli/v2"
)

const recoverUsage = `mason recover [--data <dir>]`

func recoverCommand(version string) *cli.Command {
	return command("recover", "Clear a worker's guardian quarantine after checking it", recoverUsage+`

A worker whose guardian found it unfit to build is quarantined: it takes
no stages until a person checks it and runs this on it, over its control
socket.`, func(c *cli.Context, argv []string) error {
		return recoverWorker(envOf(c, version), argv)
	})
}

func recoverWorker(env Env, argv []string) error {
	a, err := parseArgs(argv, valued(), nil)
	if err != nil {
		return err
	}
	if len(a.positional) != 0 {
		return usagef("usage: %s", recoverUsage)
	}
	ctl, err := controlOn(env, a, "mason recover", "worker")
	if err != nil {
		return err
	}
	if err := ctl.Request("recover", nil, nil); err != nil {
		return err
	}
	_, err = fmt.Fprintln(env.Stdout, "Quarantine cleared; the worker takes stages again.")
	return err
}
