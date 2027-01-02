package cli

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// A bare getMemory reads the session's app: it needs no value.
func TestBareMemoryCommands(t *testing.T) {
	for _, name := range []string{"getMemory"} {
		if v, err := buildStepValue(daemon.CommandSpecs[name], &common.ParsedArgs{}); v != nil || err != nil {
			t.Errorf("%s: %v %v", name, v, err)
		}
	}
}
