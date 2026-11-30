package cmds

import (
	"net/url"
	"slices"

	"github.com/urfave/cli/v2"
)

const settingsUsage = `mason settings get <area> | mason settings set <area> --file <json>
   (each with --target <name> or --data <dir>)`

// settingsLine is the one-line usage a usage error prints.
const settingsLine = "mason settings get <area> | mason settings set <area> --file <json>"

func settingsCommand(version string) *cli.Command {
	return command("settings", "Read and change a master's settings, one area at a time", settingsUsage+`

Over HTTPS (--target, else the default) or a local master's control
socket (--data). set replaces the area with the file's JSON; both print
the area as the master stores it, its secrets shown only as set.`, func(c *cli.Context, argv []string) error {
		return settings(envOf(c, version), argv)
	})
}

func settings(env Env, argv []string) error {
	var action, area string
	rest := []string{}
	if len(argv) > 0 {
		action = argv[0]
	}
	if len(argv) > 1 {
		area = argv[1]
	}
	if len(argv) > 2 {
		rest = argv[2:]
	}
	a, err := parseArgs(rest, valued("--file"), nil)
	if err != nil {
		return err
	}
	if len(argv) < 2 || len(a.positional) != 0 {
		return usagef("usage: %s (see `mason settings --help`)", settingsLine)
	}
	path := "/api/v2/settings/" + url.PathEscape(area)
	switch action {
	case "get":
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("settings.get", map[string]string{"area": area}, "GET", path, nil, &answer); err != nil {
			return err
		}
		return printSetting(env, area, answer)
	case "set":
		file, err := a.single("--file")
		if err != nil {
			return err
		}
		if _, given := a.values["--file"]; !given {
			break
		}
		value, err := readJSON(file)
		if err != nil {
			return err
		}
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("settings.set", map[string]any{"area": area, "value": value}, "PUT", path, value, &answer); err != nil {
			return err
		}
		return printSetting(env, area, answer)
	}
	return usagef("usage: %s (see `mason settings --help`)", settingsLine)
}

// backupView are the members GET and PUT /api/v2/settings/backup add to
// the stored setting (src/shared/api/backups.ts BackupSettingView): the
// backup status, and an administrator's key. The control socket answers the
// setting alone.
var backupView = []string{"configured", "backedUp", "lastSuccess", "lastUnchanged", "nextAt", "lastFailure", "backupKey", "keyConfirmed"}

// printSetting prints an area as the master stores it, on either transport.
func printSetting(env Env, area string, answer raw) error {
	if area == "backup" {
		kept, err := keepKeys(answer, func(k string) bool { return !slices.Contains(backupView, k) })
		if err != nil {
			return err
		}
		answer = kept
	}
	return printIndented(env.Stdout, answer)
}
