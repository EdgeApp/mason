package hub

import (
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

// withDeviceFarm gives h's daemon the stub provider and announces it, as
// Mason's engine does after its master's push.
func withDeviceFarm(h *clusterHub) {
	h.srv.SetCloud(daemon.CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){
		"devicefarm": func() (cloudprov.RemoteProvider, error) { return stubProvider{}, nil },
	}, MaxDevices: 2, Budget: daemon.CloudBudget{Open: true}})
	h.mesh.SetCloud([]string{"devicefarm"})
}

// routesTo waits until h's launch routing rule picks want ("" for none).
func routesTo(t *testing.T, h *clusterHub, want string) {
	t.Helper()
	waitFor(t, h.name+" routing cloud requests to "+want, func() bool {
		got, e := h.mesh.routeCloud("", "devicefarm")
		if want == "" {
			return e != nil && strings.Contains(e.Message, "no hub in this mesh has Device Farm credentials")
		}
		return e == nil && got == want
	})
}

// SetCloud reaches a linked peer in a cloud frame and a new one in the
// hello; SetCloud(nil) takes it back.
func TestCluster_SetCloud(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	routesTo(t, a, "")
	withDeviceFarm(b)
	routesTo(t, a, "b")
	if got, e := b.mesh.routeCloud("", "devicefarm"); e != nil || got != "b" {
		t.Fatalf("b routes to %q %v", got, e)
	}
	if p, _ := a.peerStatus(t, "b"); len(p.Cloud) != 1 || p.Cloud[0] != "devicefarm" {
		t.Fatalf("a's status of b: %+v", p)
	}
	// A node that links later learns it from b's hello.
	c := startClusterHub(t, ca, "c", testDevices("c-"))
	linkAll(t, a, b, c)
	routesTo(t, c, "b")
	b.mesh.SetCloud(nil)
	routesTo(t, a, "")
	routesTo(t, c, "")
	// The links stay.
	if _, e := a.mesh.link("b"); e != nil {
		t.Fatal("a's link to b closed")
	}
}

// testDevices.cloud: the entry node refuses a principal without it before
// it routes a cloud request, and the serving node refuses a forwarded one.
// The cloud admin routes are never served remotely.
func TestCluster_CloudPermission(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	withDeviceFarm(b)
	routesTo(t, a, "b")
	without := principalHeader("key:7", "testDevices.read", "testDevices.lease")
	with := principalHeader("key:7", "testDevices.read", "testDevices.lease", "testDevices.cloud")
	catalogs, sessions, leases := b.count("GET /v1/catalog"), b.count("GET /v1/providers/devicefarm/sessions"), b.count("POST /v1/leases")
	for _, c := range []struct {
		method, path string
		body         any
	}{
		{"GET", "/v1/catalog?location=cloud", nil},
		{"GET", "/v1/catalog?location=cloud&hub=b", nil},
		{"GET", "/v1/providers/devicefarm/sessions", nil},
		{"POST", "/v1/leases", map[string]any{"select": map[string]any{"location": "cloud", "platform": "android"}}},
	} {
		code, body := a.front(t, c.method, c.path, without, c.body)
		if code != 403 || !strings.Contains(string(body), daemon.CloudPermMessage) {
			t.Fatalf("%s %s without testDevices.cloud: %d %s", c.method, c.path, code, body)
		}
	}
	if b.count("GET /v1/catalog") != catalogs || b.count("GET /v1/providers/devicefarm/sessions") != sessions || b.count("POST /v1/leases") != leases {
		t.Fatal("a refused request reached b")
	}
	if code, body := a.front(t, "GET", "/v1/catalog?location=cloud", with, nil); code != 200 || !strings.Contains(string(body), "Google Pixel 8") {
		t.Fatalf("the cloud catalog with testDevices.cloud: %d %s", code, body)
	}
	if code, body := a.front(t, "GET", "/v1/providers/devicefarm/sessions", with, nil); code != 200 {
		t.Fatalf("sessions with testDevices.cloud: %d %s", code, body)
	}
	// A local catalog needs nothing new.
	if code, _ := a.front(t, "GET", "/v1/devices", without, nil); code != 200 {
		t.Fatalf("local devices: %d", code)
	}
	// The serving node checks a forwarded principal too.
	l := waitLinked(t, a.testHub, "b")
	fwdWithout := &daemon.ForwardedPrincipal{Sub: "key:7", Role: "developer", Perms: []string{"testDevices.read", "testDevices.lease"}, Entry: "a"}
	fwdWith := &daemon.ForwardedPrincipal{Sub: "key:7", Role: "developer", Perms: daemon.TestDevicePerms, Entry: "a"}
	if code, body := roundTrip(t, l, "GET", "/v1/catalog", "location=cloud", fwdWithout, ""); code != 403 || !strings.Contains(body, daemon.CloudPermMessage) {
		t.Fatalf("forwarded without: %d %s", code, body)
	}
	if code, body := roundTrip(t, l, "GET", "/v1/catalog", "location=cloud", fwdWith, ""); code != 200 {
		t.Fatalf("forwarded with: %d %s", code, body)
	}
	if code, body := roundTrip(t, l, "POST", "/v1/leases", "", fwdWithout, `{"select":{"location":"cloud","platform":"android","hub":"b"}}`); code != 403 ||
		!strings.Contains(body, daemon.CloudPermMessage) {
		t.Fatalf("forwarded lease without: %d %s", code, body)
	}
	// /v1/cloud/… is the admin socket's alone.
	for _, path := range []string{"/v1/cloud", "/v1/cloud/devicefarm", "/v1/cloud/devicefarm/budget"} {
		if code, body := a.front(t, "PUT", path, with, map[string]any{}); code != 403 || !strings.Contains(string(body), daemon.CloudAdminOnly) {
			t.Fatalf("front PUT %s: %d %s", path, code, body)
		}
		if code, body := roundTrip(t, l, "PUT", path, "", fwdWith, `{}`); code != 403 || !strings.Contains(body, daemon.CloudAdminOnly) {
			t.Fatalf("forwarded PUT %s: %d %s", path, code, body)
		}
	}
	// The admin socket reaches the daemon (no CloudAdmin here: no route).
	if code, body := a.admin(t, "GET", "/v1/cloud/devicefarm", nil); code == 403 {
		t.Fatalf("admin: %d %s", code, body)
	}
}

// A maestro-d-hub's TCP listener refuses /v1/cloud/… as the cluster's
// remote listeners do.
func TestRouter_CloudAdminRefusedOverTCP(t *testing.T) {
	a, _ := twoHubs(t)
	for _, path := range []string{"/v1/cloud", "/v1/cloud/devicefarm"} {
		if code, body := a.do(t, "PUT", path, map[string]any{}); code != 403 || !strings.Contains(string(body), daemon.CloudAdminOnly) {
			t.Fatalf("TCP PUT %s: %d %s", path, code, body)
		}
	}
}

// A SetCloud that runs after a link's hello went out and before the link
// registers still reaches the peer: registerLink sends the cloud frame the
// SetCloud skipped.
func TestCluster_SetCloudBetweenHelloAndRegister(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	var once sync.Once
	hook := func(l *Link) {
		if l.peer != "a" {
			return
		}
		once.Do(func() {
			l.cloudMu.Lock()
			sent := l.sentCloud
			l.cloudMu.Unlock()
			if len(sent) != 0 {
				t.Errorf("b's hello to a carried %v", sent)
			}
			b.srv.SetCloud(daemon.CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){
				"devicefarm": func() (cloudprov.RemoteProvider, error) { return stubProvider{}, nil },
			}, MaxDevices: 2, Budget: daemon.CloudBudget{Open: true}})
			b.mesh.SetCloud([]string{"devicefarm"})
		})
	}
	b.mesh.beforeRegister.Store(&hook)
	linkAll(t, a, b)
	routesTo(t, a, "b")
}
