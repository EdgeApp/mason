package cmds

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/config"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/login"
)

const (
	loginUsage   = "mason login <origin> [--name <target>] [--pin <pin>] [--default test|builds]… [--no-browser]"
	logoutUsage  = "mason logout [<name>]"
	targetsUsage = "mason targets list | default <name> [test|builds]… | remove <name>"
)

// loginHooks are what a sign-in opens and waits with; tests swap them.
var loginHooks = struct {
	open    func(string) error
	desktop func() bool
	sleep   func(time.Duration)
}{login.Open, login.Desktop, time.Sleep}

func loginCommand(version string) *cli.Command {
	return command("login", "Sign in to a master or host and store it as a named target", loginUsage+`

It prints a code and the page to approve it on (and opens it, on a
desktop). Once a person signed in there approves, the master makes a
personal key with their role, and mason stores the origin, pin and key in
~/.mason/config.json (MASON_CONFIG) as the target --name, else the origin's
host name. The first target becomes the default for test and builds;
--default makes this one the default for that use.`, func(c *cli.Context, argv []string) error {
		env := envOf(c, version)
		a, err := parseArgs(argv, []string{"--name", "--pin", "--default"}, []string{"--no-browser"})
		if err != nil {
			return err
		}
		if len(a.positional) != 1 {
			return usagef("usage: %s", loginUsage)
		}
		v, err := a.singles("--name", "--pin")
		if err != nil {
			return err
		}
		return login.Run(context.Background(), login.Options{
			Origin:     a.positional[0],
			Name:       v[0],
			Pin:        v[1],
			Defaults:   a.values["--default"],
			NoBrowser:  a.flags["--no-browser"],
			Version:    env.Version,
			ConfigPath: config.Path(env.Getenv, env.Home),
			Out:        env.Stdout,
			Open:       loginHooks.open,
			Desktop:    loginHooks.desktop,
			Sleep:      loginHooks.sleep,
		})
	})
}

func logoutCommand(version string) *cli.Command {
	return command("logout", "Remove a target and its key from this computer", logoutUsage+`

With no name, the only target. The key still works on the master until it
is revoked there; mason says which one.`, func(c *cli.Context, argv []string) error {
		env := envOf(c, version)
		a, err := parseArgs(argv, nil, nil)
		if err != nil {
			return err
		}
		if len(a.positional) > 1 {
			return usagef("usage: %s", logoutUsage)
		}
		path := config.Path(env.Getenv, env.Home)
		f, err := config.Load(path)
		if err != nil {
			return err
		}
		name := ""
		switch {
		case len(a.positional) == 1:
			name = a.positional[0]
		case len(f.Targets) == 1:
			name = f.Names()[0]
		case len(f.Targets) == 0:
			return fmt.Errorf("there are no targets")
		default:
			return usagef("usage: %s: name one of %s", logoutUsage, strings.Join(f.Names(), ", "))
		}
		return remove(env, path, f, name)
	})
}

// remove drops a target and says which key to revoke.
func remove(env Env, path string, f *config.File, name string) error {
	t, ok := f.Targets[name]
	if !ok {
		return unknown(f, name)
	}
	f.Remove(name)
	if err := config.Save(path, f); err != nil {
		return err
	}
	fmt.Fprintf(env.Stdout, "Removed %s. Its key %s still works until it is revoked on %s.\n", name, t.KeyID, t.URL)
	return nil
}

func unknown(f *config.File, name string) error {
	if len(f.Targets) == 0 {
		return fmt.Errorf("no target %q: there are no targets", name)
	}
	return fmt.Errorf("no target %q; the targets are %s", name, strings.Join(f.Names(), ", "))
}

func targetsCommand(version string) *cli.Command {
	return command("targets", "List the signed-in targets, and pick the defaults", targetsUsage+`

list prints each target's name, URL, node and the uses it is the default
for; never a key. default makes a target the default for test and builds,
or for the uses named. remove is mason logout <name>.`, func(c *cli.Context, argv []string) error {
		env := envOf(c, version)
		a, err := parseArgs(argv, nil, nil)
		if err != nil {
			return err
		}
		path := config.Path(env.Getenv, env.Home)
		f, err := config.Load(path)
		if err != nil {
			return err
		}
		p := a.positional
		switch {
		case len(p) == 0 || (p[0] == "list" && len(p) == 1):
			if len(f.Targets) == 0 {
				fmt.Fprintln(env.Stdout, "No targets. Sign in with mason login <origin>.")
				return nil
			}
			for _, n := range f.Names() {
				t := f.Targets[n]
				line := fmt.Sprintf("%s  %s  %s", n, t.URL, t.Node)
				if d := f.DefaultsOf(n); len(d) != 0 {
					line += "  default for " + strings.Join(d, ", ")
				}
				fmt.Fprintln(env.Stdout, strings.TrimRight(line, " "))
			}
			return nil
		case p[0] == "default" && len(p) >= 2:
			name, kinds := p[1], p[2:]
			if _, ok := f.Targets[name]; !ok {
				return unknown(f, name)
			}
			if len(kinds) == 0 {
				kinds = config.Kinds
			}
			for _, k := range kinds {
				if !slices.Contains(config.Kinds, k) {
					return usagef("usage: %s: a default is test or builds, not %q", targetsUsage, k)
				}
			}
			for _, k := range kinds {
				f.SetDefault(k, name)
			}
			if err := config.Save(path, f); err != nil {
				return err
			}
			fmt.Fprintf(env.Stdout, "%s is the default for %s\n", name, strings.Join(f.DefaultsOf(name), ", "))
			return nil
		case p[0] == "remove" && len(p) == 2:
			return remove(env, path, f, p[1])
		}
		return usagef("usage: %s", targetsUsage)
	})
}
