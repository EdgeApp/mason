package cmds

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/urfave/cli/v2"
)

const cloudUsage = `mason cloud accounts list [--json] | add --provider <digitalocean|nomac> --name <n> [--id <id>] --key-stdin | check <id> | remove <id>
   mason cloud accounts add --provider aws --name <n> [--id <id>] --access-key-id <id> [--region <r>] [--project <name|arn>] --key-stdin
   mason cloud hosts list [--json] | add --file <json> | reconcile <name> | remove <name>
   mason cloud nodes list [--json] | add --file <json> | reconcile <name> | remove <name>
   mason cloud devicefarm [--json] | set --account <id>|--off
   mason cloud devicefarm limits <account id> [--max-devices N] [--idle-release-minutes N] [--session-minutes N]
      [--price-per-minute X] [--monthly-budget X|--no-monthly-budget] [--clear]
   (each with --target <name> or --data <dir>)`

// cloudLine is the one-line usage a usage error prints.
const cloudLine = "mason cloud accounts list [--json] | add … --key-stdin | check <id> | remove <id>, mason cloud hosts|nodes list [--json] | add --file <json> | reconcile <name> | remove <name>, or mason cloud devicefarm [--json] | set --account <id>|--off | limits <account id> …"

func cloudCommand(version string) *cli.Command {
	return command("cloud", "Manage a master's cloud accounts, cloud hosts, permanent cloud nodes and Device Farm", cloudUsage+`

Over HTTPS (--target, else the default) or a local master's control
socket (--data). accounts add reads the account's key from stdin and
never prints it, and takes no key on the command line; an AWS account's
key is its secret access key. accounts check exits 1 unless the provider
accepts the key; hosts and nodes reconcile exit 1 when the machine is in
error. remove destroys the machine. devicefarm shows the AWS account that
serves Device Farm, each AWS account's limits and spend this month, and
the master's engine; set chooses the account (--off stops Device Farm),
and limits changes one account's (--clear: back to the defaults).`, func(c *cli.Context, argv []string) error {
		return cloud(envOf(c, version), argv)
	})
}

func cloudUsageError() error { return usagef("usage: %s (see `mason cloud --help`)", cloudLine) }

func cloud(env Env, argv []string) error {
	var group, action string
	if len(argv) > 0 {
		group = argv[0]
	}
	if len(argv) > 1 {
		action = argv[1]
	}
	rest := []string{}
	if len(argv) > 2 {
		rest = argv[2:]
	}
	// `mason cloud devicefarm` shows; its flags may follow at once.
	if group == "devicefarm" && strings.HasPrefix(action, "--") {
		action, rest = "", argv[1:]
	}
	if group == "accounts" && slices.Contains(rest, "--key") {
		return usagef("--key is not taken: a secret never goes on a command line; pipe it to --key-stdin")
	}
	a, err := parseArgs(rest, valued("--provider", "--name", "--id", "--file", "--access-key-id", "--region", "--project",
		"--account", "--max-devices", "--idle-release-minutes", "--session-minutes", "--price-per-minute", "--monthly-budget"),
		[]string{"--json", "--key-stdin", "--off", "--clear", "--no-monthly-budget"})
	if err != nil {
		return err
	}
	switch group {
	case "devicefarm":
		return deviceFarm(env, action, a)
	case "hosts", "nodes":
		return cloudHosts(env, group, action, a)
	case "accounts":
		return cloudAccounts(env, action, a)
	}
	return cloudUsageError()
}

// accountAnswer is the part of a cloud account both transports answer
// that the commands print.
type accountAnswer struct {
	ID, Provider, Name        raw
	AccessKeyID               raw `json:"accessKeyId"`
	Region, DeviceFarmProject raw
	MostMacs, Check           raw
}

// describeAccount is lib/cli.js's line for an account and its last check.
func describeAccount(account accountAnswer) (string, error) {
	state := "not checked"
	if !nullish(account.Check) {
		var check struct{ State, Message, Digitalocean, Nomac, Aws raw }
		if err := json.Unmarshal(account.Check, &check); err != nil {
			return "", fmt.Errorf("the account's check is not an object: %w", err)
		}
		switch {
		case !isString(check.State, "ok"):
			state = text(check.State) + ": " + textOr(check.Message, "")
		case !nullish(check.Digitalocean):
			var do struct{ Email, DropletLimit raw }
			_ = json.Unmarshal(check.Digitalocean, &do)
			state = fmt.Sprintf("ok: %s, %s droplets", text(do.Email), text(do.DropletLimit))
		case !nullish(check.Aws):
			var aws struct {
				TrialMinutes *struct{ Total, Remaining raw }
				Project      *struct {
					Name    raw
					Missing bool
				}
			}
			if json.Unmarshal(check.Aws, &aws) != nil || aws.Project == nil {
				return "", fmt.Errorf("the account's check has no Device Farm project: %s", check.Aws)
			}
			state = "ok: "
			if aws.TrialMinutes != nil {
				state += fmt.Sprintf("%s of %s trial minutes left, ", text(aws.TrialMinutes.Remaining), text(aws.TrialMinutes.Total))
			}
			state += "project " + text(aws.Project.Name)
			if aws.Project.Missing {
				state += " (made on first use)"
			}
		default:
			var nomac struct {
				Credit      *float64
				Concurrency raw
			}
			if json.Unmarshal(check.Nomac, &nomac) != nil || nomac.Credit == nil {
				return "", fmt.Errorf("the account's check has no credit: %s", check.Nomac)
			}
			state = fmt.Sprintf("ok: $%s credit", toFixed(*nomac.Credit, 2))
			// 0 is a NoMac that did not say.
			var most float64
			if nullish(account.MostMacs) && json.Unmarshal(nomac.Concurrency, &most) == nil && most >= 1 {
				state += fmt.Sprintf(", %s at a time", text(nomac.Concurrency))
			}
		}
	}
	// The limit last read, as the Cloud page shows it, whatever the check says.
	if !nullish(account.MostMacs) {
		state += fmt.Sprintf(", %s at a time", text(account.MostMacs))
	}
	if isString(account.Provider, "aws") {
		// The access key id's last four characters, as the Cloud page shows it.
		id := text(account.AccessKeyID)
		if len(id) > 4 {
			id = id[len(id)-4:]
		}
		return fmt.Sprintf("%s  %s  %s  key …%s, region %s, project %s  %s", text(account.ID), text(account.Provider), text(account.Name),
			id, text(account.Region), text(account.DeviceFarmProject), state), nil
	}
	return fmt.Sprintf("%s  %s  %s  %s", text(account.ID), text(account.Provider), text(account.Name), state), nil
}

func cloudAccounts(env Env, action string, a *args) error {
	switch {
	case action == "list" && len(a.positional) == 0:
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("cloud.accounts.list", nil, "GET", "/api/v2/cloud/accounts", nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var list []accountAnswer
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the cloud accounts answer is not a list: %w", err)
		}
		for _, account := range list {
			line, err := describeAccount(account)
			if err != nil {
				return err
			}
			fmt.Fprintln(env.Stdout, line)
		}
		return nil
	case action == "add" && len(a.positional) == 0:
		v, err := a.singles("--provider", "--name", "--id", "--access-key-id", "--region", "--project")
		if err != nil {
			return err
		}
		provider, name, id := v[0], v[1], v[2]
		if provider == "" || name == "" || !a.flags["--key-stdin"] {
			return usagef("usage: mason cloud accounts add --provider <digitalocean|nomac|aws> --name <n> [--id <id>] --key-stdin")
		}
		aws := map[string]string{"accessKeyId": v[3], "region": v[4], "deviceFarmProject": v[5]}
		if provider == "aws" && v[3] == "" {
			return usagef("usage: mason cloud accounts add --provider aws --name <n> [--id <id>] --access-key-id <id> [--region <r>] [--project <name|arn>] --key-stdin")
		}
		if provider != "aws" && v[3]+v[4]+v[5] != "" {
			return usagef("--access-key-id, --region and --project are for --provider aws")
		}
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		key, err := readKey(env.Stdin)
		if err != nil {
			return err
		}
		body := map[string]string{"provider": provider, "name": name, "key": key}
		if _, given := a.values["--id"]; given {
			body["id"] = id
		}
		for field, value := range aws {
			if value != "" {
				body[field] = value
			}
		}
		var account accountAnswer
		if err := r.call("cloud.accounts.add", body, "POST", "/api/v2/cloud/accounts", body, &account); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Added cloud account %s\n", text(account.ID))
		return err
	case action == "check" && len(a.positional) == 1:
		id := a.positional[0]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var account accountAnswer
		if err := r.call("cloud.accounts.check", map[string]string{"id": id}, "POST", "/api/v2/cloud/accounts/"+url.PathEscape(id)+"/check", nil, &account); err != nil {
			return err
		}
		line, err := describeAccount(account)
		if err != nil {
			return err
		}
		fmt.Fprintln(env.Stdout, line)
		var check struct{ State raw }
		_ = json.Unmarshal(account.Check, &check)
		if !isString(check.State, "ok") {
			return cli.Exit("", 1)
		}
		return nil
	case action == "remove" && len(a.positional) == 1:
		id := a.positional[0]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		if err := r.call("cloud.accounts.remove", map[string]string{"id": id}, "DELETE", "/api/v2/cloud/accounts/"+url.PathEscape(id), nil, nil); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Removed cloud account %s\n", id)
		return err
	}
	return cloudUsageError()
}

// readKey reads a key from stdin, trimmed, as lib/cli.js's readStdin.
func readKey(stdin io.Reader) (string, error) {
	if stdin == nil {
		return "", nil
	}
	data, err := io.ReadAll(stdin)
	if err != nil {
		return "", fmt.Errorf("reading the key from stdin: %w", err)
	}
	return strings.TrimSpace(string(data)), nil
}

// hostAnswer is the part of a cloud host or node both transports answer
// that the commands print.
type hostAnswer struct{ Name, State, Region, Size, Address, Error raw }

func describeHost(h hostAnswer) string {
	line := fmt.Sprintf("%s  %s  %s %s  %s", text(h.Name), text(h.State), text(h.Region), text(h.Size), textOr(h.Address, "-"))
	if !nullish(h.Error) {
		line += "  " + text(h.Error)
	}
	return line
}

// cloudHosts is `mason cloud hosts|nodes …`: the hosts and permanent
// nodes the master makes on a cloud provider.
func cloudHosts(env Env, group, action string, a *args) error {
	word := strings.TrimSuffix(group, "s")
	base := "/api/v2/cloud/" + group
	switch {
	case action == "list" && len(a.positional) == 0:
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("cloud."+group+".list", nil, "GET", base, nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var list []hostAnswer
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the cloud %s answer is not a list: %w", group, err)
		}
		for _, h := range list {
			fmt.Fprintln(env.Stdout, describeHost(h))
		}
		return nil
	case action == "add" && len(a.positional) == 0:
		file, err := a.single("--file")
		if err != nil {
			return err
		}
		if file == "" {
			break
		}
		value, err := readJSON(file)
		if err != nil {
			return err
		}
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var h hostAnswer
		if err := r.call("cloud."+group+".add", map[string]raw{"value": value}, "POST", base, value, &h); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Making %s %s: %s\n", word, text(h.Name), describeHost(h))
		return err
	case action == "reconcile" && len(a.positional) == 1:
		name := a.positional[0]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("cloud."+group+".reconcile", map[string]string{"name": name}, "POST", base+"/"+url.PathEscape(name)+"/reconcile", nil, &answer); err != nil {
			return err
		}
		return printHostResult(env, word, name, answer)
	case action == "remove" && len(a.positional) == 1:
		name := a.positional[0]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		// The API destroys a machine only when the body names it again.
		if err := r.call("cloud."+group+".remove", map[string]string{"name": name}, "DELETE", base+"/"+url.PathEscape(name), map[string]string{"confirm": name}, nil); err != nil {
			return err
		}
		return printHostResult(env, word, name, answer)
	}
	return cloudUsageError()
}

// printHostResult is lib/cli.js's answer to reconcile and remove: the
// machine's line, or that it was removed; exit 1 for a machine in error.
func printHostResult(env Env, word, name string, answer raw) error {
	if nullish(answer) {
		_, err := fmt.Fprintf(env.Stdout, "Removed %s %s\n", word, name)
		return err
	}
	var h hostAnswer
	if err := json.Unmarshal(answer, &h); err != nil {
		return fmt.Errorf("the cloud %s answer is not an object: %w", word, err)
	}
	fmt.Fprintln(env.Stdout, describeHost(h))
	if isString(h.State, "error") {
		return cli.Exit("", 1)
	}
	return nil
}

// deviceFarmUsage is `mason cloud devicefarm`'s usage line.
const deviceFarmUsage = "usage: mason cloud devicefarm [--json] | set --account <id>|--off | limits <account id> [--max-devices N] [--idle-release-minutes N] [--session-minutes N] [--price-per-minute X] [--monthly-budget X|--no-monthly-budget] [--clear]"

// deviceFarmPath is GET and PUT /api/v2/settings/cloud/deviceFarm.
const deviceFarmPath = "/api/v2/settings/cloud/deviceFarm"

// deviceFarmLimitFlags are limits' number flags, by the field each sets.
var deviceFarmLimitFlags = []struct {
	flag, field string
	whole       bool
}{
	{"--max-devices", "maxDevices", true},
	{"--idle-release-minutes", "idleReleaseMinutes", true},
	{"--session-minutes", "sessionMinutes", true},
	{"--price-per-minute", "pricePerMinute", false},
	{"--monthly-budget", "monthlyBudget", false},
}

// deviceFarm is `mason cloud devicefarm`: show, set and limits.
func deviceFarm(env Env, action string, a *args) error {
	var change map[string]any
	switch {
	case action == "" && len(a.positional) == 0:
		if a.flags["--off"] || a.flags["--clear"] || a.flags["--no-monthly-budget"] || len(a.values["--account"]) > 0 {
			return usagef("%s", deviceFarmUsage)
		}
		for _, f := range deviceFarmLimitFlags {
			if len(a.values[f.flag]) > 0 {
				return usagef("%s", deviceFarmUsage)
			}
		}
	case action == "set" && len(a.positional) == 0:
		account, err := a.single("--account")
		if err != nil {
			return err
		}
		if (account == "") == !a.flags["--off"] {
			return usagef("usage: mason cloud devicefarm set --account <id>|--off")
		}
		if a.flags["--off"] {
			change = map[string]any{"account": nil}
		} else {
			change = map[string]any{"account": account}
		}
	case action == "limits" && len(a.positional) == 1:
		id := a.positional[0]
		entry := map[string]any{}
		for _, f := range deviceFarmLimitFlags {
			v, err := a.single(f.flag)
			if err != nil {
				return err
			}
			if v == "" {
				continue
			}
			var n any
			if f.whole {
				var i int
				if _, err := fmt.Sscanf(v, "%d", &i); err != nil || fmt.Sprint(i) != v {
					return usagef("%s is a whole number", f.flag)
				}
				n = i
			} else {
				// ParseFloat takes the whole value: "1,000" or "0.17usd" is
				// refused rather than read as 1 or 0.17.
				x, err := strconv.ParseFloat(v, 64)
				if err != nil || math.IsNaN(x) || math.IsInf(x, 0) {
					return usagef("%s is a number", f.flag)
				}
				n = x
			}
			entry[f.field] = n
		}
		if a.flags["--no-monthly-budget"] {
			if _, given := entry["monthlyBudget"]; given {
				return usagef("--monthly-budget and --no-monthly-budget exclude each other")
			}
			entry["monthlyBudget"] = nil
		}
		switch {
		case a.flags["--clear"] && len(entry) > 0:
			return usagef("--clear takes no other limit: it puts the account back on the defaults")
		case a.flags["--clear"]:
			change = map[string]any{"limits": map[string]any{id: nil}}
		case len(entry) == 0:
			return usagef("usage: mason cloud devicefarm limits <account id> [--max-devices N] [--idle-release-minutes N] [--session-minutes N] [--price-per-minute X] [--monthly-budget X|--no-monthly-budget] [--clear]")
		default:
			change = map[string]any{"limits": map[string]any{id: entry}}
		}
	default:
		return usagef("%s", deviceFarmUsage)
	}
	r, err := connect(env, a)
	if err != nil {
		return err
	}
	var answer raw
	if change == nil {
		err = r.call("cloud.deviceFarm.get", nil, "GET", deviceFarmPath, nil, &answer)
	} else {
		err = r.call("cloud.deviceFarm.set", map[string]any{"value": change}, "PUT", deviceFarmPath, change, &answer)
	}
	if err != nil {
		return err
	}
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	return printDeviceFarm(env.Stdout, answer)
}

// deviceFarmMonth is one account's, or every account's, month.
type deviceFarmMonth struct {
	Dollars, Minutes  float64
	Sessions, Running int
}

func (m deviceFarmMonth) String() string {
	s := fmt.Sprintf("$%s, %s min, %d session", toFixed(m.Dollars, 2), toFixed(m.Minutes, 1), m.Sessions)
	if m.Sessions != 1 {
		s += "s"
	}
	if m.Running > 0 {
		s += fmt.Sprintf(", %d running", m.Running)
	}
	return s
}

// printDeviceFarm writes the Device Farm view: the active account, the
// master's engine, each AWS account's limits and month, and the total.
func printDeviceFarm(w io.Writer, answer raw) error {
	var view struct {
		Setting  struct{ Account *string }
		Accounts []struct {
			ID, Name         string
			Active, Defaults bool
			Limits           struct {
				MaxDevices, IdleReleaseMinutes, SessionMinutes int
				PricePerMinute                                 float64
				MonthlyBudget                                  *float64
			}
			Month deviceFarmMonth
		}
		Engine struct {
			Error      *string
			Configured bool
			MaxDevices int
			Held       int
			Budget     *struct {
				Open   bool
				Reason string
			}
		}
		Month deviceFarmMonth
	}
	if err := json.Unmarshal(answer, &view); err != nil {
		return fmt.Errorf("the Device Farm answer is not an object: %w", err)
	}
	if view.Setting.Account == nil {
		fmt.Fprintln(w, "Device Farm: off")
	} else {
		fmt.Fprintf(w, "Device Farm: account %s\n", *view.Setting.Account)
	}
	switch e := view.Engine; {
	case e.Error != nil:
		fmt.Fprintf(w, "Engine: %s\n", *e.Error)
	case !e.Configured:
		fmt.Fprintln(w, "Engine: not set up on the master's engine")
	default:
		fmt.Fprintf(w, "Engine: Running on the master's engine, %d of %d held\n", e.Held, e.MaxDevices)
		if e.Budget != nil && !e.Budget.Open {
			fmt.Fprintf(w, "Budget: closed: %s\n", e.Budget.Reason)
		} else {
			fmt.Fprintln(w, "Budget: open")
		}
	}
	for _, acc := range view.Accounts {
		state := ""
		if acc.Active {
			state = "  active"
		}
		if acc.Defaults {
			state += "  defaults"
		}
		l := acc.Limits
		capText, month := "no monthly cap", acc.Month.String()
		if l.MonthlyBudget != nil {
			capText = "cap $" + toFixed(*l.MonthlyBudget, 2)
			month += " of $" + toFixed(*l.MonthlyBudget, 2)
		}
		fmt.Fprintf(w, "%s  %s%s  max %d devices, idle release %d min, sessions %d min, $%s/min, %s  this month: %s\n",
			acc.ID, acc.Name, state, l.MaxDevices, l.IdleReleaseMinutes, l.SessionMinutes, toFixed(l.PricePerMinute, 2), capText, month)
	}
	_, err := fmt.Fprintf(w, "This month: %s\n", view.Month.String())
	return err
}
