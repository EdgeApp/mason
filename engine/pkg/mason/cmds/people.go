package cmds

import (
	"fmt"
	"net/url"

	"github.com/urfave/cli/v2"
)

func peopleCommand(kind, version string) *cli.Command {
	usage, about := "List, add, change and remove the people who sign in to a master", "A person"
	if kind == "groups" {
		usage, about = "List, add, change and remove a master's groups", "A group"
	}
	return command(kind, usage, peopleLine(kind)+`
   (each with --target <name> or --data <dir>)

Over HTTPS (--target, else the default) or a local master's control
socket (--data). `+about+` is read from the JSON file add and set name,
and printed as the master answers it.`, func(c *cli.Context, argv []string) error {
		return people(envOf(c, version), kind, argv)
	})
}

func peopleLine(kind string) string {
	return fmt.Sprintf("mason %s list | add --file <json> | set <id> --file <json> | remove <id>", kind)
}

// people is `mason people …` and `mason groups …`.
func people(env Env, kind string, argv []string) error {
	action, rest := "", []string{}
	if len(argv) > 0 {
		action, rest = argv[0], argv[1:]
	}
	// --json is taken, as lib/cli.js takes it: the answers are JSON already.
	a, err := parseArgs(rest, valued("--file"), []string{"--json"})
	if err != nil {
		return err
	}
	file, err := a.single("--file")
	if err != nil {
		return err
	}
	var value raw
	if _, given := a.values["--file"]; given {
		if value, err = readJSON(file); err != nil {
			return err
		}
	}
	base := "/api/v2/" + kind
	var command, method, path string
	var args, body any
	switch {
	case action == "list" && len(a.positional) == 0:
		command, method, path = kind+".list", "GET", base
	case action == "add" && !isNull(value) && len(a.positional) == 0:
		command, method, path = kind+".add", "POST", base
		args, body = map[string]raw{"value": value}, value
	case action == "set" && !isNull(value) && len(a.positional) == 1:
		id := a.positional[0]
		command, method, path = kind+".set", "PUT", base+"/"+url.PathEscape(id)
		args, body = map[string]raw{"id": jsNumber(id), "value": value}, value
	case action == "remove" && len(a.positional) == 1:
		id := a.positional[0]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		if err := r.call(kind+".remove", map[string]raw{"id": jsNumber(id)}, "DELETE", base+"/"+url.PathEscape(id), nil, nil); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Removed %s\n", id)
		return err
	default:
		return usagef("usage: %s", peopleLine(kind))
	}
	r, err := connect(env, a)
	if err != nil {
		return err
	}
	var answer raw
	if err := r.call(command, args, method, path, body, &answer); err != nil {
		return err
	}
	return printIndented(env.Stdout, answer)
}
