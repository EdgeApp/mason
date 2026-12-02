package cmds

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"

	"github.com/urfave/cli/v2"
)

const cloudUsage = `mason cloud accounts list [--json] | add --provider <digitalocean|nomac> --name <n> [--id <id>] --key-stdin | check <id> | remove <id>
   mason cloud accounts add --provider aws --name <n> [--id <id>] --access-key-id <id> [--region <r>] [--project <name|arn>] --key-stdin
   mason cloud hosts list [--json] | add --file <json> | reconcile <name> | remove <name>
   mason cloud nodes list [--json] | add --file <json> | reconcile <name> | remove <name>
   (each with --target <name> or --data <dir>)`

// cloudLine is the one-line usage a usage error prints.
const cloudLine = "mason cloud accounts list [--json] | add … --key-stdin | check <id> | remove <id>, or mason cloud hosts|nodes list [--json] | add --file <json> | reconcile <name> | remove <name>"

func cloudCommand(version string) *cli.Command {
	return command("cloud", "Manage a master's cloud accounts, cloud hosts and permanent cloud nodes", cloudUsage+`

Over HTTPS (--target, else the default) or a local master's control
socket (--data). accounts add reads the account's key from stdin and
never prints it, and takes no key on the command line; an AWS account's
key is its secret access key. accounts check exits 1 unless the provider
accepts the key; hosts and nodes reconcile exit 1 when the machine is in
error. remove destroys the machine.`, func(c *cli.Context, argv []string) error {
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
	if group == "accounts" && slices.Contains(rest, "--key") {
		return usagef("--key is not taken: a secret never goes on a command line; pipe it to --key-stdin")
	}
	a, err := parseArgs(rest, valued("--provider", "--name", "--id", "--file", "--access-key-id", "--region", "--project"), []string{"--json", "--key-stdin"})
	if err != nil {
		return err
	}
	switch group {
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
	Check                     raw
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
			state = fmt.Sprintf("ok: $%s credit, %s at a time", toFixed(*nomac.Credit, 2), text(nomac.Concurrency))
		}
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
