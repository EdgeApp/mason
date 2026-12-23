package hub

// cluster_harness_test.go: in-process cluster-mode hubs. Each is a real
// daemon.Server (hub mode, mock driver) with an admin socket, a front
// socket whose principals a test verifier reads in clear
// ("sub|role|perm,perm"), and a cluster mesh on 127.0.0.1:0 whose
// credentials come from a test CA (hubtest.ClusterCA).

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
	"github.com/devicelab-dev/maestro-runner/pkg/hubd"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

const testMasonVersion = "1.4.2"

// clusterHomes notes the tests whose cluster hubs have their own home.
var clusterHomes sync.Map

// clusterHub is a cluster-mode test hub.
type clusterHub struct {
	*testHub
	dir  string
	ca   *hubtest.ClusterCA
	leaf hubtest.MeshLeaf
}

type clusterOpt func(*Config, *daemon.Config, *Mesh)

// withTransport registers t as via on the hub's mesh.
func withTransport(via string, t Transport) clusterOpt {
	return func(_ *Config, _ *daemon.Config, m *Mesh) {
		if m != nil {
			m.RegisterTransport(via, t)
		}
	}
}

// withMasonVersion runs the hub as Mason v.
func withMasonVersion(v string) clusterOpt {
	return func(c *Config, _ *daemon.Config, m *Mesh) {
		if m == nil {
			c.MasonVersion = v
		}
	}
}

// testVerify reads the test front socket's principals: sub|role|perms.
func testVerify(_ []byte, node, header string, _ time.Time) (*daemon.Principal, error) {
	parts := strings.Split(header, "|")
	if len(parts) != 3 && len(parts) != 4 {
		return nil, fmt.Errorf("bad test principal %q", header)
	}
	perms := []string{}
	if parts[2] != "" {
		perms = strings.Split(parts[2], ",")
	}
	p := &daemon.Principal{Sub: parts[0], Role: parts[1], Perms: perms, Node: node}
	if len(parts) == 4 {
		p.HolderID = parts[3]
	}
	return p, nil
}

// principalHeader is a test principal with perms.
func principalHeader(sub string, perms ...string) string {
	return sub + "|developer|" + strings.Join(perms, ",")
}

func clusterConfig(name string) Config {
	return Config{Cluster: true, Name: name, Version: "test", MasonVersion: testMasonVersion, MeshListen: "127.0.0.1:0",
		PingEvery: 100 * time.Millisecond, BackoffMin: 20 * time.Millisecond, BackoffMax: 200 * time.Millisecond,
		DialTimeout: 2 * time.Second, FanoutTimeout: time.Second, CacheFor: 2 * time.Second, BulkRetry: 200 * time.Millisecond}
}

// shortDir is a private temporary directory short enough for unix sockets.
func shortDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "hc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

// startClusterHub runs a cluster-mode hub sharing devs; it has no cluster
// until a test pushes one.
func startClusterHub(t *testing.T, ca *hubtest.ClusterCA, name string, devs []daemon.DeviceInfo, opts ...clusterOpt) *clusterHub {
	t.Helper()
	// Each test's hubs get a home of their own: the package's shared one
	// would carry one test's lease journals into the next.
	if _, set := clusterHomes.LoadOrStore(t, true); !set {
		setupHome(t)
	}
	dir := shortDir(t)
	mcfg := clusterConfig(name)
	var ids []string
	for _, d := range devs {
		ids = append(ids, d.ID)
	}
	dcfg := daemon.Config{Name: name, Hub: &hubd.Server{}, HubName: name, Socket: filepath.Join(dir, "admin.sock"),
		FrontSocket: filepath.Join(dir, "front.sock"), PrincipalKey: []byte("k"), VerifyPrincipal: testVerify,
		MeshForwarding: true, DeviceConfig: daemontest.DeviceConfig(t, ids...)}
	for _, o := range opts {
		o(&mcfg, &dcfg, nil)
	}
	h := &testHub{t: t, name: name, done: make(chan error, 1)}
	mcfg.Logf = func(format string, args ...any) {
		h.logMu.Lock()
		h.logs = append(h.logs, fmt.Sprintf(format, args...))
		h.logMu.Unlock()
	}
	h.mesh = New(mcfg)
	h.mesh.RegisterTransport(ViaDirect, Direct{})
	for _, o := range opts {
		o(&mcfg, &dcfg, h.mesh)
	}
	dcfg.Mesh = &hookedMesh{Mesh: h.mesh, h: h}
	rw := &readyWriter{line: make(chan string, 1)}
	dcfg.Ready = rw
	deps := daemon.Deps{
		Version: "test",
		NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			info := daemon.DriverInfo{DriverName: "mock", Device: report.Device{ID: id}, Platform: "mock", Kind: "device"}
			return mock.New(mock.Config{Platform: "mock", DeviceID: id}), info, func() {}, nil
		},
		ListDevices: func(platform string) []daemon.DeviceInfo {
			h.lists.Add(1)
			var out []daemon.DeviceInfo
			for _, d := range devs {
				if platform == "" || d.Platform == platform {
					out = append(out, d)
				}
			}
			return out
		},
	}
	h.srv = daemon.New(dcfg, deps)
	go func() { h.done <- h.srv.Run(context.Background()) }()
	select {
	case line := <-rw.line:
		if !strings.HasPrefix(line, "READY") {
			t.Fatalf("hub %s: %s", name, line)
		}
		t.Cleanup(h.stop)
	case err := <-h.done:
		t.Fatalf("hub %s exited: %v", name, err)
	case <-time.After(10 * time.Second):
		t.Fatalf("hub %s: no READY", name)
	}
	ch := &clusterHub{testHub: h, dir: dir, ca: ca}
	if ca != nil {
		ch.leaf = ca.Issue(t, name, hubtest.LeafOptions{})
	}
	return ch
}

// set pushes the hub a cluster: its leaf and the peers.
func (h *clusterHub) set(peers []ClusterPeer, revoked ...string) *daemon.Error {
	return h.mesh.SetCluster(ClusterConfig{CA: h.ca.Cert, Certificate: h.leaf.TLS, Peers: peers, Revoked: revoked})
}

// mustSet is set that fails the test on a refusal.
func (h *clusterHub) mustSet(peers []ClusterPeer, revoked ...string) {
	h.t.Helper()
	if e := h.set(peers, revoked...); e != nil {
		h.t.Fatalf("%s: SetCluster: %s", h.name, e.Message)
	}
}

// bind pushes the hub its cluster with no peers, so its listener is bound.
func (h *clusterHub) bind() { h.mustSet(nil) }

// peer is h as another member lists it.
func (h *clusterHub) peer() ClusterPeer {
	return ClusterPeer{Name: h.name, Addr: "https://" + h.mesh.meshListenAddr(), Version: h.mesh.cfg.MasonVersion, Via: ViaDirect}
}

// linkAll binds every hub, then gives each the others as peers.
func linkAll(t *testing.T, hubs ...*clusterHub) {
	t.Helper()
	for _, h := range hubs {
		h.bind()
	}
	for _, h := range hubs {
		var peers []ClusterPeer
		for _, o := range hubs {
			if o != h {
				peers = append(peers, o.peer())
			}
		}
		h.mustSet(peers)
	}
	// Each pair settles on the link the lower name dialed: a link the
	// higher name dialed may still be replaced by it.
	for _, h := range hubs {
		for _, o := range hubs {
			if o == h {
				continue
			}
			want := h.name < o.name
			waitFor(t, h.name+"'s link to "+o.name+", dialed by the lower name", func() bool {
				l, e := h.mesh.link(o.name)
				return e == nil && l.outbound == want
			})
		}
	}
}

// front sends a request to the hub's front socket as principal.
func (h *clusterHub) front(t *testing.T, method, path, principal string, body any, hdr ...string) (int, []byte) {
	t.Helper()
	return unixDo(t, filepath.Join(h.dir, "front.sock"), method, path, body, append([]string{daemon.HeaderPrincipal, principal}, hdr...)...)
}

// admin sends a request to the hub's admin socket.
func (h *clusterHub) admin(t *testing.T, method, path string, body any, hdr ...string) (int, []byte) {
	t.Helper()
	return unixDo(t, filepath.Join(h.dir, "admin.sock"), method, path, body, hdr...)
}

func unixDo(t *testing.T, sock, method, path string, body any, hdr ...string) (int, []byte) {
	t.Helper()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", sock)
	}}}
	defer c.CloseIdleConnections()
	var r io.Reader
	switch b := body.(type) {
	case nil:
	case []byte:
		r = bytes.NewReader(b)
	default:
		data, _ := json.Marshal(b)
		r = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, "http://engine"+path, r)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, data
}

// status is the hub's GET /v1/hub, from its admin socket.
func (h *clusterHub) status(t *testing.T) daemon.HubStatus {
	t.Helper()
	code, body := h.admin(t, "GET", "/v1/hub", nil)
	var res daemon.HubStatusResult
	if code != 200 || json.Unmarshal(body, &res) != nil {
		t.Fatalf("GET /v1/hub: %d %s", code, body)
	}
	return res.Hub
}

// peerStatus is the status of peer at h.
func (h *clusterHub) peerStatus(t *testing.T, peer string) (daemon.HubPeer, bool) {
	t.Helper()
	for _, p := range h.status(t).Peers {
		if p.Name == peer {
			return p, true
		}
	}
	return daemon.HubPeer{}, false
}

// waitFor polls cond for up to 10 s.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// peerCertOf is the certificate peer presents on h's live link.
func peerCertOf(t *testing.T, h *clusterHub, peer string) *x509.Certificate {
	t.Helper()
	l := waitLinked(t, h.testHub, peer)
	return l.peerCert
}
