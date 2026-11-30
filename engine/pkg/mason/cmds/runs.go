package cmds

import (
	"encoding/json"
	"fmt"
	"net/url"

	"github.com/urfave/cli/v2"
)

const runsUsage = `mason runs list [--project <slug>] [--workflow <w>] [--branch <b>] [--status <s>] [--limit <n>] [--json] [--target <name> | --data <dir>]
   mason runs cleanup [--data <dir>]`

// runsLine is the one-line usage a usage error prints.
const runsLine = "mason runs list [--project <slug>] [--workflow <w>] [--branch <b>] [--status <s>] [--limit <n>] [--json] | mason runs cleanup"

// runFilters are runs list's filters, in lib/cli.js's order.
var runFilters = []string{"project", "workflow", "branch", "status", "limit"}

func runsCommand(version string) *cli.Command {
	return command("runs", "List a master's runs, or apply run retention now", runsUsage+`

runs list reads a master's runs, newest first, over HTTPS (--target, else
the default) or a local master's control socket (--data). runs cleanup
applies retention now (the master does it hourly); it runs only on the
master, over its control socket.`, func(c *cli.Context, argv []string) error {
		return runs(envOf(c, version), argv)
	})
}

func runs(env Env, argv []string) error {
	if len(argv) == 0 {
		return usagef("usage: %s (see `mason runs --help`)", runsLine)
	}
	action, rest := argv[0], argv[1:]
	a, err := parseArgs(rest, valued("--project", "--workflow", "--branch", "--status", "--limit"), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) != 0 {
		return usagef("usage: %s (see `mason runs --help`)", runsLine)
	}
	switch action {
	case "cleanup":
		ctl, err := controlOnly(env, a, "mason runs cleanup")
		if err != nil {
			return err
		}
		var out struct{ Runs, Stashes, Graphs raw }
		if err := ctl.Request("runs.cleanup", nil, &out); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Removed %s run(s), the stashes of %s run(s) and %s unused graph(s).\n", text(out.Runs), text(out.Stashes), text(out.Graphs))
		return err
	case "list":
		filter := map[string]string{}
		query := url.Values{}
		for _, name := range runFilters {
			v, err := a.single("--" + name)
			if err != nil {
				return err
			}
			if v != "" {
				filter[name] = v
				query.Set(name, v)
			}
		}
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		path := "/api/v2/runs"
		if len(query) != 0 {
			path += "?" + query.Encode()
		}
		var answer raw
		if err := r.call("runs.list", filter, "GET", path, nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var list []struct{ ID, Project, Workflow, Number, Branch, Status raw }
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the runs answer is not a list: %w", err)
		}
		for _, run := range list {
			fmt.Fprintf(env.Stdout, "%s  %s %s #%s  %s  %s\n", text(run.ID), text(run.Project), text(run.Workflow), text(run.Number), text(run.Branch), text(run.Status))
		}
		return nil
	}
	return usagef("usage: %s (see `mason runs --help`)", runsLine)
}
