package common

import (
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
