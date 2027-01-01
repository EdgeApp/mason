package cli

import (
	"errors"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// A WebDriverAgent that does not start is told apart from what else fails an
// attach, such as a build, with its text as it was.
func TestCreateIOSDriver_StartFailureIsADriverStartError(t *testing.T) {
	for _, c := range []struct {
		name       string
		start      bool
		buildErr   error
		startErr   error
		wantString string
	}{
		{name: "start", start: true, startErr: errors.New("WDA not ready"), wantString: "WDA start failed: WDA not ready"},
		{name: "build", buildErr: errors.New("no space left"), wantString: "WDA build failed: no space left"},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newCaptureFixture(t)
			f.dev.res.Found = false
			f.runner.buildErr, f.runner.startErr = c.buildErr, c.startErr
			_, _, err := CreateIOSDriver(captureCfg(capturePhone))
			if err == nil || err.Error() != c.wantString {
				t.Fatalf("error %v, want %q", err, c.wantString)
			}
			var start *daemon.DriverStartError
			if errors.As(daemon.WrapErr(daemon.CodeDeviceError, err), &start) != c.start {
				t.Errorf("a DriverStartError: %v, want %v", !c.start, c.start)
			}
			if c.start && !errors.Is(err, c.startErr) {
				t.Error("its cause is lost")
			}
		})
	}
}
