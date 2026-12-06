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
host name. Signing in to the same origin again replaces its target; a
host-named target of another origin (the host on another port) is refused,
so pass --name. The first target becomes the default for test and builds;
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
		return remove(env, config.Path(env.Getenv, env.Home), func(f *config.File) (string, error) {
			switch {
			case len(a.positional) == 1:
				return a.positional[0], nil
			case len(f.Targets) == 1:
				return f.Names()[0], nil
			case len(f.Targets) == 0:
				return "", fmt.Errorf("there are no targets")
			}
			return "", usagef("usage: %s: name one of %s", logoutUsage, strings.Join(f.Names(), ", "))
		})
	})
}

// remove drops the target choose names, under config.json's lock, and says
// which key to revoke.
func remove(env Env, path string, choose func(*config.File) (string, error)) error {
	var name string
	var t config.Target
	err := config.Update(path, func(f *config.File) error {
		var err error
		if name, err = choose(f); err != nil {
			return err
		}
		var ok bool
		if t, ok = f.Targets[name]; !ok {
			return unknown(f, name)
		}
		f.Remove(name)
		return nil
	})
	if err != nil {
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
		p := a.positional
		switch {
		case len(p) >= 2 && p[0] == "default":
			return setDefault(env, path, p[1], p[2:])
		case len(p) == 2 && p[0] == "remove":
			return remove(env, path, func(*config.File) (string, error) { return p[1], nil })
		}
		f, err := config.Load(path)
		if err != nil {
			return err
		}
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
		}
		return usagef("usage: %s", targetsUsage)
	})
}

// setDefault makes name the default for kinds (both when none), under
// config.json's lock.
func setDefault(env Env, path, name string, kinds []string) error {
	if len(kinds) == 0 {
		kinds = config.Kinds
	}
	var uses []string
	err := config.Update(path, func(f *config.File) error {
		if _, ok := f.Targets[name]; !ok {
			return unknown(f, name)
		}
		for _, k := range kinds {
			if !slices.Contains(config.Kinds, k) {
				return usagef("usage: %s: a default is test or builds, not %q", targetsUsage, k)
			}
		}
		for _, k := range kinds {
			f.SetDefault(k, name)
		}
		uses = f.DefaultsOf(name)
		return nil
	})
	if err != nil {
		return err
	}
	fmt.Fprintf(env.Stdout, "%s is the default for %s\n", name, strings.Join(uses, ", "))
	return nil
}
