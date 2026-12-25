// Package main is the entry point for maestro-runner CLI.
package main

import (
	"github.com/devicelab-dev/maestro-runner/internal/launchjob"
	"github.com/devicelab-dev/maestro-runner/pkg/cli"
)

func main() {
	launchjob.Main() // maestro-d: a browser's launchd job starts this binary
	cli.Execute()
}
