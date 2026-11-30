// Command mason-engine is the engine's hub app, as Mason ships it: the
// maestro-d-hub commands under Mason's name.
package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"

	client "github.com/devicelab-dev/maestro-runner/pkg/cli"
	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/cli/hubcmd"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/version"
	"github.com/urfave/cli/v2"
)

func main() { os.Exit(run(os.Args, os.Getenv, os.UserHomeDir, os.Stderr)) }

func run(args []string, getenv func(string) string, userHome func() (string, error), stderr io.Writer) int {
	// The release directory is read-only to the user and a new version is
	// a new directory, so the engine's caches go in the user's daemon home.
	if dir := cacheDir(getenv, userHome); dir != "" {
		config.SetCacheDir(dir)
	}
	app := &cli.App{Name: "mason-engine", Usage: "Share devices and manage the local hub", Version: version.Version,
		Commands: append(hubcmd.Commands(client.HubDriverDeps), common.VersionCommand())}
	if err := app.Run(args); err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	return 0
}

// cacheDir is <MASON_DAEMON_HOME, else ~/.mason/daemon>/cache, or "" (the
// engine's default) when there is no home directory.
func cacheDir(getenv func(string) string, userHome func() (string, error)) string {
	if home := getenv("MASON_DAEMON_HOME"); home != "" {
		return filepath.Join(home, "cache")
	}
	home, err := userHome()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".mason", "daemon", "cache")
}
