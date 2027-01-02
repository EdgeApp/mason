package flutter

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// DeviceExecutor abstracts device operations needed for Flutter VM Service discovery.
// device.AndroidDevice satisfies this interface. Each call ends with its context.
type DeviceExecutor interface {
	ShellContext(ctx context.Context, cmd string) (string, error)
	// OpenPortForward forwards a Unix socket to a port of the device; remove
	// ends the forward and removes the socket's file.
	OpenPortForward(ctx context.Context, socketPath string, remotePort int) (remove func() error, err error)
}

var reVMService = regexp.MustCompile(`The Dart VM service is listening on http://127\.0\.0\.1:(\d+)/([^\s/]+)/`)

// maestro-d: vmServiceLogCommand prints the announcements of the VM service in the log.
// Flutter writes them to the main buffer with the tag flutter. The whole
// buffer through grep takes a third of the time of logcat's own filter on a
// phone with a large log.
const vmServiceLogCommand = `logcat -b main -d | grep -E 'flutter *: The Dart VM service is listening on ' || true`

// DiscoverVMService finds the Flutter VM Service in the device's log and
// returns its port on the device and its token.
// Returns (0, "", nil) if no Flutter VM Service is found (not a Flutter app).
func DiscoverVMService(ctx context.Context, dev DeviceExecutor) (port int, token string, err error) {
	out, err := dev.ShellContext(ctx, vmServiceLogCommand)
	if err != nil {
		return 0, "", fmt.Errorf("read logcat: %w", err)
	}
	port, token = lastVMService(out)
	return port, token, nil
}

// lastVMService returns the port and token of the last announcement in a log:
// the app may have restarted. (0, "") without one.
func lastVMService(log string) (port int, token string) {
	for _, line := range strings.Split(log, "\n") {
		if m := reVMService.FindStringSubmatch(line); m != nil {
			if p, err := strconv.Atoi(m[1]); err == nil {
				port, token = p, m[2]
			}
		}
	}
	return port, token
}
