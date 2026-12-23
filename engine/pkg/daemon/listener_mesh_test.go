package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

// The mesh kind: a forwarded principal becomes the request's caller, its
// unknown permission names dropped, its node the entry, its request id the
// principal's own; with none the caller is remote with no principal. No
// bearer is checked and the API version is not compared.
func TestListener_MeshCaller(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	var n int32
	s := New(Config{Name: "meshkind", Hub: NewTestHub(), HubName: "b", Token: "tok"}, testDeps(&n, 0))
	var c Caller
	var rid string
	var p *Principal
	h := s.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, rid, p = CallerFrom(r.Context()), r.Header.Get(HeaderRequestID), RequestPrincipal(r.Context())
		WriteJSON(w, http.StatusOK, Envelope{OK: true})
	}), listenMesh)
	call := func(fp *ForwardedPrincipal, id string) int {
		req := httptest.NewRequest(http.MethodGet, "/v1/status", nil)
		req.RemoteAddr = "hub a"
		if id != "" {
			req.Header.Set(HeaderRequestID, id)
		}
		if fp != nil {
			req = req.WithContext(WithForwardedPrincipal(req.Context(), fp))
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	fp := &ForwardedPrincipal{Sub: "key:7", Role: "developer", Perms: []string{"future.perm", PermTestDevicesShell, PermTestDevicesRead}, Entry: "a"}
	if code := call(fp, "x"); code != 200 {
		t.Fatalf("with a principal: %d", code)
	}
	if !c.Remote || !c.AllowShell || c.Addr != "principal key:7 via node a" || c.Principal == nil || c.Principal.Node != "a" ||
		strings.Join(c.Principal.Perms, ",") != PermTestDevicesRead+","+PermTestDevicesShell || rid != "key:7/x" || p != c.Principal {
		t.Fatalf("caller %+v %+v %q", c, c.Principal, rid)
	}
	if DescribeCaller(c) != "principal key:7" {
		t.Fatalf("describe %q", DescribeCaller(c))
	}
	// The entry's frontAuth already made it the principal's own.
	if call(&ForwardedPrincipal{Sub: "key:7", Role: "developer", Perms: []string{PermTestDevicesRead}, Entry: "a"}, "key:7/y"); rid != "key:7/y" || c.AllowShell {
		t.Fatalf("an id already the principal's: %q %+v", rid, c)
	}
	if code := call(nil, ""); code != 200 || !c.Remote || c.Principal != nil || c.AllowShell || c.Addr != "hub a" || p != nil {
		t.Fatalf("no principal: %d %+v", code, c)
	}
	// Forward and its nil.
	if (*Principal)(nil).Forward("a") != nil {
		t.Fatal("nil Forward")
	}
	if f := (&Principal{Sub: "s", Role: "r", Perms: []string{"x"}, Node: "n"}).Forward("e"); f.Sub != "s" || f.Entry != "e" || f.Perms[0] != "x" {
		t.Fatalf("Forward: %+v", f)
	}
	// The holder id crosses with the principal, in the frame's JSON; an
	// older peer's frame has none, and a malformed one is dropped.
	const hid = "hs_0123456789abcdefghijklmnop"
	for frame, want := range map[string]string{
		`{"sub":"key:7","role":"developer","perms":[],"entry":"a","hid":"` + hid + `"}`: hid,
		`{"sub":"key:7","role":"developer","perms":[],"entry":"a"}`:                     "",
		`{"sub":"key:7","role":"developer","perms":[],"entry":"a","hid":"hs_X"}`:        "",
	} {
		var fp ForwardedPrincipal
		if err := json.Unmarshal([]byte(frame), &fp); err != nil {
			t.Fatal(err)
		}
		if code := call(&fp, ""); code != 200 || p.HolderID != want {
			t.Fatalf("%s: %d, holder id %q", frame, code, p.HolderID)
		}
	}
	if f := (&Principal{Sub: "s", HolderID: hid}).Forward("e"); f.HolderID != hid {
		t.Fatalf("Forward: %+v", f)
	}
	if ForwardedPrincipalFrom(context.Background()) != nil || RequestPrincipal(context.Background()) != nil {
		t.Fatal("empty context")
	}
}

// forwardingMesh is a fakeMesh that serves forwarded requests.
type forwardingMesh struct {
	fakeMesh
	local http.Handler
}

func (f *forwardingMesh) ForwardedHandler(local http.Handler) http.Handler {
	f.local = local
	return local
}

// PUT /v1/hub/cluster is served on the unix socket only; MeshForwarding
// hands the mesh the daemon's handler of the mesh kind.
func TestListener_HubClusterAndForwarding(t *testing.T) {
	home := shortTemp(t)
	t.Setenv(EnvHome, filepath.Join(home, "home"))
	var n int32
	applied := 0
	cluster := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		applied++
		WriteJSON(w, http.StatusOK, Envelope{OK: true})
	})
	cfg := Config{Name: "clu", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify, HubCluster: cluster}
	s := New(cfg, testDeps(&n, 0))
	put := func(h http.Handler) (int, string) {
		req := httptest.NewRequest(http.MethodPut, "/v1/hub/cluster", strings.NewReader("{}"))
		req.Header.Set(HeaderPrincipal, goodPrincipal)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}
	if code, _ := put(s.Handler()); code != 200 || applied != 1 {
		t.Fatalf("unix: %d %d", code, applied)
	}
	for name, h := range map[string]http.Handler{"front": s.FrontHandler(), "tcp": s.TCPHandler(), "mesh": s.MeshHandler()} {
		if code, body := put(h); code != 403 || !strings.Contains(body, HubClusterAdminOnly) || applied != 1 {
			t.Fatalf("%s: %d %s", name, code, body)
		}
	}
	// A daemon without the route answers it as no route.
	bare := New(Config{Name: "bare2", Hub: NewTestHub()}, testDeps(&n, 0))
	if code, body := put(bare.Handler()); code == 200 || !strings.Contains(body, "no route") && !strings.Contains(body, "USAGE") {
		t.Fatalf("bare: %d %s", code, body)
	}

	// MeshForwarding needs a forwarding mesh.
	plain := New(Config{HubProcess: true, Hub: NewTestHub(), Socket: filepath.Join(home, "a.sock"), MeshForwarding: true, Mesh: &fakeMesh{}}, testDeps(&n, 0))
	if err := plain.Run(context.Background()); err == nil || !strings.Contains(err.Error(), "forwarded requests") {
		t.Fatalf("plain mesh: %v", err)
	}
	fm := &forwardingMesh{}
	ready := &syncBuf{}
	fs := New(Config{HubProcess: true, Hub: NewTestHub(), HubName: "scratch", Socket: filepath.Join(home, "b.sock"), MeshForwarding: true,
		Mesh: fm, Ready: ready}, testDeps(&n, 0))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- fs.Run(ctx) }()
	waitReady(t, ready, "READY")
	if fm.local == nil {
		t.Fatal("no forwarded handler")
	}
	cancel()
	<-done
}

// The principal's address and label cross the mesh: Forward copies them,
// the owner's meshCaller keeps them (the label cleaned as a lease label),
// a peer frame without them still decodes, and the owner's record carries
// the entry node.
func TestListener_MeshPrincipalAddrAndLabel(t *testing.T) {
	p := &Principal{Sub: "key:7", Role: "developer", Perms: []string{PermTestDevicesRead}, Node: "a", Addr: "192.0.2.10", Label: "e3"}
	fp := p.Forward("a")
	if fp.Addr != "192.0.2.10" || fp.Label != "e3" || fp.Entry != "a" {
		t.Fatalf("forward: %+v", fp)
	}
	data, _ := json.Marshal(fp)
	var back ForwardedPrincipal
	if err := json.Unmarshal(data, &back); err != nil || back.Addr != fp.Addr || back.Label != fp.Label {
		t.Fatalf("round trip %s: %+v %v", data, back, err)
	}
	var old ForwardedPrincipal
	if err := json.Unmarshal([]byte(`{"sub":"key:7","role":"developer","perms":["testDevices.read"],"entry":"a"}`), &old); err != nil ||
		old.Addr != "" || old.Label != "" || old.Sub != "key:7" {
		t.Fatalf("a frame without the fields: %+v %v", old, err)
	}
	env := newAuditEnv(t, &captureSink{})
	env.attach("mock-1")
	mesh := env.s.MeshHandler()
	fp.Label = "\x07 e3 \n"
	req := httptest.NewRequest(http.MethodPost, "/v1/devices/mock-1/commands/back", nil)
	req = req.WithContext(WithForwardedPrincipal(req.Context(), fp))
	rec := httptest.NewRecorder()
	mesh.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("mesh back: %d %s", rec.Code, rec.Body)
	}
	recs := env.sink.all()
	if len(recs) != 1 || recs[0].EntryNode != "a" || recs[0].Node != "n1" || recs[0].ClientLabel != "e3" ||
		recs[0].ClientAddress != "192.0.2.10" || recs[0].Principal != "key:7" {
		t.Fatalf("records: %+v", recs)
	}
}
