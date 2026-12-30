package wda

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"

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

// Stub only device boundaries; the real listener, context and restart coordinator run.
func installedLifecycleFixture(t *testing.T) *InstalledRunner {
	t.Helper()
	oldDevice, oldRun, oldReady := installedDevice, installedRun, installedReady
	t.Cleanup(func() { installedDevice, installedRun, installedReady = oldDevice, oldRun, oldReady })
	installedDevice = func(string) (goios.DeviceEntry, error) { return goios.DeviceEntry{}, nil }
	installedRun = func(ctx context.Context, _ string, _ goios.DeviceEntry, _ []string) error { <-ctx.Done(); return nil }
	installedReady = func(ctx context.Context, _, _ string) error { <-ctx.Done(); return ctx.Err() }
	r := NewInstalledRunner("fixture", "example.runner.xctrunner")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	r.port = uint16(ln.Addr().(*net.TCPAddr).Port)
	_ = ln.Close()
	r.baseURL = fmt.Sprintf("http://127.0.0.1:%d", r.port)
	r.validated = true
	t.Cleanup(r.Cleanup)
	return r
}

func awaitInstalledResult(t *testing.T, ch <-chan error) error {
	t.Helper()
	select {
	case err := <-ch:
		return err
	case <-time.After(2 * time.Second):
		t.Fatal("lifecycle did not finish")
		return nil
	}
}

func TestInstalledCleanupCancelsBlockedStart(t *testing.T) {
	r := installedLifecycleFixture(t)
	entered := make(chan struct{})
	installedRun = func(ctx context.Context, _ string, _ goios.DeviceEntry, _ []string) error {
		close(entered)
		<-ctx.Done()
		return nil
	}
	result := make(chan error, 1)
	go func() { result <- r.Start(context.Background()) }()
	<-entered
	r.Cleanup()
	if err := awaitInstalledResult(t, result); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
	if r.done != nil || r.portForwardListener != nil {
		t.Fatal("cleanup retained launch resources")
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", r.port))
	if err != nil {
		t.Fatal(err)
	}
	_ = ln.Close()
}

func TestInstalledLaunchFailureClosesPortAndCanRetry(t *testing.T) {
	r := installedLifecycleFixture(t)
	failure := errors.New("fixture launch failed")
	installedRun = func(context.Context, string, goios.DeviceEntry, []string) error { return failure }
	if err := r.Start(context.Background()); !errors.Is(err, failure) {
		t.Fatalf("got %v", err)
	}
	if r.done != nil || r.portForwardListener != nil {
		t.Fatal("failed start retained resources")
	}
	r.Cleanup()
	installedRun = func(ctx context.Context, _ string, _ goios.DeviceEntry, _ []string) error { <-ctx.Done(); return nil }
	installedReady = func(context.Context, string, string) error { return nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestInstalledRestartOutlivesCallerAndCoalesces(t *testing.T) {
	r := installedLifecycleFixture(t)
	installedReady = func(context.Context, string, string) error { return nil }
	if err := r.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	entered, release, launched := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var launches atomic.Int32
	var stopped atomic.Bool
	installedRun = func(ctx context.Context, _ string, _ goios.DeviceEntry, _ []string) error {
		launches.Add(1)
		defer stopped.Store(true)
		close(launched)
		<-ctx.Done()
		return nil
	}
	installedReady = func(ctx context.Context, _, _ string) error {
		<-launched
		close(entered)
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() { first <- r.Restart(ctx) }()
	<-entered
	cancel()
	if err := awaitInstalledResult(t, first); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
	if stopped.Load() {
		t.Fatal("restart was killed with its caller")
	}
	second := make(chan error, 1)
	go func() { second <- r.Restart(context.Background()) }()
	close(release)
	if err := awaitInstalledResult(t, second); err != nil {
		t.Fatal(err)
	}
	if launches.Load() != 1 {
		t.Fatalf("launched %d runners", launches.Load())
	}
	r.Cleanup()
}

func TestInstalledTunnelCancellation(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	var d goios.DeviceEntry
	d.Properties.SerialNumber = "phone"
	tun := goIOSTunnel{Udid: "phone", Address: "fd00::1", RsdPort: 123, UserspaceTUN: true, UserspaceTUNPort: ln.Addr().(*net.TCPAddr).Port}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- attachInstalledTunnel(ctx, &d, tun) }()
	_ = ln.(*net.TCPListener).SetDeadline(time.Now().Add(time.Second))
	c, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(time.Second))
	var header [20]byte
	if _, err := io.ReadFull(c, header[:]); err != nil || !net.IP(header[:16]).Equal(net.ParseIP(tun.Address)) || binary.LittleEndian.Uint32(header[16:]) != 123 {
		t.Fatalf("destination %x: %v", header, err)
	}
	cancel()
	select {
	case err := <-result:
		if err == nil {
			t.Fatal("accepted stalled tunnel")
		}
	case <-time.After(time.Second):
		t.Fatal("stalled handshake ignored cancellation")
	}
}

func TestInstalledServices(t *testing.T) {
	var d goios.DeviceEntry
	d.Properties.SerialNumber = "phone"
	tun := goIOSTunnel{Udid: "phone", Address: "fd00::1", RsdPort: 123}
	if err := attachInstalledTunnel(context.Background(), &d, goIOSTunnel{Udid: "wrong", Address: tun.Address, RsdPort: 123}); err == nil {
		t.Fatal("wrong device")
	}
	props := map[string]any{"UniqueDeviceID": "other"}
	service := map[string]any{"Port": "1234"}
	msg := map[string]any{"MessageType": "Handshake", "Properties": props, "Services": map[string]any{"test": service}}
	if applyInstalledServices(&d, tun, msg) == nil {
		t.Fatal("wrong RSD device")
	}
	props["UniqueDeviceID"] = "phone"
	service["Port"] = "65536"
	if applyInstalledServices(&d, tun, msg) == nil {
		t.Fatal("invalid port")
	}
	service["Port"] = "1234"
	if err := applyInstalledServices(&d, tun, msg); err != nil || d.Address != tun.Address || d.Rsd.GetPort("test") != 1234 {
		t.Fatalf("invalid services: %v", err)
	}
}
