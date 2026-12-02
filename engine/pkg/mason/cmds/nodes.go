package cmds

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"

	"github.com/urfave/cli/v2"
)

const nodesUsage = `mason nodes add --address <address> --key <pairing key>
   mason nodes list [--json]
   mason nodes set <name|fingerprint> [--name <n>] [--type <t>] [--label <l>]… [--slots <n>] [--workspace-root <dir>]… [--json]
   mason nodes remove <fingerprint>
   (each with --target <name> or --data <dir>)`

// nodesLine is the one-line usage a usage error prints.
const nodesLine = "mason nodes add --address <address> --key <pairing key> | list [--json] | set <name|fingerprint> [--name <n>] [--type <t>] [--label <l>]… [--slots <n>] [--workspace-root <dir>]… | remove <fingerprint>"

func nodesCommand(version string) *cli.Command {
	return command("nodes", "Pair, list, assign and remove a master's nodes", nodesUsage+`

Over HTTPS (--target, else the default) or a local master's control
socket (--data). add pairs the node listening at the address with the
pairing key it printed. set changes a worker's name, type, labels, slots
and workspace roots (a host takes only a name).`, func(c *cli.Context, argv []string) error {
		return nodes(envOf(c, version), argv)
	})
}

// nodeRecordKeys are a node record's members (src/master/nodes.ts
// NodeRecord), which nodes.list answers over the control socket.
var nodeRecordKeys = []string{"id", "fingerprint", "role", "host", "port", "name", "type", "labels", "slots",
	"workspaceRoots", "version", "addedAt", "lastSeen", "connected", "meshName", "meshPort"}

// nodeAnswer is the part of a node both transports answer that nodes
// prints.
type nodeAnswer struct {
	Fingerprint, Role, Name, Host, Port, Connected raw
	Type, Labels, Slots                            raw
	MeshName                                       raw
}

func nodes(env Env, argv []string) error {
	action, rest := "", []string{}
	if len(argv) > 0 {
		action, rest = argv[0], argv[1:]
	}
	a, err := parseArgs(rest, valued("--address", "--key", "--name", "--type", "--label", "--slots", "--workspace-root"), []string{"--json"})
	if err != nil {
		return err
	}
	switch {
	case action == "add":
		v, err := a.singles("--address", "--key")
		if err != nil {
			return err
		}
		address, key := v[0], v[1]
		_, hasAddress := a.values["--address"]
		_, hasKey := a.values["--key"]
		if !hasAddress || !hasKey || len(a.positional) != 0 {
			return usagef("usage: mason nodes add --address <address> --key <pairing key>")
		}
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		body := map[string]string{"address": address, "key": key}
		var node nodeAnswer
		if err := r.call("nodes.add", body, "POST", "/api/v2/nodes", body, &node); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Paired %s %s (%s) at %s:%s\n", text(node.Role), text(node.Name), text(node.Fingerprint), text(node.Host), text(node.Port))
		return err
	case action == "list":
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("nodes.list", nil, "GET", "/api/v2/nodes", nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			// GET /api/v2/nodes adds what the dashboard shows (status,
			// checklist, inventory, …); print only the record that the
			// control socket answers.
			kept, err := keepEach(answer, func(k string) bool { return slices.Contains(nodeRecordKeys, k) })
			if err != nil {
				return err
			}
			return printCompact(env.Stdout, kept)
		}
		var list []nodeAnswer
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the nodes answer is not a list: %w", err)
		}
		if len(list) == 0 {
			_, err := fmt.Fprintln(env.Stdout, "No nodes are paired.")
			return err
		}
		for _, n := range list {
			linked := "not linked"
			if truthy(n.Connected) {
				linked = "linked"
			}
			mesh := "-"
			if !nullish(n.MeshName) {
				mesh = text(n.MeshName)
			}
			fmt.Fprintf(env.Stdout, "%s  %s  %s  %s  %s:%s  %s\n", text(n.Fingerprint), text(n.Role), text(n.Name), mesh, text(n.Host), text(n.Port), linked)
		}
		return nil
	case action == "set" && len(a.positional) == 1:
		return setNode(env, a)
	case action == "remove" && len(a.positional) == 1:
		fingerprint := a.positional[0]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		if err := r.call("nodes.remove", map[string]string{"fingerprint": fingerprint}, "DELETE", "/api/v2/nodes/"+url.PathEscape(fingerprint), nil, nil); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Removed %s\n", fingerprint)
		return err
	}
	return usagef("usage: %s (see `mason nodes --help`)", nodesLine)
}

// setNode is `mason nodes set`: the fields given, as lib/cli.js sends them.
func setNode(env Env, a *args) error {
	v, err := a.singles("--name", "--type", "--slots")
	if err != nil {
		return err
	}
	value := map[string]any{}
	if _, ok := a.values["--name"]; ok {
		value["name"] = v[0]
	}
	if _, ok := a.values["--type"]; ok {
		value["type"] = v[1]
	}
	if labels, ok := a.values["--label"]; ok {
		value["labels"] = labels
	}
	if _, ok := a.values["--slots"]; ok {
		value["slots"] = jsNumber(v[2])
	}
	if roots, ok := a.values["--workspace-root"]; ok {
		value["workspaceRoots"] = roots
	}
	target := a.positional[0]
	r, err := connect(env, a)
	if err != nil {
		return err
	}
	var answer raw
	if r.ctl != nil {
		err = r.ctl.Request("nodes.set", map[string]any{"node": target, "value": value}, &answer)
	} else {
		answer, err = assignNode(r, target, value)
	}
	if err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var node nodeAnswer
	if err := json.Unmarshal(answer, &node); err != nil {
		return fmt.Errorf("the node answer is not an object: %w", err)
	}
	kind := "(none)"
	if truthy(node.Type) {
		kind = text(node.Type)
	}
	labels := text(node.Labels)
	if labels == "" {
		labels = "(none)"
	}
	// No slots disables a worker: it stays paired and linked but runs nothing.
	slots := text(node.Slots) + " slot(s)"
	if text(node.Slots) == "0" {
		slots = "disabled"
	}
	_, err = fmt.Fprintf(env.Stdout, "%s: type %s, labels %s, %s\n", text(node.Name), kind, labels, slots)
	return err
}

// assignNode is the master's nodes.set over its API: the node named by
// fingerprint or name, as the control handler finds it, then its fields.
func assignNode(r *remote, target string, value map[string]any) (raw, error) {
	var list []nodeAnswer
	if err := r.json("GET", "/api/v2/nodes", nil, &list); err != nil {
		return nil, err
	}
	fingerprint := ""
	for _, n := range list {
		if isString(n.Fingerprint, target) || isString(n.Name, target) {
			fingerprint = text(n.Fingerprint)
			break
		}
	}
	if fingerprint == "" {
		return nil, errors.New("No such node") //nolint:staticcheck // the master's words
	}
	var answer raw
	err := r.json("PUT", "/api/v2/nodes/"+url.PathEscape(fingerprint), value, &answer)
	return answer, err
}
