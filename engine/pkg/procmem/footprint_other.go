//go:build !darwin

package procmem

import "github.com/devicelab-dev/maestro-runner/pkg/core"

func footprint(int) (int64, error) {
	return 0, &core.UnsupportedError{Msg: "simulators run on macOS only"}
}
