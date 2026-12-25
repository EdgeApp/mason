// Command mason is Mason's command line: the engine's testing commands,
// and the service lifecycle handed to masond.
package main

import (
	"os"

	"github.com/devicelab-dev/maestro-runner/internal/launchjob"
	"github.com/devicelab-dev/maestro-runner/pkg/mason"
)

func main() {
	launchjob.Main()
	os.Exit(mason.Main(os.Args, os.Environ()))
}
