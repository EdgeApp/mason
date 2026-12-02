package masonengine

// End to end: two built mason-engine serve processes in one cluster mesh,
// with mock devices and a test CA, pushed their clusters over their admin
// sockets as masond pushes them.

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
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

// start runs the node's engine as Mason version, waiting for READY.
func (n *meshNode) start(version string) {
	t := n.e.t
	t.Helper()
	args := []string{"serve", "--home", filepath.Join(n.dir, "home"), "--admin-socket", n.admin(), "--front-socket", n.front(),
		"--principal-key-file", filepath.Join(n.e.dir, "key"), "--name", n.name, "--share-local",
		"--mesh-listen", n.listen, "--mason-version", version}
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
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if p := n.peerStatus(n.other()); p != nil && cond(p) {
			return p
		}
		time.Sleep(50 * time.Millisecond)
	}
	n.e.t.Fatalf("%s: %s: %v", n.name, what, n.peerStatus(n.other()))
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

	// Another major: b restarts as 2.0.0 and is pushed its same list.
	b.stop()
	b.start("2.0.0")
	push(b, lb, nil, peer(a, v))
	b.waitPeer("refusing a", func(p map[string]any) bool {
		return p["state"] == "refused" && p["error"] == "refused: another major version"
	})
	a.waitPeer("refused by b", func(p map[string]any) bool {
		return p["state"] == "refused" && p["error"] == "node a runs Mason 1.4.2; this node runs 2.0.0 (another major version)"
	})
	push(a, la, nil, peer(b, "2.0.0"))
	a.waitPeer("not dialing b", func(p map[string]any) bool {
		return p["state"] == "refused" && p["error"] == "refused: another major version"
	})

	// No UDP socket in either engine: no mDNS.
	for _, n := range []*meshNode{a, b} {
		if held := udpSockets(t, n.cmd.Process.Pid); held != "" {
			t.Fatalf("%s holds UDP sockets:\n%s", n.name, held)
		}
	}
}
