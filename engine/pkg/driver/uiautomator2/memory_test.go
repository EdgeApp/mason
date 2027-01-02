package uiautomator2

import (
	"context"
	"errors"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

type memoryShell struct{ ShellExecutor }

func (memoryShell) ShellContext(context.Context, string) (string, error) { return "", nil }

func TestMemorySource(t *testing.T) {
	s, err := (&Driver{device: memoryShell{}}).MemorySource()
	if err != nil || s.Measure() != procmem.MeasurePSS {
		t.Errorf("%v", err)
	}
	var unsupported *core.UnsupportedError
	if _, err := (&Driver{}).MemorySource(); !errors.As(err, &unsupported) {
		t.Errorf("no adb: %v", err)
	}
}
