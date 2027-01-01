package cdp

import (
	"log"
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/launchjob"
	"github.com/devicelab-dev/maestro-runner/internal/testhome"
)

// TestMain runs the package's tests under a temporary HOME (internal/testhome),
// so the driver's $HOME/.maestro-d/browsers is never the caller's; the
// Chromium it downloads is kept in the test-only cache WithBrowsers links.
//
// The test binary can be a launchd job's supervisor, and every browser is
// launched directly, on any Mac, but for the tests that set jobs themselves. A
// browser that crashes leaves no core dump (noCoreDumps).
func TestMain(m *testing.M) {
	launchjob.Main()
	if err := noCoreDumps(); err != nil {
		log.Fatal(err)
	}
	jobs = &browserJobs{coalesced: func() bool { return false }}
	testhome.Main(m, testhome.WithBrowsers())
}
