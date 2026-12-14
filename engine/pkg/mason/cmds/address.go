package cmds

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"text/tabwriter"

	"github.com/urfave/cli/v2"
)

const addressUsage = `mason address list [--available] [--label <label>] [--json]
   mason address candidates [--account <id>] [--json]
   mason address import <name>... [--account <id>] [--json]
   mason address label <name> [<label>...] [--json]
   mason address remove <name>
   mason address spend [--month YYYY-MM] [--json]
   (each with --target <name>, or --url <origin> with --key-file)`

// addressLine is the one-line usage a usage error prints.
const addressLine = "mason address list [--available] [--label <label>] | candidates [--account <id>] | import <name>... [--account <id>] | label <name> [<label>...] | remove <name> | spend [--month YYYY-MM]"

// addressesPath is the address pool's route (src/shared/api/addresses.ts).
const addressesPath = "/api/v2/addresses"

func addressCommand(version string) *cli.Command {
	return command("address", "Manage a master's pool of DNS/IP address pairs for test machines", addressUsage+`

An address pair is a DNS name with a DigitalOcean reserved IP or a Proxmox
host's public address, whose A record is in one of the DigitalOcean
account's domains. The master keeps a pool of them, which test machines are
given; nobody types a pair in. A host pair's machine is made on its host
with that address, which it keeps until it is destroyed, and costs nothing.
list shows each pair's name, IP, account, region, host (a host pair's
node) and state (free, pending, assigned, outside, invalid), the machine
holding it and its labels;
--available shows only the free ones, --label <label> only the pairs
carrying that label. label replaces a pair's labels with the ones given
(none clears them), in any state: up to 10, each 1 to 60 lower-case
letters, digits, colons, hyphens or underscores. A machine asks for a free
pair carrying a label with mason machine create --address-pair-label.
candidates lists the A records the account has now on its reserved IPs or
on a Proxmox host's public addresses, with the host (--account names the
DigitalOcean account when there is more than one), import adds the named
candidates to the pool (all or none), and remove takes a pair no machine
holds out of it. Mason never creates, changes or deletes a reserved IP or
a host's address; it rewrites a pool pair's own A record when it drifts.
spend shows each reserved IP pair's hours in a month (this one by default,
UTC) by where it was, and what its unassigned hours cost: $5 a month at
most, reported but not counted against the cloud budget. list and spend
need testMachines.lease; candidates, import, label and remove need
testMachines.manage.
Over HTTPS only (--target, else MASON_TARGET, else the builds default): a
control socket is refused.`, func(c *cli.Context, argv []string) error {
		return address(envOf(c, version), argv)
	})
}

// addressHost is the Proxmox host whose public address a pair is.
type addressHost struct {
	Fingerprint string `json:"fingerprint"`
	Name        string `json:"name"`
}

// hostName is a HOST cell: a host pair's node, or "-" for a reserved IP.
func hostName(h *addressHost) string {
	if h == nil {
		return "-"
	}
	return orDash(h.Name)
}

// addressPair is one pool pair as the listing answers it.
type addressPair struct {
	Name    string       `json:"name"`
	IP      string       `json:"ip"`
	Account string       `json:"account"`
	Region  string       `json:"region"`
	Host    *addressHost `json:"host"`
	State   string       `json:"state"`
	Machine string       `json:"machine"`
	// PoolMachine names a pool machine whose lease holds a host pair's
	// address, as "<pool> · <id>"; Machine is then empty.
	PoolMachine string   `json:"poolMachine"`
	Reason      string   `json:"reason"`
	Labels      []string `json:"labels"`
}

// holderOf names the machine a pair is on: a test machine, else a pool
// machine.
func holderOf(p addressPair) string {
	if p.Machine != "" {
		return p.Machine
	}
	return p.PoolMachine
}

// addressPairs is the listing's answer, and an import's.
type addressPairs struct {
	Pairs []addressPair `json:"pairs"`
}

// addressCandidates is the candidates route's answer.
type addressCandidates struct {
	Account    string `json:"account"`
	Candidates []struct {
		Name   string       `json:"name"`
		IP     string       `json:"ip"`
		Region string       `json:"region"`
		Domain string       `json:"domain"`
		InPool bool         `json:"inPool"`
		Held   string       `json:"held"`
		Host   *addressHost `json:"host"`
	} `json:"candidates"`
	Skipped []struct {
		Name   string `json:"name"`
		Reason string `json:"reason"`
	} `json:"skipped"`
}

// addressRemote resolves an address command's endpoint: HTTPS only.
func addressRemote(env Env, a *args) (*remote, error) {
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	if !ep.HTTPS() {
		return nil, usagef("mason address needs an HTTPS target: address pairs are the master's. Use --target, or sign in with mason login.")
	}
	return open(env, ep)
}

func address(env Env, argv []string) error {
	if len(argv) == 0 {
		return addressUsageError()
	}
	action, rest := argv[0], argv[1:]
	switch action {
	case "list":
		a, err := parseArgs(rest, valued("--label"), []string{"--available", "--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 0 {
			return addressList(env, a)
		}
	case "candidates":
		a, err := parseArgs(rest, valued("--account"), []string{"--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 0 {
			return addressCandidatesCommand(env, a)
		}
	case "import":
		a, err := parseArgs(rest, valued("--account"), []string{"--json"})
		if err != nil {
			return err
		}
		if len(a.positional) > 0 {
			return addressImport(env, a)
		}
	case "label":
		a, err := parseArgs(rest, valued(), []string{"--json"})
		if err != nil {
			return err
		}
		if len(a.positional) > 0 {
			return addressLabel(env, a)
		}
	case "remove":
		a, err := parseArgs(rest, valued(), nil)
		if err != nil {
			return err
		}
		if len(a.positional) == 1 {
			return addressRemove(env, a)
		}
	case "spend":
		a, err := parseArgs(rest, valued("--month"), []string{"--json"})
		if err != nil {
			return err
		}
		if len(a.positional) == 0 {
			return addressSpend(env, a)
		}
	}
	return addressUsageError()
}

func addressUsageError() error {
	return usagef("usage: %s (see `mason address --help`)", addressLine)
}

// orDash is a table cell: the text, or "-".
func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

// addressList is mason address list.
func addressList(env Env, a *args) error {
	label, err := a.single("--label")
	if err != nil {
		return err
	}
	r, err := addressRemote(env, a)
	if err != nil {
		return err
	}
	query := url.Values{}
	if a.flags["--available"] {
		query.Set("available", "1")
	}
	if label != "" {
		query.Set("label", label)
	}
	path := addressesPath
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	var answer raw
	if err := r.json("GET", path, nil, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var list addressPairs
	if err := json.Unmarshal(answer, &list); err != nil {
		return fmt.Errorf("the address pairs answer is not the JSON expected: %w", err)
	}
	if len(list.Pairs) == 0 {
		none := "No address pairs"
		if a.flags["--available"] {
			none = "No free address pairs"
		}
		if label != "" {
			none += " labelled " + label
		}
		_, err := fmt.Fprintln(env.Stdout, none)
		return err
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "NAME\tIP\tACCOUNT\tREGION\tHOST\tSTATE\tMACHINE\tLABELS\tREASON")
	for _, p := range list.Pairs {
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", p.Name, p.IP, p.Account, p.Region, hostName(p.Host), p.State, orDash(holderOf(p)), orDash(strings.Join(p.Labels, ",")), orDash(p.Reason))
	}
	return w.Flush()
}

// addressLabel is mason address label: the pair's labels become the ones given.
func addressLabel(env Env, a *args) error {
	r, err := addressRemote(env, a)
	if err != nil {
		return err
	}
	name, labels := a.positional[0], a.positional[1:]
	if labels == nil {
		labels = []string{}
	}
	var answer raw
	if err := r.json("PUT", addressesPath+"/"+url.PathEscape(name)+"/labels", map[string]any{"labels": labels}, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var pair addressPair
	if err := json.Unmarshal(answer, &pair); err != nil {
		return fmt.Errorf("the address pair answer is not the JSON expected: %w", err)
	}
	if len(pair.Labels) == 0 {
		_, err = fmt.Fprintf(env.Stdout, "%s has no labels\n", pair.Name)
		return err
	}
	_, err = fmt.Fprintf(env.Stdout, "%s is labelled %s\n", pair.Name, strings.Join(pair.Labels, ", "))
	return err
}

// addressCandidatesCommand is mason address candidates.
func addressCandidatesCommand(env Env, a *args) error {
	account, err := a.single("--account")
	if err != nil {
		return err
	}
	r, err := addressRemote(env, a)
	if err != nil {
		return err
	}
	path := addressesPath + "/candidates"
	if account != "" {
		path += "?" + url.Values{"account": {account}}.Encode()
	}
	var answer raw
	if err := r.json("GET", path, nil, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var c addressCandidates
	if err := json.Unmarshal(answer, &c); err != nil {
		return fmt.Errorf("the candidates answer is not the JSON expected: %w", err)
	}
	if len(c.Candidates) == 0 {
		fmt.Fprintf(env.Stdout, "No candidates in %s\n", c.Account)
	} else {
		w := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
		fmt.Fprintln(w, "NAME\tIP\tREGION\tHOST\tDOMAIN\tIN POOL\tHELD")
		for _, p := range c.Candidates {
			pool := "no"
			if p.InPool {
				pool = "yes"
			}
			fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n", p.Name, p.IP, p.Region, hostName(p.Host), p.Domain, pool, p.Held)
		}
		if err := w.Flush(); err != nil {
			return err
		}
	}
	for _, s := range c.Skipped {
		if _, err := fmt.Fprintf(env.Stdout, "Skipped %s: %s\n", s.Name, s.Reason); err != nil {
			return err
		}
	}
	return nil
}

// addressImport is mason address import.
func addressImport(env Env, a *args) error {
	account, err := a.single("--account")
	if err != nil {
		return err
	}
	r, err := addressRemote(env, a)
	if err != nil {
		return err
	}
	body := map[string]any{"names": a.positional}
	if account != "" {
		body["account"] = account
	}
	var answer raw
	if err := r.json("POST", addressesPath, body, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var list addressPairs
	if err := json.Unmarshal(answer, &list); err != nil {
		return fmt.Errorf("the address pairs answer is not the JSON expected: %w", err)
	}
	for _, name := range a.positional {
		for _, p := range list.Pairs {
			if p.Name == name {
				if _, err := fmt.Fprintf(env.Stdout, "Added %s (%s, %s)\n", p.Name, p.IP, p.Region); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// addressRemove is mason address remove.
func addressRemove(env Env, a *args) error {
	r, err := addressRemote(env, a)
	if err != nil {
		return err
	}
	name := a.positional[0]
	var answer struct {
		Removed string `json:"removed"`
	}
	if err := r.json("DELETE", addressesPath+"/"+url.PathEscape(name), nil, &answer); err != nil {
		return err
	}
	_, err = fmt.Fprintf(env.Stdout, "Removed %s\n", strings.TrimSpace(answer.Removed))
	return err
}

// addressSpend is mason address spend.
func addressSpend(env Env, a *args) error {
	month, err := a.single("--month")
	if err != nil {
		return err
	}
	r, err := addressRemote(env, a)
	if err != nil {
		return err
	}
	path := addressesPath + "/spend"
	if month != "" {
		path += "?" + url.Values{"month": {month}}.Encode()
	}
	var answer raw
	if err := r.json("GET", path, nil, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	var spend struct {
		Month string `json:"month"`
		Pairs []struct {
			Name            string  `json:"name"`
			IP              string  `json:"ip"`
			Account         string  `json:"account"`
			UnassignedHours float64 `json:"unassignedHours"`
			AssignedHours   float64 `json:"assignedHours"`
			OutsideHours    float64 `json:"outsideHours"`
			GoneHours       float64 `json:"goneHours"`
			Dollars         float64 `json:"dollars"`
		} `json:"pairs"`
		Total float64 `json:"total"`
	}
	if err := json.Unmarshal(answer, &spend); err != nil {
		return fmt.Errorf("the address spend answer is not the JSON expected: %w", err)
	}
	if len(spend.Pairs) == 0 {
		_, err := fmt.Fprintf(env.Stdout, "No DigitalOcean address pairs in %s\n", spend.Month)
		return err
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "NAME\tIP\tACCOUNT\tUNASSIGNED\tASSIGNED\tOUTSIDE\tGONE\tDOLLARS")
	for _, p := range spend.Pairs {
		fmt.Fprintf(w, "%s\t%s\t%s\t%.2fh\t%.2fh\t%.2fh\t%.2fh\t$%.4f\n", p.Name, p.IP, p.Account, p.UnassignedHours, p.AssignedHours, p.OutsideHours, p.GoneHours, p.Dollars)
	}
	if err := w.Flush(); err != nil {
		return err
	}
	_, err = fmt.Fprintf(env.Stdout, "Total for %s: $%.4f (not counted against the cloud budget)\n", spend.Month, spend.Total)
	return err
}
