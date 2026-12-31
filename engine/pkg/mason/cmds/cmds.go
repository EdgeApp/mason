// Package cmds holds the mason CLI's remote commands: the ones that sign
// in and the ones ported from lib/cli.js, each reaching a master or host
// over HTTPS or a local node over its control socket.
package cmds

import (
	"fmt"
	"io"
	"os"
	"slices"
	"strings"

	"github.com/urfave/cli/v2"
)

// UsageError is a command line a command cannot run: mason exits 2.
type UsageError struct{ Msg string }

func (e *UsageError) Error() string { return e.Msg }

func usagef(format string, args ...any) error { return &UsageError{fmt.Sprintf(format, args...)} }

// envKey is where mason puts its environment on the app's Metadata.
const envKey = "mason.env"

// SetEnv gives the app's commands the environment mason runs with.
func SetEnv(app *cli.App, env []string) {
	if app.Metadata == nil {
		app.Metadata = map[string]any{}
	}
	app.Metadata[envKey] = slices.Clone(env)
}

// Env is what a command reads from its surroundings.
type Env struct {
	Getenv func(string) string
	// Home is $HOME, else the OS's idea of it.
	Home    string
	Version string
	Stdin   io.Reader
	Stdout  io.Writer
	Stderr  io.Writer
}

func envOf(c *cli.Context, version string) Env {
	env, _ := c.App.Metadata[envKey].([]string)
	getenv := func(key string) string {
		v := ""
		for _, kv := range env {
			if k, val, ok := strings.Cut(kv, "="); ok && k == key {
				v = val
			}
		}
		return v
	}
	home := getenv("HOME")
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	return Env{Getenv: getenv, Home: home, Version: version, Stdin: c.App.Reader, Stdout: c.App.Writer, Stderr: c.App.ErrWriter}
}

// args is lib/cli.js's parseArgs (src/node/args.ts): positional words,
// `--name value` options (repeatable) and `--flag` switches, in any order.
type args struct {
	positional []string
	values     map[string][]string
	flags      map[string]bool
}

func parseArgs(argv, valued, switches []string) (*args, error) {
	out := &args{values: map[string][]string{}, flags: map[string]bool{}}
	for i := 0; i < len(argv); i++ {
		w := argv[i]
		switch {
		case !strings.HasPrefix(w, "--"):
			out.positional = append(out.positional, w)
		case slices.Contains(valued, w):
			i++
			if i >= len(argv) || strings.HasPrefix(argv[i], "--") {
				return nil, usagef("%s needs a value", w)
			}
			out.values[w] = append(out.values[w], argv[i])
		case slices.Contains(switches, w):
			out.flags[w] = true
		default:
			return nil, usagef("Unknown option %s", w)
		}
	}
	return out, nil
}

// single is an option's one value, or "".
func (a *args) single(name string) (string, error) {
	v := a.values[name]
	if len(v) > 1 {
		return "", usagef("%s may be given once", name)
	}
	if len(v) == 0 {
		return "", nil
	}
	return v[0], nil
}

// singles reads several options' single values.
func (a *args) singles(names ...string) ([]string, error) {
	out := make([]string, len(names))
	for i, n := range names {
		v, err := a.single(n)
		if err != nil {
			return nil, err
		}
		out[i] = v
	}
	return out, nil
}

// command is one remote command: it parses its own argv, as lib/cli.js's
// do, so options may follow the positional words.
func command(name, usage, usageText string, run func(c *cli.Context, argv []string) error) *cli.Command {
	return &cli.Command{
		Name:            name,
		Usage:           usage,
		UsageText:       usageText,
		SkipFlagParsing: true,
		HideHelpCommand: true,
		Action: func(c *cli.Context) error {
			argv := c.Args().Slice()
			if slices.Contains(argv, "--help") || slices.Contains(argv, "-h") {
				return cli.ShowSubcommandHelp(c)
			}
			return run(c, argv)
		},
	}
}

// Commands are the remote commands, for mason's top level.
func Commands(version string) []*cli.Command {
	return []*cli.Command{
		loginCommand(version),
		logoutCommand(version),
		targetsCommand(version),
		apiCommand(version),
		runsCommand(version),
		buildsCommand(version),
		keysCommand(version),
		projectsCommand(version),
		cloudCommand(version),
		poolsCommand(version),
		nodesCommand(version),
		conditionersCommand(version),
		peopleCommand("people", version),
		peopleCommand("groups", version),
		settingsCommand(version),
		releasesCommand(version),
		appleCommand(version),
		clusterCommand(version),
		recoverCommand(version),
		hostCommand(version),
		backupCommand(version),
		storageCommand(version),
		machineCommand(version),
		sshCommand(version),
		scpCommand(version),
		sshConfigCommand(version),
		machineAgentCommand(version),
		addressCommand(version),
		snapshotCommand(version),
		forwardCommand(version),
		sessionCommand(version),
	}
}
