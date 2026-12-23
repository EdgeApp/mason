package core

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// RunDevicectlJSON runs `xcrun devicectl <args> --json-output <tmp> -q`
// and returns the JSON it wrote. devicectl hangs on a locked device, one
// still pairing, or a wedged CoreDevice, so the call is bounded by timeout,
// and by ctx. A variable so tests see the command line instead.
var RunDevicectlJSON = func(ctx context.Context, timeout time.Duration, args ...string) ([]byte, error) {
	f, err := os.CreateTemp("", "maestro-d-devicectl-*.json")
	if err != nil {
		return nil, err
	}
	path := f.Name()
	_ = f.Close()
	defer func() { _ = os.Remove(path) }()

	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	what := "devicectl " + strings.Join(args, " ")
	cmd := exec.CommandContext(cctx, "xcrun", append(append([]string{"devicectl"}, args...), "--json-output", path, "-q")...)
	// A child that outlives xcrun and holds its output open must not keep
	// CombinedOutput waiting past the timeout.
	cmd.WaitDelay = 500 * time.Millisecond
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("%s: %w", what, ctx.Err())
	}
	if errors.Is(cctx.Err(), context.DeadlineExceeded) {
		return nil, fmt.Errorf("%s timed out after %v", what, timeout)
	}
	if err != nil {
		return nil, fmt.Errorf("%s: %w: %s", what, err, strings.TrimSpace(string(out)))
	}
	return os.ReadFile(path)
}
