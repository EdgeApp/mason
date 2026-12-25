package hub

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

func withoutForward() hubOpt { return func(c *Config, _ *daemon.Config) { c.noForward = true } }

// U2 (entry side): a lease that requires portForward is refused at the
// entry when the device's node runs an engine that predates forwarding,
// by name and by a selector that names that hub; a selector over the
// mesh skips such a hub, and cloud devices are refused before routing.
func TestRouter_ForwardVersionSkew(t *testing.T) {
	setupHome(t)
	old := startHub(t, "hub-old", append(testDevices("o"), simDevice("SIM-O")...), withoutForward())
	entry := startHub(t, "hub-new", testDevices("n"), withPeers(old.addr))
	if l := waitLinked(t, entry, "hub-old"); l.forward {
		t.Fatal("an engine without forwarding said it had them")
	}
	if l := waitLinked(t, old, "hub-new"); !l.forward {
		t.Fatal("an engine with forwarding did not say so")
	}
	ctx := context.Background()
	c := entry.client()
	fwd := []string{daemon.RequirePortForward}
	_, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "o1@hub-old", Require: fwd})
	if de := wantCode(t, err, daemon.CodeCapabilityUnavailable); de.Message != "o1@hub-old's node runs a Mason without port forwarding" {
		t.Fatalf("named: %q", de.Message)
	}
	_, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Hub: "hub-old"}, Require: fwd})
	if de := wantCode(t, err, daemon.CodeCapabilityUnavailable); de.Message != "hub hub-old runs a Mason without port forwarding" {
		t.Fatalf("selector naming the hub: %q", de.Message)
	}
	_, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Location: daemon.LocationCloud}, Require: fwd})
	wantCode(t, err, daemon.CodeCapabilityUnavailable)
	// Over the mesh the old hub is skipped: only the entry's own devices
	// are tried, and its mocks have no address.
	_, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "mock"}, Require: fwd})
	wantCode(t, err, daemon.CodeDeviceNotFound)
	if n := old.count("POST /v1/leases"); n != 0 {
		t.Fatalf("the old hub was asked %d times", n)
	}
	// Without the requirement the old hub's device leases as before.
	res, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "o1@hub-old", TTLSec: 60})
	if err != nil || res.Lease.Device != "o1@hub-old" {
		t.Fatalf("plain lease: %+v %v", res, err)
	}
	// So does a selector, over the mesh and naming the old hub.
	for what, sel := range map[string]daemon.LeaseSelector{"over the mesh": {Platform: "ios"}, "naming the hub": {Hub: "hub-old", Platform: "ios"}} {
		if _, err := c.ReleaseLease(ctx, res.Lease.ID); err != nil {
			t.Fatal(err)
		}
		if res, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &sel, TTLSec: 60}); err != nil || res.Lease.Device != "SIM-O@hub-old" {
			t.Fatalf("a plain selector %s: %+v %v", what, res, err)
		}
	}
}

func wantCode(t *testing.T, err error, code daemon.Code) *daemon.Error {
	t.Helper()
	de, ok := err.(*daemon.Error)
	if !ok || de.Code != code {
		t.Fatalf("got %v, want %s", err, code)
	}
	return de
}

// simDevice is a simulator, which its node can forward for.
func simDevice(id string) []daemon.DeviceInfo {
	return []daemon.DeviceInfo{{ID: id, Platform: "ios", Kind: "simulator", Name: "iPhone", State: "booted", Ready: true}}
}

// The cluster mesh, Mason's own: a link says that its peer forwards
// ports whichever end dialed it, and a lease that requires it is granted
// on another node's simulator, by name and by selector.
func TestCluster_ForwardLease(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "hub-a", testDevices("a"))
	b := startClusterHub(t, ca, "hub-b", simDevice("SIM-B"))
	linkAll(t, a, b)
	for h, peer := range map[*clusterHub]string{a: "hub-b", b: "hub-a"} {
		if l := waitLinked(t, h.testHub, peer); !l.forward {
			t.Errorf("%s's link to %s (dialed here: %v) says it cannot forward", h.name, peer, l.outbound)
		}
	}
	alice := principalHeader("account:alice", daemon.PermTestDevicesRead, daemon.PermTestDevicesLease)
	for what, req := range map[string]daemon.LeaseRequest{
		"by name":     {Device: "SIM-B@hub-b"},
		"by selector": {Select: &daemon.LeaseSelector{Platform: "ios"}},
	} {
		req.Require, req.TTLSec = []string{daemon.RequirePortForward}, 60
		code, body := a.front(t, http.MethodPost, "/v1/leases", alice, req)
		var res daemon.LeaseResult
		if code != http.StatusOK || json.Unmarshal(body, &res) != nil || res.Lease.Device != "SIM-B@hub-b" {
			t.Fatalf("%s: %d %s", what, code, body)
		}
		if code, body := a.front(t, http.MethodPost, "/v1/devices/SIM-B@hub-b/forwards", alice, nil, daemon.HeaderLease, res.Lease.ID); code != http.StatusOK {
			t.Fatalf("a forward on the lease %s: %d %s", what, code, body)
		}
		if code, body := a.front(t, http.MethodDelete, "/v1/leases/"+res.Lease.ID, alice, nil); code != http.StatusOK {
			t.Fatalf("release: %d %s", code, body)
		}
	}
}
