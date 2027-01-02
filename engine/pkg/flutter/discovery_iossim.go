package flutter

import (
	"context"
	"fmt"
	"os/exec"
	"syscall"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// DiscoverVMServiceIOS finds the Flutter VM Service URL from iOS simulator logs.
// Returns the ws:// URL directly — no forwarding needed on simulators.
// Returns ("", nil) if not a Flutter app. The command ends with ctx.
func DiscoverVMServiceIOS(ctx context.Context, udid string) (wsURL string, err error) {
	// Query the unified log for recent Flutter VM Service announcements
	cmd := exec.CommandContext(ctx, "xcrun", "simctl", "spawn", udid, "log", "show",
		"--last", "2m",
		"--predicate", `eventMessage CONTAINS "Dart VM service is listening"`,
		"--style", "compact",
	)
	// maestro-d: simctl passes a SIGTERM on to log in the simulator, which a
	// killed simctl would leave running. WaitDelay kills one that stays.
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("simctl log show: %w", err)
	}

	port, token := lastVMService(string(out))
	if port == 0 {
		return "", nil // Not a Flutter app
	}

	wsURL = fmt.Sprintf("ws://127.0.0.1:%d/%s/ws", port, token)
	logger.Info("Flutter VM service discovered on iOS simulator: %s", wsURL)
	return wsURL, nil
}
