package cli

import (
	"context"
	"errors"
	"runtime"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/device"
)

// The driver's DevTools forwards follow the choice its own forward makes:
// TCP where adb cannot forward a Unix socket.
func TestDevToolsOpener(t *testing.T) {
	t.Setenv("DEVICEFARM_DEVICE_UDID", "")
	opened := errors.New("opened")
	for _, forced := range []bool{false, true} {
		var gotSocket string
		var gotTCP bool
		open := devToolsOpener(&RunConfig{AndroidTCPForward: forced}, func(_ context.Context, socket string, tcp bool) (*device.SocketForward, error) {
			gotSocket, gotTCP = socket, tcp
			return nil, opened
		})
		if _, err := open(context.Background(), "chrome_devtools_remote"); !errors.Is(err, opened) {
			t.Errorf("got %v", err)
		}
		if want := forced || runtime.GOOS == "windows"; gotSocket != "chrome_devtools_remote" || gotTCP != want {
			t.Errorf("opened %q with tcp %v, want %v", gotSocket, gotTCP, want)
		}
	}
}
