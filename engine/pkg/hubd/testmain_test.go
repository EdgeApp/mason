package hubd

import (
	"context"
	"errors"
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
)

// TestMain runs the package's tests under a temporary HOME (internal/testhome),
// with a CoreDevice reset that never restarts this machine's CoreDeviceService.
func TestMain(m *testing.M) {
	coreDeviceResetter = func(context.Context) error {
		return errors.New("a test's CoreDevice reset restarts nothing")
	}
	testhome.Main(m)
}
