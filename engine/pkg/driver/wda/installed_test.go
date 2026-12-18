package wda

import (
	"context"
	"errors"
	"testing"

	goios "github.com/danielpaulus/go-ios/ios"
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

func TestInstalledDeviceDoesNotRestrictTestedOSVersions(t *testing.T) {
	for _, version := range []string{"12.5.7", "13.7", "14.8", "15.8.5", "16.7.16", "17.7", "18.0", "26.0"} {
		for _, product := range []string{"iPhone10,6", "iPad8,1"} {
			t.Run(product+"/"+version, func(t *testing.T) {
				if err := validateInstalledDevice(goios.AllValuesType{ProductType: product, ProductVersion: version}); err != nil {
					t.Fatalf("device rejected by tested-version allowlist: %v", err)
				}
			})
		}
	}
}

func TestInstalledDeviceRejectsOtherDeviceKinds(t *testing.T) {
	for _, product := range []string{"AppleTV6,2", "Watch6,1", "Mac14,2", ""} {
		if err := validateInstalledDevice(goios.AllValuesType{ProductType: product, ProductVersion: "16.0"}); err == nil {
			t.Fatalf("accepted unsupported device kind %q", product)
		}
	}
}
