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

const clusterUsage = `mason cluster check [--json] [--data <dir>]`

// now is the clock cluster check measures an inventory's age by; tests
// set it.
var now = time.Now

func clusterCommand(version string) *cli.Command {
	return command("cluster", "Check every node of a cluster: links, versions, inventory, host cache, quarantines", clusterUsage+`

check asks the master for every node's state: linked or not, its Mason
version against the master's, a worker's last inventory and quarantine,
and the host's cache lag, outbox and refused messages. It exits 1 unless
all is green. It runs on the master, over its control socket.`, func(c *cli.Context, argv []string) error {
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
	if len(argv) == 0 || argv[0] != "check" {
		return usagef("usage: %s (see `mason cluster --help`)", clusterUsage)
	}
	a, err := parseArgs(argv[1:], valued(), []string{"--json"})
	if err != nil {
		return err
	}
	if len(a.positional) != 0 {
		return usagef("usage: %s (see `mason cluster --help`)", clusterUsage)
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
