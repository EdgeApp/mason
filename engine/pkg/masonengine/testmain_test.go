package masonengine

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
)

// TestMain runs the package's tests under a temporary HOME (internal/testhome).
func TestMain(m *testing.M) { testhome.Main(m) }
