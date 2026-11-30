package common

import (
	"context"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

type ArgParser[T any] func([]string, []Flag[T], map[string]string) (*T, *ParsedArgs, error)

func Action[T any](flags []Flag[T], parse ArgParser[T], fn func(context.Context, *T, []string) error, jsonOutput func(*T) bool) cli.ActionFunc {
	return func(c *cli.Context) error {
		args := c.Args().Slice()
		for _, a := range args {
			if a == "-h" || a == "--help" {
				cli.HelpPrinter(c.App.Writer, cli.CommandHelpTemplate, c.Command)
				return nil
			}
		}
		o, p, err := parse(append(InheritedArgs(c, flags), args...), flags, nil)
		if err != nil {
			return FinishErr(err, false)
		}
		if len(p.Step) > 0 {
			return FinishErr(daemon.Errorf(daemon.CodeUsage, "unknown flag --%s (see `%s --help`)", p.Step[0].Key, commandPath(c)), false)
		}
		if len(p.Base) > 0 {
			for k := range p.Base {
				return FinishErr(daemon.Errorf(daemon.CodeUsage, "unknown flag --%s (see `%s --help`)", k, commandPath(c)), false)
			}
		}
		ctx, cancel := SignalContext()
		defer cancel()
		return FinishErr(fn(ctx, o, p.Positional), jsonOutput(o))
	}
}

// commandPath is the command as its --help is run: its whole path, as
// urfave set it up in the command's HelpName (`mason devices start`,
// `maestro-d device start`, mason's `mason device <id> tapOn`). A command
// not set up by an app falls back to its name: the brand's spelling
// (`mason device <id> tapOn`) in the client app, the app's name and the
// command elsewhere (the hub apps set no brand).
func commandPath(c *cli.Context) string {
	if c.Command.HelpName != "" {
		return c.Command.HelpName
	}
	if c.App.Name == daemon.Name() {
		return daemon.Cmd(c.Command.Name)
	}
	return c.App.Name + " " + c.Command.Name
}
