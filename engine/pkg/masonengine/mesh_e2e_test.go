package masonengine

// End to end: two built mason-engine serve processes in one cluster mesh,
// with mock devices and a test CA, pushed their clusters over their admin
// sockets as masond pushes them; then (relayed) engines that reach some of
// their peers only through relay sockets the test serves as masond does.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

// meshNode is one engine process of the end-to-end mesh.
type meshNode struct {
	e      *serveE2E
	name   string
	dir    string
	listen string
	cmd    *exec.Cmd
	exit   chan struct{}
}

func freePort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

func (n *meshNode) admin() string { return filepath.Join(n.dir, "engine", "admin.sock") }
func (n *meshNode) front() string { return filepath.Join(n.dir, "engine", "front.sock") }

// start runs the node's engine as Mason version, with extra flags, waiting
// for READY.
func (n *meshNode) start(version string, extra ...string) {
	t := n.e.t
	t.Helper()
	args := append([]string{"serve", "--home", filepath.Join(n.dir, "home"), "--admin-socket", n.admin(), "--front-socket", n.front(),
		"--principal-key-file", filepath.Join(n.e.dir, "key"), "--name", n.name, "--share-local",
		"--mesh-listen", n.listen, "--mason-version", version}, extra...)
	cmd := exec.Command(n.e.bin, args...)
	env := []string{}
	for _, kv := range n.e.env {
		if !strings.HasPrefix(kv, "MAESTRO_D_MOCK_DEVICES=") {
			env = append(env, kv)
		}
	}
	cmd.Env = append(env, "MAESTRO_D_MOCK_DEVICES="+n.name+"-1")
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	n.cmd, n.exit = cmd, make(chan struct{})
	lines := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(out)
		if sc.Scan() {
			lines <- sc.Text()
		}
		_, _ = io.Copy(io.Discard, out)
		_ = cmd.Wait()
		close(n.exit)
	}()
	select {
	case line := <-lines:
		if !strings.HasPrefix(line, "READY ") {
			t.Fatalf("%s: %q", n.name, line)
		}
	case <-time.After(30 * time.Second):
		t.Fatalf("%s: no READY", n.name)
	}
}

func (n *meshNode) stop() {
	if n.cmd == nil {
		return
	}
	_ = n.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-n.exit:
	case <-time.After(15 * time.Second):
		_ = n.cmd.Process.Kill()
		<-n.exit
	}
	n.cmd = nil
}

func (n *meshNode) sign(sub string, perms ...string) string {
	now := time.Now().Unix()
	return SignPrincipal(n.e.key, daemon.Principal{Sub: sub, Role: "developer", Perms: perms, Node: n.name, IssuedAt: now, Expires: now + 60})
}

func (n *meshNode) peerStatus(peer string) map[string]any {
	_, body := n.e.call(n.admin(), "GET", "/v1/hub", "", nil)
	h, _ := body["hub"].(map[string]any)
	peers, _ := h["peers"].([]any)
	for _, p := range peers {
		m := p.(map[string]any)
		if m["name"] == peer {
			return m
		}
	}
	return nil
}

func (n *meshNode) waitPeer(what string, cond func(map[string]any) bool) map[string]any {
	n.e.t.Helper()
	return n.waitPeerOf(n.other(), what, cond)
}

// waitPeerOf waits up to 15 s for n's status of peer to meet cond.
func (n *meshNode) waitPeerOf(peer, what string, cond func(map[string]any) bool) map[string]any {
	n.e.t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if p := n.peerStatus(peer); p != nil && cond(p) {
			return p
		}
		time.Sleep(50 * time.Millisecond)
	}
	n.e.t.Fatalf("%s: %s: %v", n.name, what, n.peerStatus(peer))
	return nil
}

func (n *meshNode) other() string {
	if n.name == "a" {
		return "b"
	}
	return "a"
}

// udpSockets lists the UDP sockets pid holds.
func udpSockets(t *testing.T, pid int) string {
	t.Helper()
	switch runtime.GOOS {
	case "linux":
		inodes := map[string]bool{}
		fds, _ := os.ReadDir(fmt.Sprintf("/proc/%d/fd", pid))
		for _, fd := range fds {
			if l, err := os.Readlink(fmt.Sprintf("/proc/%d/fd/%s", pid, fd.Name())); err == nil && strings.HasPrefix(l, "socket:[") {
				inodes[strings.TrimSuffix(strings.TrimPrefix(l, "socket:["), "]")] = true
			}
		}
		var held []string
		for _, f := range []string{"udp", "udp6"} {
			data, _ := os.ReadFile(fmt.Sprintf("/proc/%d/net/%s", pid, f))
			for _, line := range strings.Split(string(data), "\n")[1:] {
				fields := strings.Fields(line)
				if len(fields) > 9 && inodes[fields[9]] {
					held = append(held, f+" "+line)
				}
			}
		}
		return strings.Join(held, "\n")
	case "darwin":
		out, _ := exec.Command("lsof", "-nP", "-a", "-p", strconv.Itoa(pid), "-iUDP").CombinedOutput()
		return strings.TrimSpace(string(out))
	}
	t.Skip("no UDP socket check on " + runtime.GOOS)
	return ""
}

func TestE2E_MasonEngineMesh(t *testing.T) {
	e := newServeE2E(t)
	ca := hubtest.NewClusterCA(t)
	const v = "1.4.2"
	a := &meshNode{e: e, name: "a", dir: filepath.Join(e.dir, "a"), listen: freePort(t)}
	b := &meshNode{e: e, name: "b", dir: filepath.Join(e.dir, "b"), listen: freePort(t)}
	t.Cleanup(a.stop)
	t.Cleanup(b.stop)
	a.start(v)
	b.start(v)
	la, lb := ca.Issue(t, "a", hubtest.LeafOptions{}), ca.Issue(t, "b", hubtest.LeafOptions{})
	peer := func(n *meshNode, version string) hub.ClusterPeer {
		return hub.ClusterPeer{Name: n.name, Addr: "https://" + n.listen, Version: version, Via: hub.ViaDirect}
	}
	push := func(n *meshNode, leaf hubtest.MeshLeaf, revoked []string, peers ...hub.ClusterPeer) {
		t.Helper()
		body := clusterBody(ca, leaf, n.name, peers...)
		if revoked != nil {
			body["revoked"] = revoked
		}
		if code, res := e.call(n.admin(), "PUT", "/v1/hub/cluster", "", body); code != 200 {
			t.Fatalf("push to %s: %d %v", n.name, code, res)
		}
	}
	push(a, la, nil, peer(b, v))
	push(b, lb, nil, peer(a, v))
	a.waitPeer("linked", func(p map[string]any) bool { return p["state"] == "linked" && p["via"] == "direct" })
	b.waitPeer("linked", func(p map[string]any) bool { return p["state"] == "linked" })

	// The merged listing at each front socket.
	read := []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease}
	for _, n := range []*meshNode{a, b} {
		code, body := e.call(n.front(), "GET", "/v1/devices", n.sign("key:7", read...), nil)
		ids := fmt.Sprint(body["devices"])
		if code != 200 || !strings.Contains(ids, "a-1@a") || !strings.Contains(ids, "b-1@b") {
			t.Fatalf("%s's listing: %d %v", n.name, code, body)
		}
	}
	// A lease across: the principal holds it on the owner.
	code, body := e.call(a.front(), "POST", "/v1/leases", a.sign("key:7", read...), map[string]any{"device": "b-1@b", "holder": "e2e run"})
	lease, _ := body["lease"].(map[string]any)
	if code != 200 || lease["holder"] != "key:7" || lease["label"] != "e2e run" {
		t.Fatalf("lease across: %d %v", code, body)
	}
	_, body = e.call(b.admin(), "GET", "/v1/leases", "", nil)
	if !strings.Contains(fmt.Sprint(body["leases"]), "holder:key:7") {
		t.Fatalf("b's leases: %v", body)
	}
	// The prepare route goes to the device's node, which checks the
	// principal's testDevices.manage and answers for its mock.
	if code, body := e.call(a.front(), "POST", "/v1/devices/b-1@b/prepare", a.sign("key:7", read...), nil); code != 403 {
		t.Fatalf("prepare without manage across: %d %v", code, body)
	}
	manage := []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesManage}
	if code, body := e.call(a.front(), "POST", "/v1/devices/b-1@b/prepare", a.sign("key:1", manage...), nil); code != 400 ||
		!strings.Contains(fmt.Sprint(body), "device b-1 is not prepared") {
		t.Fatalf("prepare a mock across: %d %v", code, body)
	}
	id, _ := lease["id"].(string)
	local, _, _ := strings.Cut(id, "@")
	if code, body := e.call(a.front(), "POST", "/v1/leases/"+id+"/renew", a.sign("key:8", read...), map[string]any{}); code != 403 ||
		!strings.Contains(fmt.Sprint(body), "lease "+local+" is held by key:7") {
		t.Fatalf("key:8 renews: %d %v", code, body)
	}

	// Revocation: a drops b's link at once; lifting it relinks.
	push(a, la, []string{lb.Serial}, peer(b, v))
	a.waitPeer("revoked", func(p map[string]any) bool {
		return p["state"] == "down" && strings.Contains(fmt.Sprint(p["error"]), "certificate revoked")
	})
	push(a, la, nil, peer(b, v))
	a.waitPeer("relinked", func(p map[string]any) bool { return p["state"] == "linked" })

	if code, body := e.callLease(a.front(), "DELETE", "/v1/leases/"+id, a.sign("key:7", read...), id, nil); code != 200 {
		t.Fatalf("release across: %d %v", code, body)
	}

	// Two minors, then a major apart: b restarts as each and is pushed its
	// same list. Both read linked, a also while its own list still carries
	// b's old version, and each leases the other's device.
	listed := v
	for _, version := range []string{"1.6.0", "2.0.0"} {
		b.stop()
		b.start(version)
		push(b, lb, nil, peer(a, v))
		for _, at := range []string{listed, version} {
			push(a, la, nil, peer(b, at))
			// b's own link tells b's new process from the one that stopped.
			b.waitPeer("linked as "+version, func(p map[string]any) bool { return p["state"] == "linked" })
			st := a.waitPeer("linked with b "+version, func(p map[string]any) bool { return p["state"] == "linked" })
			if st["version"] != at {
				t.Fatalf("a lists b at %v, not %s", st["version"], at)
			}
			t.Logf("a (Mason %s) reads b (Mason %s, listed as %s): %v", v, version, at, st["state"])
		}
		listed = version
		for _, c := range []struct {
			from *meshNode
			dev  string
		}{{a, "b-1@b"}, {b, "a-1@a"}} {
			p := c.from.sign("key:9", read...)
			code, body := e.call(c.from.front(), "POST", "/v1/leases", p, map[string]any{"device": c.dev, "holder": "skewed run"})
			lease, _ := body["lease"].(map[string]any)
			if code != 200 || lease["holder"] != "key:9" {
				t.Fatalf("lease of %s from %s, b at %s: %d %v", c.dev, c.from.name, version, code, body)
			}
			id, _ := lease["id"].(string)
			if code, body := e.callLease(c.from.front(), "DELETE", "/v1/leases/"+id, p, id, nil); code != 200 {
				t.Fatalf("release of %s: %d %v", id, code, body)
			}
			t.Logf("%s leased %s as key:9 (%s) with b at Mason %s, and released it", c.from.name, c.dev, id, version)
		}
	}

	// No UDP socket in either engine: no mDNS.
	for _, n := range []*meshNode{a, b} {
		if held := udpSockets(t, n.cmd.Process.Pid); held != "" {
			t.Fatalf("%s holds UDP sockets:\n%s", n.name, held)
		}
	}

	t.Run("relayed", func(t *testing.T) {
		sub := *e
		sub.t = t
		meshRelayed(t, &sub, ca)
	})
}

// e2eRelays plays each engine's masond relay socket: it reads the peer
// line and bridges the connection to the named engine's mesh listener, as
// masond and the master do through mesh.relay.
type e2eRelays struct {
	t      *testing.T
	mu     sync.Mutex
	routes map[string]string
	dials  []string
}

// serve listens at sock as the relay socket of node from.
func (r *e2eRelays) serve(from, sock string) {
	ln, err := net.Listen("unix", sock)
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go r.bridge(from, c)
		}
	}()
}

func (r *e2eRelays) bridge(from string, c net.Conn) {
	br := bufio.NewReader(c)
	var hello struct{ Peer, Kind string }
	line, err := br.ReadBytes('\n')
	if err == nil {
		err = json.Unmarshal(line, &hello)
	}
	r.mu.Lock()
	target := r.routes[hello.Peer]
	r.dials = append(r.dials, from+">"+hello.Peer+" "+hello.Kind)
	r.mu.Unlock()
	var far net.Conn
	if err == nil && target != "" {
		far, err = net.Dial("tcp", target)
	}
	if err != nil || far == nil {
		_ = c.Close()
		return
	}
	go func() {
		_, _ = io.Copy(far, br)
		_ = far.Close()
	}()
	go func() {
		_, _ = io.Copy(c, far)
		_ = c.Close()
	}()
}

// dialed counts the relayed dials from node from to peer of kind.
func (r *e2eRelays) dialed(from, peer, kind string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, d := range r.dials {
		if d == from+">"+peer+" "+kind {
			n++
		}
	}
	return n
}

// meshRelayed: p and q reach each other directly; r reaches both only
// through the relay, and so does s, which joins later: r and s link to
// each other through it too. A lease crosses each relayed link both ways.
func meshRelayed(t *testing.T, e *serveE2E, ca *hubtest.ClusterCA) {
	const v = "1.4.2"
	relays := &e2eRelays{t: t, routes: map[string]string{}}
	nodes := map[string]*meshNode{}
	leaves := map[string]hubtest.MeshLeaf{}
	start := func(name string) *meshNode {
		n := &meshNode{e: e, name: name, dir: filepath.Join(e.dir, name), listen: freePort(t)}
		sock := filepath.Join(e.dir, name+"-relay.sock")
		relays.serve(name, sock)
		relays.mu.Lock()
		relays.routes[name] = n.listen
		relays.mu.Unlock()
		t.Cleanup(n.stop)
		n.start(v, "--mesh-relay-socket", sock)
		nodes[name], leaves[name] = n, ca.Issue(t, name, hubtest.LeafOptions{})
		return n
	}
	direct := func(n *meshNode) hub.ClusterPeer {
		return hub.ClusterPeer{Name: n.name, Addr: "https://" + n.listen, Version: v, Via: hub.ViaDirect}
	}
	relayed := func(n *meshNode) hub.ClusterPeer {
		return hub.ClusterPeer{Name: n.name, Addr: "https://relay.invalid:9330", Version: v, Via: hub.ViaRelay}
	}
	push := func(n *meshNode, peers ...hub.ClusterPeer) {
		t.Helper()
		if code, res := e.call(n.admin(), "PUT", "/v1/hub/cluster", "", clusterBody(ca, leaves[n.name], n.name, peers...)); code != 200 {
			t.Fatalf("push to %s: %d %v", n.name, code, res)
		}
	}
	linked := func(n *meshNode, peer, via string) {
		t.Helper()
		n.waitPeerOf(peer, peer+" linked via "+via, func(p map[string]any) bool { return p["state"] == "linked" && p["via"] == via })
	}
	read := []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease}
	// leaseAcross leases dev from n's front socket, checks the owner holds
	// it for the forwarded principal, and releases it.
	leaseAcross := func(n *meshNode, dev string) {
		t.Helper()
		p := n.sign("key:7", read...)
		code, body := e.call(n.front(), "POST", "/v1/leases", p, map[string]any{"device": dev, "holder": "relayed run"})
		lease, _ := body["lease"].(map[string]any)
		if code != 200 || lease["holder"] != "key:7" {
			t.Fatalf("lease of %s from %s: %d %v", dev, n.name, code, body)
		}
		id, _ := lease["id"].(string)
		_, owner, _ := strings.Cut(dev, "@")
		if _, body := e.call(nodes[owner].admin(), "GET", "/v1/leases", "", nil); !strings.Contains(fmt.Sprint(body["leases"]), "holder:key:7") {
			t.Fatalf("%s's leases: %v", owner, body)
		}
		if code, body := e.callLease(n.front(), "DELETE", "/v1/leases/"+id, p, id, nil); code != 200 {
			t.Fatalf("release of %s: %d %v", id, code, body)
		}
		t.Logf("%s leased %s across the mesh as key:7 (%s), and released it", n.name, dev, id)
	}

	p, q, r := start("p"), start("q"), start("r")
	push(p, direct(q), relayed(r))
	push(q, direct(p), relayed(r))
	push(r, relayed(p), relayed(q))
	linked(p, "q", hub.ViaDirect)
	linked(p, "r", hub.ViaRelay)
	linked(q, "r", hub.ViaRelay)
	linked(r, "p", hub.ViaRelay)
	linked(r, "q", hub.ViaRelay)
	if relays.dialed("p", "r", "control")+relays.dialed("r", "p", "control") == 0 || relays.dialed("p", "q", "control") != 0 {
		t.Fatalf("relayed dials: %v", relays.dials)
	}
	leaseAcross(p, "r-1@r")
	leaseAcross(r, "p-1@p")
	leaseAcross(q, "r-1@r")

	// s joins, relayed too: r and s link to each other through the relay.
	s := start("s")
	push(s, relayed(p), relayed(q), relayed(r))
	push(p, direct(q), relayed(r), relayed(s))
	push(q, direct(p), relayed(r), relayed(s))
	push(r, relayed(p), relayed(q), relayed(s))
	linked(r, "s", hub.ViaRelay)
	linked(s, "r", hub.ViaRelay)
	linked(s, "p", hub.ViaRelay)
	if relays.dialed("r", "s", "control")+relays.dialed("s", "r", "control") == 0 {
		t.Fatalf("relayed dials: %v", relays.dials)
	}
	leaseAcross(r, "s-1@s")
	leaseAcross(s, "r-1@r")
	relays.mu.Lock()
	t.Logf("relayed dials: %v", relays.dials)
	relays.mu.Unlock()
}
