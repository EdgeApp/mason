package cmds

import (
	"encoding/json"
	"fmt"

	"github.com/urfave/cli/v2"
)

const backupUsage = `mason backup [--data <dir>]`

func backupCommand(version string) *cli.Command {
	return command("backup", "Back a master up now", backupUsage+`

Seals the master's database and pushes it to the backup repository now.
The master also backs up on its own within 30 minutes of any change, or
the backup setting's debounce when that is longer. A backup that finds nothing changed since the last
push pushes nothing and prints that push's commit. It exits 1 when the
backup fails. It runs on the master, over its control socket.`, func(c *cli.Context, argv []string) error {
		return backup(envOf(c, version), argv)
	})
}

func backup(env Env, argv []string) error {
	a, err := parseArgs(argv, valued(), nil)
	if err != nil {
		return err
	}
	if len(a.positional) != 0 {
		return usagef("usage: %s", backupUsage)
	}
	ctl, err := controlOnly(env, a, "mason backup")
	if err != nil {
		return err
	}
	var answer raw
	if err := ctl.Request("backup", nil, &answer); err != nil {
		return err
	}
	var status struct {
		BackedUp    raw
		LastSuccess *struct{ Commit raw }
		LastFailure *struct{ Error raw }
	}
	if err := json.Unmarshal(answer, &status); err != nil {
		return fmt.Errorf("the backup answer is not a status: %w", err)
	}
	if truthy(status.BackedUp) {
		if status.LastSuccess == nil {
			return fmt.Errorf("the backup answer has no last push")
		}
		_, err := fmt.Fprintf(env.Stdout, "Backed up: %s\n", text(status.LastSuccess.Commit))
		return err
	}
	why := "unknown error"
	if status.LastFailure != nil && !nullish(status.LastFailure.Error) {
		why = text(status.LastFailure.Error)
	}
	if _, err := fmt.Fprintf(env.Stdout, "The backup failed: %s\n", why); err != nil {
		return err
	}
	return cli.Exit("", 1)
}
