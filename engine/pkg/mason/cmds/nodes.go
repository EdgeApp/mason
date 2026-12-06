package cmds

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"slices"
	"strings"

	"github.com/urfave/cli/v2"
)

const nodesUsage = `mason nodes add --address <address> --key <pairing key>
   mason nodes list [--json]
   mason nodes set <name|fingerprint> [--name <n>] [--type <t>] [--label <l>]… [--slots <n>] [--workspace-root <dir>]… [--json]
   mason nodes remove <fingerprint>
   mason nodes mesh-name <mesh name|fingerprint|master> <new name> [--yes] [--json]
   (each with --target <name> or --data <dir>)`

// nodesLine is the one-line usage a usage error prints.
const nodesLine = "mason nodes add --address <address> --key <pairing key> | list [--json] | set <name|fingerprint> [--name <n>] [--type <t>] [--label <l>]… [--slots <n>] [--workspace-root <dir>]… | remove <fingerprint> | mesh-name <mesh name|fingerprint|master> <new name> [--yes] [--json]"

func nodesCommand(version string) *cli.Command {
	return command("nodes", "Pair, list, assign and remove a master's nodes", nodesUsage+`

Over HTTPS (--target, else the default) or a local master's control
socket (--data). add pairs the node listening at the address with the
pairing key it printed. set changes a worker's name, type, labels, slots
and workspace roots (a host takes only a name). mesh-name renames a
member's mesh name (the master's with master): it shows the device ids
it changes, <device>@<old> to <device>@<new>, and asks before it
renames; without a terminal it renames only with --yes. An
administrator's.`, func(c *cli.Context, argv []string) error {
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

// pairedAnswer is the part of nodes.add's answer that names what was
// paired: a UDM conditioner's has kind "udm-conditioner"; a node's has no
// kind.
type pairedAnswer struct {
	Kind        raw
	Conditioner struct {
		Name, CertHash, Host, Port raw
	}
}

func nodes(env Env, argv []string) error {
	action, rest := "", []string{}
	if len(argv) > 0 {
		action, rest = argv[0], argv[1:]
	}
	a, err := parseArgs(rest, valued("--address", "--key", "--name", "--type", "--label", "--slots", "--workspace-root"), []string{"--json", "--yes"})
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
		var answer raw
		if err := r.call("nodes.add", body, "POST", "/api/v2/nodes", body, &answer); err != nil {
			return err
		}
		// A masonudm1: key pairs a UDM conditioner, whose answer names its kind.
		var paired pairedAnswer
		if err := json.Unmarshal(answer, &paired); err != nil {
			return fmt.Errorf("the pairing answer is not an object: %w", err)
		}
		if isString(paired.Kind, "udm-conditioner") {
			c := paired.Conditioner
			_, err = fmt.Fprintf(env.Stdout, "Paired udm-conditioner %s (%s) at %s:%s\n", text(c.Name), text(c.CertHash), text(c.Host), text(c.Port))
			return err
		}
		var node nodeAnswer
		if err := json.Unmarshal(answer, &node); err != nil {
			return fmt.Errorf("the pairing answer is not an object: %w", err)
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
	case action == "mesh-name" && len(a.positional) == 2:
		return meshName(env, a)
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

// meshRename is a rename's preview, and its result once confirmed
// (src/shared/api/mesh.ts MeshRenamePreview).
type meshRename struct {
	Fingerprint string `json:"fingerprint"`
	From        string `json:"from"`
	To          string `json:"to"`
	Devices     []struct {
		From string `json:"from"`
		To   string `json:"to"`
	} `json:"devices"`
	DevicesListed bool `json:"devicesListed"`
	Leases        int  `json:"leases"`
	Renamed       bool `json:"renamed"`
}

// isTerminal reports whether the command's stdin is a terminal (it has
// terminal settings: /dev/null, a character device too, has none), where
// a rename asks before it renames; tests swap it.
var isTerminal = func(r io.Reader) bool {
	f, ok := r.(*os.File)
	if !ok {
		return false
	}
	_, err := getTermios(f.Fd())
	return err == nil
}

// meshName is `mason nodes mesh-name`: the preview of what the rename
// changes, then the rename, confirmed by --yes or on the terminal.
func meshName(env Env, a *args) error {
	word, to := a.positional[0], a.positional[1]
	r, err := connect(env, a)
	if err != nil {
		return err
	}
	// Over HTTPS the member is found in the mesh's status by its mesh name,
	// its fingerprint or `master`; the control method finds it itself.
	fingerprint := ""
	if r.ctl == nil {
		var status struct {
			Members []struct{ Name, Role, Fingerprint string }
		}
		if err := r.json("GET", "/api/v2/mesh", nil, &status); err != nil {
			return err
		}
		for _, m := range status.Members {
			if (word == "master" && m.Role == "master") || m.Name == word || m.Fingerprint == word {
				fingerprint = m.Fingerprint
				break
			}
		}
		if fingerprint == "" {
			return fmt.Errorf("No member has the mesh name or fingerprint %s", word) //nolint:staticcheck // the master's words
		}
	}
	ask := func(confirm bool) (raw, error) {
		var answer raw
		if r.ctl != nil {
			err := r.ctl.Request("nodes.meshName", map[string]any{"node": word, "meshName": to, "confirm": confirm}, &answer)
			return answer, err
		}
		err := r.json("POST", "/api/v2/nodes/"+url.PathEscape(fingerprint)+"/mesh-name", map[string]any{"meshName": to, "confirm": confirm}, &answer)
		return answer, err
	}
	yes := a.flags["--yes"]
	answer, err := ask(yes)
	if err != nil {
		return err
	}
	var rename meshRename
	if err := json.Unmarshal(answer, &rename); err != nil {
		return fmt.Errorf("the rename answer is not an object: %w", err)
	}
	if !a.flags["--json"] {
		printRename(env.Stdout, rename)
	}
	if !yes {
		if !isTerminal(env.Stdin) {
			if a.flags["--json"] {
				_ = printCompact(env.Stdout, answer)
			}
			return cli.Exit("Not renamed: run again with --yes to confirm", 1)
		}
		reply, err := terminalPrompt("Rename? [y/N] ", false)
		if err != nil {
			return err
		}
		if reply != "y" && reply != "Y" && !strings.EqualFold(reply, "yes") {
			return cli.Exit("Not renamed", 1)
		}
		if answer, err = ask(true); err != nil {
			return err
		}
		if err := json.Unmarshal(answer, &rename); err != nil {
			return fmt.Errorf("the rename answer is not an object: %w", err)
		}
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	_, err = fmt.Fprintf(env.Stdout, "Renamed %s to %s\n", rename.From, rename.To)
	return err
}

// printRename prints what a rename changes: the names, each device id,
// and the live leases on them.
func printRename(w io.Writer, p meshRename) {
	fmt.Fprintf(w, "%s → %s\n", p.From, p.To)
	if !p.DevicesListed {
		fmt.Fprintf(w, "  The devices of %s could not be listed: it is not linked, or the master's engine is not running.\n", p.From)
	} else if len(p.Devices) == 0 {
		fmt.Fprintf(w, "  No device ids change.\n")
	}
	for _, d := range p.Devices {
		fmt.Fprintf(w, "  %s → %s\n", d.From, d.To)
	}
	fmt.Fprintf(w, "Live leases on them: %d (their holders must use the new ids)\n", p.Leases)
}
