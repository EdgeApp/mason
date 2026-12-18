package wda

import (
	"context"
	"errors"
	"testing"
)

func TestInstalledRunnerCanceledBuildDoesNotProbeDevice(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := NewInstalledRunner("not-a-device", "example.runner.xctrunner")
	if err := r.Build(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
}
func TestInstalledRunnerRequiresBundle(t *testing.T) {
	r := NewInstalledRunner("not-a-device", "")
	if err := r.Build(context.Background()); err == nil {
		t.Fatal("empty bundle accepted")
	}
}
func TestInstalledRunnerCanceledStartDoesNotBindPort(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := NewInstalledRunner("not-a-device", "example.runner.xctrunner")
	if err := r.Start(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
	if r.portForwardListener != nil || r.done != nil {
		t.Fatal("canceled start allocated lifecycle resources")
	}
	r.Cleanup()
	r.Cleanup()
}

func TestInstalledRunnerHasNoXcodeBuildDirectory(t *testing.T) {
	r := NewInstalledRunner("fixture", "example.runner.xctrunner")
	if r.BuildDir() != "" || r.Devicectl() != nil || r.IsTV() {
		t.Fatal("installed runner inherited Xcode build/device state")
	}
}

func TestInstalledRestartAfterCleanupDoesNotProbeDevice(t *testing.T) {
	r := NewInstalledRunner("not-a-device", "example.runner.xctrunner")
	r.validated = true
	r.runCtx, r.runCancel = context.WithCancel(context.Background())
	r.Cleanup()
	if err := r.Restart(context.Background()); !errors.Is(err, context.Canceled) {
		t.Fatalf("restart after cleanup: %v", err)
	}
	if r.portForwardListener != nil || r.done != nil {
		t.Fatal("restart after cleanup allocated resources")
	}
}
