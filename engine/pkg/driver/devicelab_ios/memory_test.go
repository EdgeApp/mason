package devicelab_ios

import (
	"errors"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

func TestMemorySource(t *testing.T) {
	s, err := (&Driver{udid: "SIM", info: &core.PlatformInfo{IsSimulator: true}}).MemorySource()
	if err != nil || s.Measure() != procmem.MeasureFootprint {
		t.Errorf("simulator: %v", err)
	}
	if s, err := (&Driver{info: &core.PlatformInfo{OSVersion: "26.6"}}).MemorySource(); err != nil || s.Close() != nil {
		t.Errorf("iOS 26: %v", err)
	}
	var unsupported *core.UnsupportedError
	if _, err := (&Driver{info: &core.PlatformInfo{OSVersion: "16.7"}}).MemorySource(); !errors.As(err, &unsupported) {
		t.Errorf("iOS 16: %v", err)
	}
}
