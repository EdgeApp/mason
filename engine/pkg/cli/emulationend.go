package cli

// maestro-d: the end of a device emulation in a local test run, which has no
// session to undo it (executor.Session.Cleanup).

import (
	"context"
	"sync"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/executor"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// endEmulation is cleanup preceded by the end of driver's device emulation,
// so that the restore still has the driver. The run's own ending and its
// Ctrl-C handler can overlap: the restore runs once, and every caller waits
// for it, up to its bound, before the cleanup. After a daemon session, whose
// own cleanup has restored the device, the end finds nothing to do.
func endEmulation(driver core.Driver, cleanup func()) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			if err := executor.EndDeviceEmulation(context.Background(), driver); err != nil {
				logger.Warn("detach: device emulation: %v", err)
			}
		})
		cleanup()
	}
}
