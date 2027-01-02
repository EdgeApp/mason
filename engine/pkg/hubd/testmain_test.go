package hubd

import (
	"context"
	"errors"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
	"github.com/devicelab-dev/maestro-runner/pkg/phonerestart"
)

// TestMain runs the package's tests under a temporary HOME (internal/testhome),
// with a CoreDevice reset that never restarts this machine's CoreDeviceService,
// no tick of the hub's own after its first, and no way to a phone: a test that
// restarts one brings its own.
func TestMain(m *testing.M) {
	coreDeviceResetter = func(context.Context) error {
		return errors.New("a test's CoreDevice reset restarts nothing")
	}
	// A test that runs for over a minute would meet the hub's own tick.
	loopTick = time.Hour
	phoneWays = noPhoneWays
	testhome.Main(m)
}

// noPhoneWays reach no phone.
func noPhoneWays() phonerestart.Ways {
	none := errors.New("a test reaches no phone")
	return phonerestart.Ways{
		Devicectl: func(context.Context, time.Duration, ...string) ([]byte, error) { return nil, none },
		Relay:     func(string) error { return none },
		Lockdown:  func(string, string) (any, error) { return nil, none },
		USB:       func() (goios.DeviceList, error) { return goios.DeviceList{}, none },
		ADB:       func(context.Context, ...string) (string, error) { return "", none },
		Now:       time.Now,
		Sleep:     phonerestart.Sleep,
	}
}
