package cdp

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
)

// TestMain runs the package's tests under a temporary HOME (internal/testhome),
// so the driver's $HOME/.maestro-d/browsers is never the caller's; the
// Chromium it downloads is kept in the test-only cache WithBrowsers links.
func TestMain(m *testing.M) { testhome.Main(m, testhome.WithBrowsers()) }
