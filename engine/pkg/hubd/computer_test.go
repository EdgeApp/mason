package hubd

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// The computer is local only: a remote caller never sees it, leases it or
// attaches it, whatever the config lists; the unix socket does all three.
var macDevice = daemon.DeviceInfo{ID: "mac", Platform: "macos", Kind: "computer", Name: "Demo Mac", OSVersion: "26.6.1", State: "ready", Ready: true}

func TestLeases_ComputerLocalOnly(t *testing.T) {
	ctx := context.Background()
	for _, cfg := range []daemon.Config{{}, {DeviceConfig: daemontest.DeviceConfig(t, "mac", "Demo Mac", "mock-1")}} {
		env := newHubEnv(t, cfg)
		env.mu.Lock()
		env.phones = append(env.phones, macDevice)
		env.mu.Unlock()

		devs, err := env.remote.Devices(ctx, "")
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range devs {
			if d.ID == "mac" {
				t.Fatalf("%v: remote listing has the computer", cfg.DeviceConfig)
			}
		}
		_, err = env.remote.Device(ctx, "mac")
		wantErrCode(t, err, daemon.CodeDeviceNotFound)
		_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mac"})
		wantErrCode(t, err, daemon.CodeDeviceNotFound)
		_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Kind: "computer"}})
		wantErrCode(t, err, daemon.CodeDeviceNotFound)
		evCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		err = env.remote.Events(evCtx, "mac", 0, func(daemon.Event) bool { return false })
		cancel()
		wantErrCode(t, err, daemon.CodeDeviceNotFound)
		_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1", Attach: &daemon.AttachConfig{Platform: "macos"}})
		wantErrCode(t, err, daemon.CodeForbidden)
		if env.s.shared("mac") {
			t.Fatal("shared(mac)")
		}

		// Locally: by id, and by a selector that asks for it.
		if all, _ := env.local.Devices(ctx, ""); !slices.ContainsFunc(all, func(d daemon.DeviceInfo) bool { return d.ID == "mac" }) {
			t.Fatal("local listing lacks the computer")
		}
		l := env.lease(env.local, daemon.LeaseRequest{Device: "mac"}).Lease
		if _, err := env.local.ReleaseLease(ctx, l.ID); err != nil {
			t.Fatal(err)
		}
		l = env.lease(env.local, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Kind: "computer"}}).Lease
		if l.Device != "mac" {
			t.Fatalf("kind selector leased %s", l.Device)
		}
		_, _ = env.local.ReleaseLease(ctx, l.ID)
		// A selector for a simulator never lands on the Mac.
		l = env.lease(env.local, daemon.LeaseRequest{Select: &daemon.LeaseSelector{OSVersion: "26"}}).Lease
		if l.Device == "mac" {
			t.Fatal("an osVersion selector leased the computer")
		}
		_, _ = env.local.ReleaseLease(ctx, l.ID)
	}
}

// Under configured sharing (Mason's engine) the computer is shared when
// config.json lists mac: listed, leased and attached by a remote caller.
// Not listed, it stays local only.
func TestConfigured_ComputerSharedWhenListed(t *testing.T) {
	ctx := context.Background()
	env := configuredEnv(t, `{"hubDevices": [{"id": "mac", "name": "Lab screen"}, {"id": "mock-1"}]}`)
	env.mu.Lock()
	env.phones = append(env.phones, macDevice)
	env.mu.Unlock()
	devs, err := env.remote.Devices(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := deviceNames(devs); got["mac"] != "Lab screen" || len(got) != 2 {
		t.Fatalf("remote listing %v", got)
	}
	if !env.s.shared("mac") {
		t.Fatal("shared(mac)")
	}
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "mac", TTLSec: 60, Attach: &daemon.AttachConfig{Platform: "macos"}}).Lease
	if l.Device != "mac" {
		t.Fatalf("lease %+v", l)
	}
	if _, err := env.remote.Command(ctx, "mac", "tapOn", "x", true); err != nil {
		t.Fatal(err)
	}
	evCtx, cancel := context.WithTimeout(ctx, time.Second)
	err = env.remote.Events(evCtx, "mac", 0, func(daemon.Event) bool { return false })
	cancel()
	if err != nil && !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("events for the shared computer: %v", err)
	}
	if _, err := env.remote.ReleaseLease(ctx, l.ID); err != nil {
		t.Fatal(err)
	}
	// A selector never lands on it unless it asks for the computer.
	l = env.lease(env.remote, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Kind: "computer"}}).Lease
	if l.Device != "mac" {
		t.Fatalf("kind selector leased %s", l.Device)
	}
	_, _ = env.remote.ReleaseLease(ctx, l.ID)
	// The CLI's form, `maestro-d lease --kind computer` or `--name mac`
	// with the default attach: the selector with the attach, where the
	// device is chosen before the computer rule is applied.
	for _, sel := range []daemon.LeaseSelector{{Kind: "computer"}, {Name: "mac"}, {Name: "Lab screen"}, {Platform: "macos"}} {
		res := env.lease(env.remote, daemon.LeaseRequest{Select: &sel, TTLSec: 60, Attach: &daemon.AttachConfig{Platform: "macos"}})
		if res.Lease.Device != "mac" || res.Device == nil || !res.Device.Attached {
			t.Fatalf("selector %+v with the attach: lease %+v device %+v", sel, res.Lease, res.Device)
		}
		if _, err := env.remote.Command(ctx, "mac", "tapOn", "x", true); err != nil {
			t.Fatalf("selector %+v: %v", sel, err)
		}
		if _, err := env.remote.ReleaseLease(ctx, res.Lease.ID); err != nil {
			t.Fatal(err)
		}
	}
	// The platform is still refused for any other device, by id and by a
	// selector that lands elsewhere; the refused selector lease is gone.
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1", Attach: &daemon.AttachConfig{Platform: "macos"}})
	wantErrCode(t, err, daemon.CodeForbidden)
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Name: "mock-1"}, Attach: &daemon.AttachConfig{Platform: "macos"}})
	wantErrCode(t, err, daemon.CodeForbidden)
	if leases, _ := env.remote.Leases(ctx); len(leases) != 0 {
		t.Fatalf("leases after the refused attach: %+v", leases)
	}
	// The other attach rules refuse before any device is chosen.
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Kind: "computer"}, Attach: &daemon.AttachConfig{Platform: "macos", OutputDir: "/tmp/out"}})
	wantErrCode(t, err, daemon.CodeForbidden)

	// Unlisted: not shared.
	env.rewrite(`{"hubDevices": [{"id": "mock-1"}]}`)
	if env.s.shared("mac") || env.s.computerShared("mac") {
		t.Fatal("shared(mac) after it was unlisted")
	}
	devs, _ = env.remote.Devices(ctx, "")
	if _, ok := deviceNames(devs)["mac"]; ok {
		t.Fatal("unlisted computer in the remote listing")
	}
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mac"})
	wantErrCode(t, err, daemon.CodeDeviceNotFound)
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mac", Attach: &daemon.AttachConfig{Platform: "macos"}})
	wantErrCode(t, err, daemon.CodeForbidden)
	// A selector with the attach finds no computer to land on.
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Kind: "computer"}, Attach: &daemon.AttachConfig{Platform: "macos"}})
	wantErrCode(t, err, daemon.CodeDeviceNotFound)
}
