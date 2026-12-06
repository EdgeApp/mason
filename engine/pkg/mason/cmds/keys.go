package cmds

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"strings"

	"github.com/urfave/cli/v2"
)

const keysUsage = `mason keys create --role <role> [--name <n>] [--project <slug>]… [--branch <glob>]… [--permissions <a,b,…>]… --out <file>
   mason keys list [--json]
   mason keys revoke <id>
   (each with --target <name> or --data <dir>)`

// keysLine is the one-line usage a usage error prints.
const keysLine = "mason keys create --role <role> [--name <n>] [--project <slug>]… [--branch <glob>]… [--permissions <a,b,…>]… --out <file> | list [--json] | revoke <id>"

func keysCommand(version string) *cli.Command {
	return command("keys", "Make, list and revoke a master's API keys", keysUsage+`

Over HTTPS (--target, else the default) or a local master's control
socket (--data). create writes the new key's token to --out, owner-only,
and refuses a file that is already there. --permissions (comma-separated,
repeatable) gives the key a permission list: it may then do only what its
role, the list and its creator's role all allow. list prints a key's list
in brackets after its name.`, func(c *cli.Context, argv []string) error {
		return keys(envOf(c, version), argv)
	})
}

// keyAnswer is the part of a key both transports answer that keys prints.
type keyAnswer struct{ ID, Role, Name, Revoked, Token, Permissions raw }

func keys(env Env, argv []string) error {
	if len(argv) == 0 {
		return usagef("usage: %s (see `mason keys --help`)", keysLine)
	}
	action, rest := argv[0], argv[1:]
	a, err := parseArgs(rest, valued("--role", "--name", "--project", "--branch", "--out", "--permissions"), []string{"--json"})
	if err != nil {
		return err
	}
	switch {
	case action == "create":
		v, err := a.singles("--out", "--role", "--name")
		if err != nil {
			return err
		}
		out, role, name := v[0], v[1], v[2]
		if out == "" || role == "" || len(a.positional) != 0 {
			return usagef("usage: mason keys create --role <role> --out <file>")
		}
		if _, err := os.Lstat(out); err == nil {
			return fmt.Errorf("%s already exists", out)
		}
		permissions, err := permissionList(a.values["--permissions"])
		if err != nil {
			return err
		}
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		body := map[string]any{"role": role, "projects": orEmpty(a.values["--project"]), "branches": orEmpty(a.values["--branch"])}
		if name != "" {
			body["name"] = name
		}
		if permissions != nil {
			body["permissions"] = permissions
		}
		var key keyAnswer
		if err := r.call("keys.create", body, "POST", "/api/v2/keys", body, &key); err != nil {
			return err
		}
		var token string
		if json.Unmarshal(key.Token, &token) != nil || token == "" {
			return errors.New("the node answered no token for the new key")
		}
		if err := writeNew(out, []byte(token+"\n")); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Created %s key %s (%s); the token is in %s\n", text(key.Role), text(key.ID), text(key.Name), out)
		return err
	case action == "list" && len(a.positional) == 0:
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		var answer raw
		if err := r.call("keys.list", nil, "GET", "/api/v2/keys", nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var list []keyAnswer
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the keys answer is not a list: %w", err)
		}
		for _, k := range list {
			revoked := ""
			if truthy(k.Revoked) {
				revoked = "  revoked"
			}
			fmt.Fprintf(env.Stdout, "%s  %s  %s%s%s\n", text(k.ID), text(k.Role), text(k.Name), listed(k.Permissions), revoked)
		}
		return nil
	case action == "revoke" && len(a.positional) == 1:
		id := a.positional[0]
		r, err := connect(env, a)
		if err != nil {
			return err
		}
		if err := r.call("keys.revoke", map[string]string{"id": id}, "DELETE", "/api/v2/keys/"+url.PathEscape(id), nil, nil); err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Revoked %s\n", id)
		return err
	}
	return usagef("usage: %s (see `mason keys --help`)", keysLine)
}

// permissionList reads --permissions: comma-separated names, the flag
// repeatable; nil when it is not given. An empty name is a usage error.
func permissionList(values []string) ([]string, error) {
	if values == nil {
		return nil, nil
	}
	var out []string
	for _, v := range values {
		for _, name := range strings.Split(v, ",") {
			name = strings.TrimSpace(name)
			if name == "" {
				return nil, usagef("--permissions takes permission names, comma-separated")
			}
			out = append(out, name)
		}
	}
	return out, nil
}

// listed is a key's permission list as list prints it, "  [a, b]", or ""
// for a key without one.
func listed(v raw) string {
	var names []string
	if len(v) == 0 || json.Unmarshal(v, &names) != nil || names == nil {
		return ""
	}
	return "  [" + strings.Join(names, ", ") + "]"
}

func orEmpty(v []string) []string {
	if v == nil {
		return []string{}
	}
	return v
}

// writeNew writes a new owner-only file, refusing one that is already
// there (or appeared since the check), and leaves nothing on a failure.
func writeNew(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrExist) {
		return fmt.Errorf("%s already exists", path)
	}
	if err != nil {
		return err
	}
	if _, err = f.Write(data); err == nil {
		err = f.Chmod(0o600)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}
