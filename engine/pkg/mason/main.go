// Package mason is Mason's command line: the engine's testing commands
// under Mason's name, with the service lifecycle handed to masond.
package mason

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/urfave/cli/v2"

	engine "github.com/devicelab-dev/maestro-runner/pkg/cli"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/cmds"
)

const description = `Mason's command line: run Maestro flows on this computer's devices, and
drive them one command at a time through a local daemon.

  mason test flow.yaml --device <udid>
  mason device <id> launchApp com.example.app
  mason device <id> tapOn Login
  mason device <id> commands         # every one-shot command
  mason device <id> tapOn --help     # the fields of one command

A one-shot's help shows its mason device <id> <command> form. The service
commands (master, worker, host, helper, setup, update, import, status) are
run by masond.

  mason login https://<master>:9300 --pin sha256//…   # sign in, store a target
  mason targets list
  mason api GET /api/v2/keys --target <name>
  mason runs list --target <name>                     # also builds, keys, projects
  mason cluster check --data <dir>                    # also releases, apple, recover, backup
  mason test flow.yaml --build <run id|branch> --device <udid>   # install a build first`

// deviceWords are the engine commands that act on one device; mason runs
// them as `device <id> <command>`, besides every one-shot.
var deviceWords = []string{"run", "get", "set", "eval", "commands", "hierarchy", "uninstall", "installApp", "shell"}

// deviceVerbs are the engine's device management commands, which mason
// spells `devices <verb>`.
var deviceVerbs = []string{"list", "ls", "catalog", "create", "delete", "start", "stop", "prepare", "restart"}

// daemonWords are the engine's daemon commands, which mason spells
// `daemon <word>`.
var daemonWords = []string{"serve", "start", "stop", "status", "ps", "attach", "detach", "gc"}

// topWords are the engine commands mason keeps at its top level.
var topWords = []string{"lease", "reserve", "claim", "renew", "release", "stream", "screenshot", "install", "pack", "lease-file-update", "doctor", "lint"}

// isOneShot reports whether name is one of the engine's YAML commands.
func isOneShot(name string) bool {
	if _, ok := daemon.CommandSpecs[name]; ok {
		return true
	}
	return slices.Contains(flow.StepTypes(), flow.StepType(name))
}

// path spells a maestro-d command path in mason's tree, first match wins.
func path(p string) string {
	first, rest, _ := strings.Cut(p, " ")
	switch {
	case isOneShot(first) || slices.Contains(deviceWords, first):
		return "device <id> " + p
	case first == "device" && slices.Contains(deviceVerbs, rest):
		return "devices " + rest
	case slices.Contains(daemonWords, first):
		return "daemon " + p
	}
	return p
}

// Brand is mason's engine brand.
func Brand() engine.Brand {
	return engine.Brand{
		Name:        "mason",
		HomeEnv:     "MASON_DAEMON_HOME",
		DefaultHome: filepath.Join(".mason", "daemon"),
		SocketTmp:   "mason",
		NameEnv:     "MASON_DAEMON",
		DeviceEnv:   "MASON_DEVICE",
		BinEnv:      "MASON_CLI_BIN",
		ServeArgs:   []string{"daemon", "serve"},
		Version:     VersionLine(),
		Description: description,
		Path:        path,
		Commands:    tree,
		Remote:      remoteTarget(),
	}
}

// tree builds mason's top-level commands from the engine's, which NewApp
// has already copied and rewritten for mason.
func tree(base []*cli.Command) []*cli.Command {
	byName := map[string]*cli.Command{}
	for _, c := range base {
		byName[c.Name] = c
	}
	var device, daemonCmds []*cli.Command
	for _, c := range base {
		if isOneShot(c.Name) || slices.Contains(deviceWords, c.Name) {
			// The help's NAME and USAGE lines are the form a user types;
			// urfave would derive `mason device <command>`, without the id.
			c.HelpName = "mason device <id> " + c.Name
			device = append(device, c)
		}
	}
	for _, w := range daemonWords {
		daemonCmds = append(daemonCmds, byName[w])
	}

	withBuild(byName["test"])
	devices := byName["devices"]
	devices.Subcommands = byName["device"].Subcommands

	out := []*cli.Command{byName["test"], devices, {
		Name:      "device",
		Usage:     "Run one command on a device through the local daemon (mason device <id> commands lists the one-shots)",
		UsageText: "mason device <id> <command> [flags]",
		Description: `The id is the device's: what mason devices lists. It becomes the global
--device, so every command below takes it the same way:

  mason device <id> launchApp com.example.app
  mason device <id> tapOn Login
  mason device <id> hierarchy --compact
  mason device <id> tapOn --help`,
		Subcommands: device,
		Action:      groupAction,
	}}
	for _, w := range topWords {
		out = append(out, byName[w])
	}
	out = append(out, cmds.Commands(masonVersion())...)
	return append(out,
		&cli.Command{
			Name:        "daemon",
			Usage:       "Start, stop and inspect the local daemon that runs device commands",
			Description: "Device commands start the daemon on their own; these manage it directly.",
			Subcommands: daemonCmds,
			Action:      groupAction,
		},
		&cli.Command{
			Name:  "version",
			Usage: "Print Mason's version",
			Action: func(c *cli.Context) error {
				_, err := fmt.Fprintln(c.App.Writer, masonVersion())
				return err
			},
		},
	)
}

// usageError is a command line mason cannot run: exit 2.
type usageError struct{ msg string }

func (e usageError) Error() string { return e.msg }

func usagef(format string, args ...any) error { return usageError{fmt.Sprintf(format, args...)} }

// groupAction runs a command group given no subcommand, or one it lacks.
func groupAction(c *cli.Context) error {
	if !c.Args().Present() {
		return cli.ShowSubcommandHelp(c)
	}
	return usagef("unknown command %q for %s (see `%s --help`)", c.Args().First(), commandPathOf(c), commandPathOf(c))
}

func commandPathOf(c *cli.Context) string { return c.App.Name + " " + c.Command.Name }

// usageOnError makes every flag error a one-line usage error.
func usageOnError(_ *cli.Context, err error, _ bool) error { return usageError{err.Error()} }

func setUsageErrors(cmds []*cli.Command) {
	for _, c := range cmds {
		if c.OnUsageError == nil {
			c.OnUsageError = usageOnError
		}
		setUsageErrors(c.Subcommands)
	}
}

// newApp is mason's app, and the full flag table its argv is reordered by.
func newApp() (*cli.App, []cli.Flag) {
	app := engine.NewApp(Brand())
	// test's --build and --target take values: the argv reorder needs to know.
	all := append(slices.Clone(app.Flags), buildFlags...)
	// The root takes the global flags only: test's own follow `test`.
	var global []string
	for _, f := range engine.GlobalFlags {
		global = append(global, f.Names()...)
	}
	app.Flags = slices.DeleteFunc(slices.Clone(app.Flags), func(f cli.Flag) bool { return !slices.Contains(global, f.Names()[0]) })
	app.Usage = "Run Maestro flows, drive devices, and manage Mason"
	app.Version = masonVersion()
	app.ArgsUsage = " "
	app.Action = func(c *cli.Context) error {
		if !c.Args().Present() {
			return usagef("no command given (see `mason --help`)")
		}
		return usagef("unknown command %q (see `mason --help`)", c.Args().First())
	}
	app.OnUsageError = usageOnError
	// Errors come back to Main, which prints them and picks the exit code.
	app.ExitErrHandler = func(*cli.Context, error) {}
	setUsageErrors(app.Commands)
	return app, all
}

// Main runs mason with argv and the process environment, and returns the
// exit code: 0, 1 on a failure, 2 on a usage error, or the engine's own
// code for a device command.
func Main(argv, env []string) int {
	return run(argv, env, os.Stderr, newApp)
}

func run(argv, env []string, stderr io.Writer, mk func() (*cli.App, []cli.Flag)) int {
	if isMasond(argv) {
		if len(argv) >= 2 || findMasond(env, true) != "" {
			return runMasond(argv, env, stderr)
		}
		// A bare mason with no masond (a CLI-only install) has no node to
		// run: it shows its commands instead.
		argv = []string{"mason", "--help"}
	}
	runEnv.Store(&env)
	app, flags := mk()
	cmds.SetEnv(app, env)
	args, err := deviceArgs(argv, app, flags)
	if err == nil {
		args = engine.ReorderArgs(args, flags, true, "test", "screenshot")
		err = app.Run(args)
	}
	return exitCode(err, stderr)
}

// exitCode prints err, one line, and maps it to the exit code.
func exitCode(err error, stderr io.Writer) int {
	if err == nil {
		return 0
	}
	var ue usageError
	if errors.As(err, &ue) {
		fmt.Fprintf(stderr, "Error: %s\n", ue.msg)
		return 2
	}
	var ce *cmds.UsageError
	if errors.As(err, &ce) {
		fmt.Fprintf(stderr, "Error: %s\n", ce.Msg)
		return 2
	}
	// A malformed MASON_HOLDER, which every request is refused for.
	var de *daemon.Error
	if errors.As(err, &de) && de.Code == daemon.CodeUsage {
		fmt.Fprintf(stderr, "Error: %s\n", de.Message)
		return 2
	}
	// The master's word that the session it was asked under has ended exits
	// as the engine's does for a lease.
	var se *client.StatusError
	if errors.As(err, &se) && se.Code == string(daemon.CodeHolderEnded) {
		fmt.Fprintf(stderr, "Error: %v (%s)\n", err, se.Code)
		return daemon.CodeHolderEnded.ExitCode()
	}
	var ec cli.ExitCoder
	if errors.As(err, &ec) {
		if msg := ec.Error(); msg != "" {
			fmt.Fprintln(stderr, msg)
		}
		return ec.ExitCode()
	}
	fmt.Fprintf(stderr, "Error: %v\n", err)
	return 1
}

// firstWord is the index of the first argument that is not a global flag
// or a global flag's value, or len(argv).
func firstWord(argv []string, flags []cli.Flag) int {
	takesValue := map[string]bool{}
	for _, f := range flags {
		d, ok := f.(cli.DocGenerationFlag)
		for _, n := range f.Names() {
			takesValue[n] = ok && d.TakesValue()
		}
	}
	for i := 1; i < len(argv); i++ {
		a := argv[i]
		if !strings.HasPrefix(a, "-") || a == "-" || a == "--" {
			return i
		}
		name, _, assigned := strings.Cut(strings.TrimLeft(a, "-"), "=")
		if !assigned && takesValue[name] {
			i++
		}
	}
	return len(argv)
}

// deviceArgs rewrites `device <id> <command> …` to `--device <id> device
// <command> …`: the id becomes the global --device, given before the
// command name, which every device command reads.
func deviceArgs(argv []string, app *cli.App, flags []cli.Flag) ([]string, error) {
	i := firstWord(argv, flags)
	if i >= len(argv) || argv[i] != "device" {
		return argv, nil
	}
	rest := argv[i+1:]
	help := func(a string) bool { return a == "--help" || a == "-h" }
	if len(rest) == 0 || help(rest[0]) {
		if len(rest) == 0 {
			return nil, usagef("usage: mason device <id> <command> [flags] (see `mason device --help`)")
		}
		return argv, nil
	}
	if strings.HasPrefix(rest[0], "-") {
		return nil, usagef("usage: mason device <id> <command> [flags]: the device id comes first, not %s", rest[0])
	}
	id := rest[0]
	out := append(slices.Clone(argv[:i]), "--device", id, "device")
	if len(rest) == 1 || help(rest[1]) {
		if len(rest) == 1 {
			return nil, usagef("usage: mason device %s <command> [flags] (see `mason device --help`)", id)
		}
		return append(out, rest[1:]...), nil
	}
	group := app.Command("device")
	if group.Command(rest[1]) == nil {
		return nil, usagef("unknown device command %q (see `mason device --help`)", rest[1])
	}
	return append(out, rest[1:]...), nil
}
