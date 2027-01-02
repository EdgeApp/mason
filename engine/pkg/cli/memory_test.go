package cli

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// These need no value: the session's app, the oldest readings, and nothing.
func TestBareMemoryCommands(t *testing.T) {
	for _, name := range []string{"getMemory", "getMemorySamples", "stopMemorySampler"} {
		if v, err := buildStepValue(daemon.CommandSpecs[name], &common.ParsedArgs{}); v != nil || err != nil {
			t.Errorf("%s: %v %v", name, v, err)
		}
	}
}
