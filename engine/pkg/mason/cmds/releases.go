package cmds

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/urfave/cli/v2"
)

const releasesUsage = `mason releases list [--json] | add <dir> | fetch <tag> | current [<version>]
   (each with --data <dir>: on the master, over its control socket)`

// releasesLine is the one-line usage a usage error prints.
const releasesLine = "mason releases list [--json] | add <dir> | fetch <tag> | current [<version>]"

func releasesCommand(version string) *cli.Command {
	return command("releases", "List, store and choose the releases a master updates its nodes to", releasesUsage+`

list shows the stored releases, the current one starred. add stores the
release built into a directory (scripts/release.ts --out), fetch one
from GitHub by tag, and current names the release the nodes update to,
or prints it. Each runs on the master, over its control socket.`, func(c *cli.Context, argv []string) error {
		return releases(envOf(c, version), argv)
	})
}

func releases(env Env, argv []string) error {
	action, rest := "", []string{}
	if len(argv) > 0 {
		action, rest = argv[0], argv[1:]
	}
	a, err := parseArgs(rest, valued(), []string{"--json"})
	if err != nil {
		return err
	}
	n := len(a.positional)
	if !(action == "list" && n == 0 || (action == "add" || action == "fetch") && n == 1 || action == "current" && n <= 1) {
		return usagef("usage: %s (see `mason releases --help`)", releasesLine)
	}
	ctl, err := controlOnly(env, a, "mason releases "+action)
	if err != nil {
		return err
	}
	switch action {
	case "list":
		var answer raw
		if err := ctl.Request("releases.list", nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var list []struct {
			Version, Current raw
			Platforms        []raw
		}
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the releases answer is not a list: %w", err)
		}
		if len(list) == 0 {
			_, err := fmt.Fprintln(env.Stdout, "No releases are stored.")
			return err
		}
		for _, r := range list {
			mark := "  "
			if truthy(r.Current) {
				mark = "* "
			}
			platforms := make([]string, len(r.Platforms))
			for i, p := range r.Platforms {
				if !isNull(p) { // Array.join writes null as nothing
					platforms[i] = text(p)
				}
			}
			fmt.Fprintf(env.Stdout, "%s%s  %s\n", mark, text(r.Version), strings.Join(platforms, " "))
		}
		return nil
	case "add", "fetch":
		command, args := "releases.fetch", map[string]string{"tag": a.positional[0]}
		if action == "add" {
			dir, err := filepath.Abs(a.positional[0])
			if err != nil {
				return err
			}
			command, args = "releases.add", map[string]string{"dir": dir}
		}
		var stored raw
		if err := ctl.Request(command, args, &stored); err != nil {
			return err
		}
		_, err := fmt.Fprintf(env.Stdout, "Stored release %s\n", text(stored))
		return err
	}
	args := map[string]string{}
	if n == 1 {
		args["version"] = a.positional[0]
	}
	var out struct{ Current raw }
	if err := ctl.Request("releases.current", args, &out); err != nil {
		return err
	}
	if nullish(out.Current) {
		_, err := fmt.Fprintln(env.Stdout, "No current release.")
		return err
	}
	_, err = fmt.Fprintf(env.Stdout, "Current release: %s\n", text(out.Current))
	return err
}
