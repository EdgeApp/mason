package cmds

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/urfave/cli/v2"
)

const clusterUsage = `mason cluster check [--json] [--data <dir>]
   mason cluster mesh [--json] [--target <name> | --data <dir>]`

// clusterLine is the one-line usage a usage error prints.
const clusterLine = "mason cluster check [--json] [--data <dir>] | mesh [--json]"

// now is the clock cluster check measures an inventory's age by; tests
// set it.
var now = time.Now

func clusterCommand(version string) *cli.Command {
	return command("cluster", "Check every node of a cluster: links, versions, inventory, host cache, quarantines", clusterUsage+`

check asks the master for every node's state: linked or not, its Mason
version against the master's, a worker's last inventory and quarantine,
and the host's cache lag, outbox and refused messages. It exits 1 unless
all is green. It runs on the master, over its control socket.

mesh shows the cluster mesh: the CA (and whether a backup holds it), each
member with its mesh address, Mason version, certificate and link, and
the revoked serials. Over HTTPS (--target, else the default) or a local
master's control socket (--data).`, func(c *cli.Context, argv []string) error {
		return cluster(envOf(c, version), argv)
	})
}

// nodeCheck is one node of the master's cluster.check report.
type nodeCheck struct {
	Name, Role, Linked, Version, Updating, InventoryAt raw
	Cache                                              *struct{ Revision, Lag, Outbox, Refused raw }
	Problems                                           []raw
}

func cluster(env Env, argv []string) error {
	if len(argv) > 0 && argv[0] == "mesh" {
		return clusterMesh(env, argv[1:])
	}
	if len(argv) == 0 || argv[0] != "check" {
		return usagef("usage: %s (see `mason cluster --help`)", clusterLine)
	}
	a, err := parseArgs(argv[1:], valued(), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) != 0 {
		return usagef("usage: %s (see `mason cluster --help`)", clusterLine)
	}
	ctl, err := controlOnly(env, a, "mason cluster check")
	if err != nil {
		return err
	}
	var answer raw
	if err := ctl.Request("cluster.check", nil, &answer); err != nil {
		return err
	}
	var report struct {
		Master struct{ Version, Revision raw }
		Nodes  []nodeCheck
		Green  raw
	}
	if err := json.Unmarshal(answer, &report); err != nil {
		return fmt.Errorf("the cluster check answer is not a report: %w", err)
	}
	if a.flags["--json"] {
		err = printIndented(env.Stdout, answer)
	} else {
		_, err = fmt.Fprintln(env.Stdout, formatCheck(report.Master.Version, report.Master.Revision, report.Nodes, truthy(report.Green), now()))
	}
	if err != nil {
		return err
	}
	if !truthy(report.Green) {
		return cli.Exit("", 1)
	}
	return nil
}

// formatCheck is src/master/clusterCheck.ts's formatCheck.
func formatCheck(version, revision raw, nodes []nodeCheck, green bool, at time.Time) string {
	lines := []string{fmt.Sprintf("Master  Mason %s, revision %s", text(version), text(revision))}
	var updating []string
	quiet := true
	for _, n := range nodes {
		facts := []string{"NOT LINKED"}
		if truthy(n.Linked) {
			facts[0] = "linked"
		}
		if !nullish(n.Version) {
			facts = append(facts, "Mason "+text(n.Version))
		}
		if !nullish(n.Updating) {
			facts = append(facts, "updating to "+text(n.Updating))
			updating = append(updating, text(n.Name))
		}
		if !nullish(n.InventoryAt) {
			facts = append(facts, "inventory "+secondsAgo(n.InventoryAt, at)+"s ago")
		}
		if c := n.Cache; c != nil {
			facts = append(facts, fmt.Sprintf("cache %s (%s behind), outbox %s, refused %s", text(c.Revision), text(c.Lag), text(c.Outbox), text(c.Refused)))
		}
		mark := "✓"
		switch {
		case len(n.Problems) > 0:
			mark, quiet = "✗", false
		case !nullish(n.Updating):
			mark = "…"
		}
		lines = append(lines, fmt.Sprintf("%s %s %s  %s", mark, padEnd(text(n.Role), 6), text(n.Name), strings.Join(facts, " · ")))
		for _, p := range n.Problems {
			lines = append(lines, fmt.Sprintf("    %s %s", text(n.Name), text(p)))
		}
	}
	if len(nodes) == 0 {
		lines = append(lines, "No nodes are paired.")
	}
	switch {
	case green:
		lines = append(lines, "All green.")
	case quiet:
		lines = append(lines, "Updating "+strings.Join(updating, ", ")+" to the master’s release; check again in a few minutes.")
	default:
		lines = append(lines, "Something needs a person.")
	}
	return strings.Join(lines, "\n")
}

// secondsAgo is Math.round((now - at) / 1000) for a time in milliseconds.
func secondsAgo(at raw, now time.Time) string {
	ms, err := strconv.ParseFloat(text(at), 64)
	if err != nil {
		return "NaN"
	}
	return jsNumberText(math.Floor((float64(now.UnixMilli())-ms)/1000 + 0.5))
}

// padEnd is String.prototype.padEnd with spaces: its length is counted
// in UTF-16 code units, as JavaScript's.
func padEnd(s string, n int) string {
	if l := len(utf16.Encode([]rune(s))); l < n {
		return s + strings.Repeat(" ", n-l)
	}
	return s
}

// meshStatus is the part of src/shared/api/mesh.ts's MeshStatus that
// cluster mesh prints.
type meshStatus struct {
	State, Reason raw
	CA            *struct{ Fingerprint, CreatedAt, MasterName, BackedUp raw }
	Members       []struct {
		Name, Role, Addr, Version, Connected, Refused raw
		Certificate                                   *struct{ Serial, NotAfter raw }
	}
	Revoked []struct{ Serial, Name, RevokedAt, NotAfter raw }
}

// clusterMesh is `mason cluster mesh`: GET /api/v2/mesh, or mesh.status
// over the control socket.
func clusterMesh(env Env, argv []string) error {
	a, err := parseArgs(argv, valued(), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) != 0 {
		return usagef("usage: %s (see `mason cluster --help`)", clusterLine)
	}
	r, err := connect(env, a)
	if err != nil {
		return err
	}
	var answer raw
	if err := r.call("mesh.status", nil, "GET", "/api/v2/mesh", nil, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printIndented(env.Stdout, answer)
	}
	var st meshStatus
	if err := json.Unmarshal(answer, &st); err != nil {
		return fmt.Errorf("the mesh answer is not a mesh status: %w", err)
	}
	_, err = fmt.Fprintln(env.Stdout, formatMesh(st))
	return err
}

// formatMesh is cluster mesh's text: the CA, a table of the members, and
// the revoked serials.
func formatMesh(st meshStatus) string {
	var lines []string
	if st.CA == nil {
		lines = append(lines, "CA  none yet")
	} else {
		backed := "backed up"
		if !truthy(st.CA.BackedUp) {
			backed = "not backed up"
		}
		lines = append(lines, fmt.Sprintf("CA  %s  made %s  master %s  %s", text(st.CA.Fingerprint), msTime(st.CA.CreatedAt), text(st.CA.MasterName), backed))
	}
	if !isString(st.State, "ready") {
		state := text(st.State)
		if !nullish(st.Reason) {
			state += ": " + text(st.Reason)
		}
		lines = append(lines, "State  "+state)
	}
	if len(st.Members) == 0 {
		lines = append(lines, "No members.")
	} else {
		rows := [][]string{{"NAME", "ROLE", "ADDRESS", "VERSION", "CERTIFICATE-UNTIL", "CONNECTED"}}
		for _, m := range st.Members {
			addr := textOr(m.Addr, "")
			if addr == "" {
				addr = "-"
			}
			until := "-"
			if m.Certificate != nil {
				until = msTime(m.Certificate.NotAfter)
			}
			connected := "no"
			if truthy(m.Connected) {
				connected = "yes"
			}
			rows = append(rows, []string{text(m.Name), text(m.Role), addr, text(m.Version), until, connected})
		}
		table := columns(rows)
		lines = append(lines, table[0])
		for i, m := range st.Members {
			lines = append(lines, table[i+1])
			if !nullish(m.Refused) {
				lines = append(lines, fmt.Sprintf("    %s refused: %s", text(m.Name), text(m.Refused)))
			}
		}
	}
	if len(st.Revoked) == 0 {
		lines = append(lines, "Revoked: none")
	} else {
		lines = append(lines, "Revoked:")
		for _, r := range st.Revoked {
			lines = append(lines, fmt.Sprintf("  %s  %s  revoked %s  until %s", text(r.Serial), text(r.Name), msTime(r.RevokedAt), msTime(r.NotAfter)))
		}
	}
	return strings.Join(lines, "\n")
}

// columns pads each cell but the last of every row to its column's width,
// two spaces apart.
func columns(rows [][]string) []string {
	var widths []int
	for _, row := range rows {
		for i, cell := range row {
			if i >= len(widths) {
				widths = append(widths, 0)
			}
			widths[i] = max(widths[i], len(utf16.Encode([]rune(cell))))
		}
	}
	out := make([]string, 0, len(rows))
	for _, row := range rows {
		cells := make([]string, len(row))
		for i, cell := range row {
			if i == len(row)-1 {
				cells[i] = cell
			} else {
				cells[i] = padEnd(cell, widths[i])
			}
		}
		out = append(out, strings.Join(cells, "  "))
	}
	return out
}

// msTime is new Date(ms).toISOString() of a time in milliseconds.
func msTime(v raw) string {
	ms, err := strconv.ParseInt(text(v), 10, 64)
	if err != nil {
		return text(v)
	}
	return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
}
