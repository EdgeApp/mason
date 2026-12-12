package hub

import (
	"encoding/json"
	"net"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// A peer's cached device listing yields its phones' addresses, which
// netguard refuses; a newer answer without the phone, or a drop of the
// peer, forgets it. Other answers yield none.
func TestFanoutCacheDeviceAddrs(t *testing.T) {
	c := fanoutCache{entries: map[string]fanoutEntry{}}
	listing := func(devs ...daemon.DeviceInfo) []byte {
		b, err := json.Marshal(daemon.DevicesResult{Envelope: daemon.Envelope{OK: true}, Devices: devs})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	phone := daemon.DeviceInfo{ID: "PHONE-1@peer", Platform: "ios", Address: &daemon.DeviceAddress{IPv4: "192.0.2.70"}}
	other := daemon.DeviceInfo{ID: "PHONE-2@peer", Platform: "android"}
	c.put("peer sub /v1/devices?scope=local", fanoutResult{hub: "peer", body: listing(phone, other)})
	one, _ := json.Marshal(daemon.DeviceResult{Envelope: daemon.Envelope{OK: true}, Device: daemon.DeviceInfo{ID: "PHONE-3@peer", Address: &daemon.DeviceAddress{IPv4: "192.0.2.71"}}})
	c.put("peer sub /v1/devices/PHONE-3?scope=local", fanoutResult{hub: "peer", body: one})
	// A lease listing that happened to carry the field is no device listing.
	c.put("peer sub /v1/leases?scope=local", fanoutResult{hub: "peer", body: listing(daemon.DeviceInfo{Address: &daemon.DeviceAddress{IPv4: "192.0.2.72"}})})
	c.put("peer sub /v1/devices/PHONE-3/info?", fanoutResult{hub: "peer", body: one})

	got := map[string]bool{}
	for _, ip := range c.deviceAddrs() {
		got[ip.String()] = true
	}
	if len(got) != 2 || !got["192.0.2.70"] || !got["192.0.2.71"] {
		t.Fatalf("device addresses %v", got)
	}
	c.put("peer sub /v1/devices?scope=local", fanoutResult{hub: "peer", body: listing(other)})
	for _, ip := range c.deviceAddrs() {
		if ip.Equal(net.ParseIP("192.0.2.70")) {
			t.Fatal("a newer listing without the phone kept its address")
		}
	}
	c.drop("peer")
	if addrs := c.deviceAddrs(); len(addrs) != 0 {
		t.Fatalf("a dropped peer's addresses %v", addrs)
	}
}
