package cmds

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"

	"github.com/urfave/cli/v2"
)

const projectsUsage = `mason projects list [--json] | get <slug> | set <slug> --file <json> | remove <slug>
   (each with --target <name> or --data <dir>)`

// projectsLine is the one-line usage a usage error prints.
const projectsLine = "mason projects list [--json] | get <slug> | set <slug> --file <json> | remove <slug>"

func projectsCommand(version string) *cli.Command {
	return command("projects", "List, show, save and remove a master's projects", projectsUsage+`

Over HTTPS (--target, else the default) or a local master's control
socket (--data). set saves the project in the file: its fields, then each
of its apps, then its rules, and prints the project as saved.`, func(c *cli.Context, argv []string) error {
		return projects(envOf(c, version), argv)
	})
}

func projects(env Env, argv []string) error {
	if len(argv) == 0 {
		return usagef("usage: %s (see `mason projects --help`)", projectsLine)
	}
	action, rest := argv[0], argv[1:]
	a, err := parseArgs(rest, valued("--file"), []string{"--json"})
	if err != nil {
		return err
	}
	slug := ""
	if len(a.positional) > 0 {
		slug = a.positional[0]
	}
	path := "/api/v2/projects/" + url.PathEscape(slug)
	switch {
	case action == "list" && slug == "":
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("projects.list", nil, "GET", "/api/v2/projects", nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var list []struct {
			Slug, Format, Repository raw
			Apps                     []raw
		}
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the projects answer is not a list: %w", err)
		}
		for _, p := range list {
			fmt.Fprintf(env.Stdout, "%s  %s  %s  %d apps\n", text(p.Slug), text(p.Format), text(p.Repository), len(p.Apps))
		}
		return nil
	case action == "get" && slug != "":
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("projects.get", map[string]string{"slug": slug}, "GET", path, nil, &answer); err != nil {
			return err
		}
		return printIndented(env.Stdout, answer)
	case action == "remove" && slug != "":
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		if err := r.call("projects.remove", map[string]string{"slug": slug}, "DELETE", path, nil, nil); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Removed %s\n", slug)
		return err
	}
	file, err := a.single("--file")
	if err != nil {
		return err
	}
	if action != "set" || slug == "" || file == "" {
		return usagef("usage: %s (see `mason projects --help`)", projectsLine)
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	value := raw(bytes.TrimSpace(data))
	if !json.Valid(value) {
		return fmt.Errorf("%s is not JSON", file)
	}
	r, err := connect(env, a)
	if err != nil {
		return err
	}
	var answer raw
	if r.ctl != nil {
		err = r.ctl.Request("projects.set", map[string]any{"slug": slug, "value": value}, &answer)
	} else {
		answer, err = saveProject(r, path, value)
	}
	if err != nil {
		return err
	}
	return printIndented(env.Stdout, answer)
}

// saveProject is the master's projects.set over its API: the project's
// fields, then each app, then the rules, then the project as saved.
func saveProject(r *remote, path string, value raw) (raw, error) {
	var fields map[string]raw
	if json.Unmarshal(value, &fields) != nil || fields == nil {
		// Not an object: the master's own answer says what is wrong with it.
		if err := r.json("PUT", path, value, nil); err != nil {
			return nil, err
		}
	} else {
		apps, rules, secrets := fields["apps"], fields["rules"], fields["secrets"]
		delete(fields, "apps")
		delete(fields, "rules")
		delete(fields, "secrets")
		if !isNull(secrets) {
			return nil, errors.New("Set secrets one variant at a time: the project's Secrets tab or /api/v2/projects/:slug/secrets") //nolint:staticcheck // the master's words
		}
		if err := r.json("PUT", path, fields, nil); err != nil {
			return nil, err
		}
		if !isNull(apps) {
			var list []raw
			if err := json.Unmarshal(apps, &list); err != nil {
				return nil, errors.New("apps is a list of apps")
			}
			for _, app := range list {
				if err := r.json("POST", path+"/apps", app, nil); err != nil {
					return nil, err
				}
			}
		}
		if !isNull(rules) {
			if err := r.json("PUT", path+"/rules", rules, nil); err != nil {
				return nil, err
			}
		}
	}
	var answer raw
	err := r.json("GET", path, nil, &answer)
	return answer, err
}

func isNull(v raw) bool {
	s := string(bytes.TrimSpace(v))
	return s == "" || s == "null"
}
