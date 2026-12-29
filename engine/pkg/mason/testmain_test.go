package mason

import (
	"os"
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
)

// TestMain runs the package's tests under a temporary HOME
// (internal/testhome), or, as TestE2E_MasonSession's helper, an agent.
func TestMain(m *testing.M) {
	if os.Getenv(agentEnv) != "" {
		runAgent(os.Stdin, os.Stdout)
		return
	}
	testhome.Main(m)
}
