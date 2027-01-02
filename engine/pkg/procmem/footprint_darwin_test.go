package procmem

import (
	"context"
	"os"
	"testing"
)

func TestFootprint_OfThisProcess(t *testing.T) {
	n, err := footprint(os.Getpid())
	if err != nil || n < 1<<20 || n > 1<<34 {
		t.Errorf("%d, %v", n, err)
	}
	if _, err := footprint(1 << 30); err == nil {
		t.Error("a pid that does not exist has a footprint")
	}
	if out, err := hostProcesses(context.Background()); err != nil || len(out) == 0 {
		t.Errorf("ps: %v", err)
	}
}
