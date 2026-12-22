package uiautomator2

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
)

// TestMain runs the package's tests under a temporary HOME, with the
// test-only Chromium cache the page scripts' tests launch from.
func TestMain(m *testing.M) { testhome.Main(m, testhome.WithBrowsers()) }
