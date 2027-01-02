package hubd

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
)

// TestMain runs the package's tests under a temporary HOME (internal/testhome),
// with a CoreDevice reset that never restarts this machine's CoreDeviceService
// and no tick of the hub's own after its first.
func TestMain(m *testing.M) {
	coreDeviceResetter = func(context.Context) error {
		return errors.New("a test's CoreDevice reset restarts nothing")
	}
	// A test that runs for over a minute would meet the hub's own tick.
	loopTick = time.Hour
	testhome.Main(m)
}
