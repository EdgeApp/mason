package common

import (
	"errors"
	"testing"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestCommandPath(t *testing.T) {
	t.Cleanup(func() { daemon.SetBrand(daemon.DefaultBrand) })
	ctx := func(app string) *cli.Context {
		c := cli.NewContext(&cli.App{Name: app}, nil, nil)
		c.Command = &cli.Command{Name: "tapOn"}
		return c
	}
	daemon.SetBrand(daemon.DefaultBrand)
	if got := commandPath(ctx("maestro-d")); got != "maestro-d tapOn" {
		t.Errorf("maestro-d: %q", got)
	}
	// The hub apps set no brand and keep their own name.
	if got := commandPath(ctx("maestro-d-hub")); got != "maestro-d-hub tapOn" {
		t.Errorf("maestro-d-hub: %q", got)
	}
	daemon.SetBrand(daemon.Brand{Name: "mason", Path: func(p string) string { return "device <id> " + p }})
	if got := commandPath(ctx("mason")); got != "mason device <id> tapOn" {
		t.Errorf("mason: %q", got)
	}
}

// TestCommandPathOfASubcommand: a subcommand's path is its whole lineage,
// not its last word (`device start`, not `start`).
func TestCommandPathOfASubcommand(t *testing.T) {
	t.Cleanup(func() { daemon.SetBrand(daemon.DefaultBrand) })
	daemon.SetBrand(daemon.Brand{Name: "mason", Path: func(p string) string { return "daemon " + p }})
	report := func(c *cli.Context) error { return errors.New(commandPath(c)) }
	app := &cli.App{Name: "mason", Commands: []*cli.Command{{
		Name: "devices",
		Subcommands: []*cli.Command{
			{Name: "start", Action: report},
			{Name: "tapOn", HelpName: "mason device <id> tapOn", Action: report},
		},
	}}}
	for argv, want := range map[string]string{
		"start": "mason devices start",
		"tapOn": "mason device <id> tapOn",
	} {
		if err := app.Run([]string{"mason", "devices", argv}); err == nil || err.Error() != want {
			t.Errorf("devices %s: %v, want %q", argv, err, want)
		}
	}
}
