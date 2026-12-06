package cmds

import (
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/urfave/cli/v2"
)

const conditionersUsage = `mason conditioners list [--json]
   mason conditioners rename <name|id> <new name>
   mason conditioners remove <name|id>
   (each with --target <name> or --data <dir>)`

// conditionersLine is the one-line usage a usage error prints.
const conditionersLine = "mason conditioners list [--json] | rename <name|id> <new name> | remove <name|id>"

func conditionersCommand(version string) *cli.Command {
	return command("conditioners", "List, rename and remove a master's UDM conditioners", conditionersUsage+`

Over HTTPS (--target, else the default) or a local master's control
socket (--data). A UDM conditioner is paired with mason nodes add and
the masonudm1: key the gateway printed. list shows each conditioner's
id, name, address, version, and when its health was last read, or why
it could not be. remove unpairs the gateway, which then prints a new
key; it is refused while a device's traffic shaping uses the
conditioner.`, func(c *cli.Context, argv []string) error {
		return conditioners(envOf(c, version), argv)
	})
}

// conditionerAnswer is a conditioner as both transports list it
// (src/master/conditioners.ts ConditionerView).
type conditionerAnswer struct {
	ID        raw `json:"id"`
	Name      raw `json:"name"`
	Host      raw `json:"host"`
	Port      raw `json:"port"`
	Version   raw `json:"version"`
	LastSeen  raw `json:"lastSeen"`
	LastError raw `json:"lastError"`
}

func conditioners(env Env, argv []string) error {
	action, rest := "", []string{}
	if len(argv) > 0 {
		action, rest = argv[0], argv[1:]
	}
	a, err := parseArgs(rest, valued(), []string{"--json"})
	if err != nil {
		return err
	}
	switch {
	case action == "list" && len(a.positional) == 0:
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("conditioners.list", nil, "GET", "/api/v2/conditioners", nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var list []conditionerAnswer
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the conditioners answer is not a list: %w", err)
		}
		if len(list) == 0 {
			_, err := fmt.Fprintln(env.Stdout, "No conditioners are paired.")
			return err
		}
		for _, c := range list {
			fmt.Fprintf(env.Stdout, "%s  %s  %s:%s  %s  %s\n", text(c.ID), text(c.Name), text(c.Host), text(c.Port), textOr(c.Version, "-"), seen(c))
		}
		return nil
	case action == "rename" && len(a.positional) == 2:
		word, name := a.positional[0], a.positional[1]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var renamed conditionerAnswer
		if r.ctl != nil {
			err = r.ctl.Request("conditioners.rename", map[string]string{"conditioner": word, "name": name}, &renamed)
		} else {
			var id string
			if id, err = conditionerID(r, word); err == nil {
				err = r.json("PATCH", "/api/v2/conditioners/"+id, map[string]string{"name": name}, &renamed)
			}
		}
		if err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Renamed conditioner %s to %s\n", text(renamed.ID), text(renamed.Name))
		return err
	case action == "remove" && len(a.positional) == 1:
		word := a.positional[0]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		if r.ctl != nil {
			err = r.ctl.Request("conditioners.remove", map[string]string{"conditioner": word}, nil)
		} else {
			var id string
			if id, err = conditionerID(r, word); err == nil {
				err = r.json("DELETE", "/api/v2/conditioners/"+id, nil, nil)
			}
		}
		if err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Removed conditioner %s\n", word)
		return err
	}
	return usagef("usage: %s (see `mason conditioners --help`)", conditionersLine)
}

// seen is a conditioner's last health read: unreachable with why, the
// time it was last read, or never.
func seen(c conditionerAnswer) string {
	if !nullish(c.LastError) {
		return "unreachable: " + text(c.LastError)
	}
	var ms float64
	if nullish(c.LastSeen) || json.Unmarshal(c.LastSeen, &ms) != nil {
		return "never seen"
	}
	return "seen " + time.UnixMilli(int64(ms)).UTC().Format(time.RFC3339)
}

// conditionerID is the id of the conditioner a word names over HTTPS, as
// the control methods find it: its id, else its one conditioner of that
// name.
func conditionerID(r *remote, word string) (string, error) {
	var list []conditionerAnswer
	if err := r.json("GET", "/api/v2/conditioners", nil, &list); err != nil {
		return "", err
	}
	for _, c := range list {
		if text(c.ID) == word {
			return word, nil
		}
	}
	var ids []string
	for _, c := range list {
		if isString(c.Name, word) {
			ids = append(ids, text(c.ID))
		}
	}
	switch len(ids) {
	case 0:
		return "", fmt.Errorf("No conditioner %s", word) //nolint:staticcheck // the master's words
	case 1:
		return ids[0], nil
	}
	return "", fmt.Errorf("%s conditioners are named %s; name one by its id", strconv.Itoa(len(ids)), word)
}
