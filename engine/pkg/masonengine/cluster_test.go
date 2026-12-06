package masonengine

import (
	"encoding/json"
	"encoding/pem"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

const testMason = "1.4.2"

// clusterBody is a PUT /v1/hub/cluster body for the engine named name.
func clusterBody(ca *hubtest.ClusterCA, leaf hubtest.MeshLeaf, name string, peers ...hub.ClusterPeer) map[string]any {
	if peers == nil {
		peers = []hub.ClusterPeer{}
	}
	return map[string]any{"name": name, "ca": string(ca.PEM), "certificate": string(leaf.CertPEM), "key": string(leaf.KeyPEM),
		"peers": peers, "revoked": []string{}}
}

func meshEngine(t *testing.T, listen string) *engine {
	t.Helper()
	e := startEngine(t, func(o *Options) { o.MeshListen, o.MasonVersion = listen, testMason }, "")
	if line := e.ready(); !strings.HasPrefix(line, "READY") {
		t.Fatalf("startup: %q", line)
	}
	return e
}

func (e *engine) hubStatus() daemon.HubStatus {
	e.t.Helper()
	a := e.admin("GET", "/v1/hub", nil)
	raw, _ := json.Marshal(a.body)
	var res daemon.HubStatusResult
	if a.status != 200 || json.Unmarshal(raw, &res) != nil {
		e.t.Fatalf("GET /v1/hub: %+v", a)
	}
	return res.Hub
}

func TestHubCluster_Route(t *testing.T) {
	e := meshEngine(t, "127.0.0.1:0")
	ca := hubtest.NewClusterCA(t)
	leaf := ca.Issue(t, "scratch", hubtest.LeafOptions{})
	// Before a push: no listener, cluster mode, no mDNS.
	st := e.hubStatus()
	if st.MDNS || st.Cluster == nil || st.Cluster.Listen != "" || st.Cluster.Certificate != nil {
		t.Fatalf("before: %+v %+v", st, st.Cluster)
	}
	// The front socket refuses the route.
	if a := e.call(e.opts.FrontSocket, "PUT", "/v1/hub/cluster", e.header("key:7", "admin", daemon.TestDevicePerms...), clusterBody(ca, leaf, "scratch")); a.status != 403 ||
		a.message() != daemon.HubClusterAdminOnly {
		t.Fatalf("front: %+v", a)
	}
	// Each refusal names its reason.
	other := hubtest.NewClusterCA(t)
	expired := ca.Issue(t, "scratch", hubtest.LeafOptions{NotBefore: time.Now().Add(-2 * time.Hour), NotAfter: time.Now().Add(-time.Hour)})
	wrongKey := clusterBody(ca, leaf, "scratch")
	wrongKey["key"] = string(ca.Issue(t, "scratch", hubtest.LeafOptions{}).KeyPEM)
	notCA := clusterBody(ca, leaf, "scratch")
	notCA["ca"] = "junk"
	noKey := clusterBody(ca, leaf, "scratch")
	delete(noKey, "key")
	for name, c := range map[string]struct {
		body any
		want string
	}{
		"another CA":    {clusterBody(ca, other.Issue(t, "scratch", hubtest.LeafOptions{}), "scratch"), "does not chain to the cluster CA"},
		"key mismatch":  {wrongKey, "the key does not match the mesh certificate"},
		"wrong name":    {clusterBody(ca, ca.Issue(t, "lab", hubtest.LeafOptions{}), "scratch"), `names node "lab"; this engine is "scratch"`},
		"other node":    {clusterBody(ca, leaf, "lab"), `the cluster is for node "lab"; this engine is "scratch"`},
		"expired":       {clusterBody(ca, expired, "scratch"), "the mesh certificate expired at"},
		"bad peer name": {clusterBody(ca, leaf, "scratch", hub.ClusterPeer{Name: "Bad"}), `peer name "Bad"`},
		"bad CA":        {notCA, "ca: not a PEM certificate"},
		"no key":        {noKey, "a cluster needs ca, certificate and key"},
		"bad JSON":      {"[", "invalid JSON body"},
	} {
		a := e.admin("PUT", "/v1/hub/cluster", c.body)
		if a.status != 400 || a.code() != "USAGE" || !strings.Contains(a.message(), c.want) {
			t.Errorf("%s: %+v", name, a)
		}
	}
	if st := e.hubStatus(); st.Cluster.Listen != "" {
		t.Fatal("a refused push bound the listener")
	}
	// A valid push applies: the listener, the CA and the certificate.
	a := e.admin("PUT", "/v1/hub/cluster", clusterBody(ca, leaf, "scratch", hub.ClusterPeer{Name: "lab", Version: testMason}))
	if a.status != 200 {
		t.Fatalf("apply: %+v", a)
	}
	st = e.hubStatus()
	if st.Cluster.Listen == "" || st.Cluster.CAFingerprint != hub.CAFingerprint(ca.Cert) || st.Cluster.Certificate.Serial != leaf.Serial ||
		len(st.Peers) != 1 || st.Peers[0].Name != "lab" || st.MDNS {
		t.Fatalf("after: %+v %+v", st, st.Cluster)
	}
	listen := st.Cluster.Listen
	if c, err := net.DialTimeout("tcp", listen, time.Second); err != nil {
		t.Fatalf("the listener: %v", err)
	} else {
		_ = c.Close()
	}
	// {} clears it.
	if a := e.admin("PUT", "/v1/hub/cluster", map[string]any{}); a.status != 200 {
		t.Fatalf("clear: %+v", a)
	}
	if st := e.hubStatus(); st.Cluster.Listen != "" || len(st.Peers) != 0 || st.Cluster.Certificate != nil {
		t.Fatalf("cleared: %+v", st.Cluster)
	}
	if c, err := net.DialTimeout("tcp", listen, time.Second); err == nil {
		_ = c.Close()
		t.Fatal("the listener still answers")
	}
}

// TestHubCluster_FailedBind: a taken mesh port refuses the push with
// HUB_RUNNING and applies nothing; the next push after it is free binds.
func TestHubCluster_FailedBind(t *testing.T) {
	held, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := held.Addr().String()
	e := meshEngine(t, addr)
	ca := hubtest.NewClusterCA(t)
	body := clusterBody(ca, ca.Issue(t, "scratch", hubtest.LeafOptions{}), "scratch",
		hub.ClusterPeer{Name: "lab", Addr: "https://127.0.0.1:1", Version: testMason})
	a := e.admin("PUT", "/v1/hub/cluster", body)
	if a.status != 409 || a.code() != "HUB_RUNNING" || !strings.HasPrefix(a.message(), "mesh listener "+addr+": ") || !strings.Contains(a.message(), "address already in use") {
		t.Fatalf("taken: %+v", a)
	}
	st := e.hubStatus()
	if st.Cluster.Error != a.message() || st.Cluster.Listen != "" || st.Cluster.Certificate != nil || len(st.Peers) != 0 {
		t.Fatalf("after the refusal: %+v %+v", st.Cluster, st.Peers)
	}
	_ = held.Close()
	if a := e.admin("PUT", "/v1/hub/cluster", body); a.status != 200 {
		t.Fatalf("free: %+v", a)
	}
	if st := e.hubStatus(); st.Cluster.Error != "" || st.Cluster.Listen != addr {
		t.Fatalf("bound: %+v", st.Cluster)
	}
}

func TestDecodeCluster(t *testing.T) {
	if c, e := DecodeCluster(nil, "n"); e != nil || c.CA != nil {
		t.Fatalf("empty: %v", e)
	}
	if c, e := DecodeCluster([]byte(" {} "), "n"); e != nil || c.CA != nil {
		t.Fatalf("{}: %v", e)
	}
	ca := hubtest.NewClusterCA(t)
	leaf := ca.Issue(t, "n", hubtest.LeafOptions{})
	raw, _ := json.Marshal(clusterBody(ca, leaf, "n", hub.ClusterPeer{Name: "p", Addr: "https://h:1", Version: "1.0.0", Via: "direct"}))
	c, e := DecodeCluster(raw, "n")
	if e != nil || c.CA == nil || c.Certificate.Leaf == nil || len(c.Peers) != 1 || c.Peers[0].Via != "direct" {
		t.Fatalf("decode: %v %+v", e, c)
	}
	notCert := clusterBody(ca, leaf, "n")
	notCert["certificate"] = string(ca.PEM)
	notCert["key"] = string(leaf.KeyPEM)
	raw, _ = json.Marshal(notCert)
	if _, e := DecodeCluster(raw, "n"); e == nil {
		t.Fatal("a CA as the certificate with another key")
	}
	bad := clusterBody(ca, leaf, "n")
	bad["certificate"] = "junk"
	raw, _ = json.Marshal(bad)
	if _, e := DecodeCluster(raw, "n"); e == nil || !strings.Contains(e.Message, "certificate and key") {
		t.Fatalf("junk certificate: %v", e)
	}
	caCert := clusterBody(ca, leaf, "n")
	caCert["ca"] = string(leaf.KeyPEM)
	raw, _ = json.Marshal(caCert)
	if _, e := DecodeCluster(raw, "n"); e == nil || !strings.Contains(e.Message, "ca:") {
		t.Fatalf("a key as the CA: %v", e)
	}
}

type failingBody struct{}

func (failingBody) Read([]byte) (int, error) { return 0, errors.New("body cut") }

func TestClusterHandler_Errors(t *testing.T) {
	m := hub.New(hub.Config{Cluster: true, Name: "n", MasonVersion: testMason, MeshListen: "127.0.0.1:0"})
	defer m.Close()
	h := ClusterHandler(m, "n")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/hub/cluster", failingBody{}))
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "body cut") {
		t.Fatalf("a failed read: %d %s", rec.Code, rec.Body.String())
	}
	ca := hubtest.NewClusterCA(t)
	body := clusterBody(ca, ca.Issue(t, "n", hubtest.LeafOptions{}), "n")
	body["ca"] = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("not DER")}))
	raw, _ := json.Marshal(body)
	if _, e := DecodeCluster(raw, "n"); e == nil || !strings.HasPrefix(e.Message, "ca: ") {
		t.Fatalf("bad DER: %v", e)
	}
}
