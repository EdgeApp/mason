package hubd

// forward_peer.go (Mason's engine): which process a loopback connection to
// a port forward's listener comes from. A loopback listener is reachable by
// every process on the node, another lease's simulator or browser too, so a
// forward on a simulator, emulator or browser accepts a connection only
// from the leased device's own processes: its pid set, resolved when the
// forward is created (resolvePeerPIDs) and once more on a miss. A guarded
// browser's connections are the one exception: its guard makes them, in
// this process, and its record of them admits them (admitsLoopback).
//
// The check of one connection reads only the sockets of the pids in that
// set, never every process on the node: on macOS the pids' descriptors
// (proc_pidinfo PROC_PIDLISTFDS, then proc_pidfdinfo PROC_PIDFDSOCKETINFO
// on each socket), on Linux one NETLINK_SOCK_DIAG lookup by the
// connection's exact 4-tuple for its inode, then /proc/<pid>/fd of the
// set's pids. macOS's is by the two ports alone (fdOwner). The platform files (forward_peer_darwin.go,
// forward_peer_linux.go) supply the reads; the logic here is the same
// everywhere, and its tests run it on fake reads.
//
// A forward toward a simulator asks the same set the other way round:
// whether one of its processes listens on the target port (peerSet.listener),
// and whether one of them has accepted the node's connection
// (forward_dial.go). Only macOS answers it, where the simulators are.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// proc is one process of the node's process table: its pid, its parent's,
// its short name and its arguments.
type proc struct {
	pid, ppid int
	name      string
	args      []string
}

// peerTarget names the leased device's processes: a simulator by its
// UDID, an emulator by its AVD name and console port, a browser by its
// profile directory.
type peerTarget struct {
	kind    forwardKind
	udid    string
	avd     string
	console int
	profile string
}

// peerReads are the platform's reads: the process table (read only when a
// forward is created, or its set is refreshed after a miss), and whether
// any pid of a set holds the socket a connection came from.
type peerReads interface {
	// procs lists every process, with the arguments of those whose name
	// may be a root's: reading them is most of the cost.
	procs(root func(name string) bool) ([]proc, error)
	owner() socketOwner
	// listeners lists the sockets of pids that listen on TCP port port and
	// that a connection to a loopback address reaches. It reads the sockets
	// of pids only.
	listeners(ctx context.Context, pids []int, port int) ([]listenSocket, error)
}

// listenSocket is one process's hold on a listening TCP socket, and the
// loopback addresses that reach it.
type listenSocket struct {
	pid    int
	v4, v6 bool
}

// errNoListenerCheck is the answer of a platform that cannot tell which
// process listens on a port.
var errNoListenerCheck = errors.New("not supported: this platform has no simulators")

// socketOwner reports whether one of pids holds the TCP socket whose
// local end is peer and remote end is local (the device's side of a
// connection this node accepted at local from peer).
type socketOwner interface {
	owns(ctx context.Context, pids []int, peer, local netip.AddrPort) (bool, error)
}

// resolvePeerPIDs is target's pid set in table: the processes that are the
// device, and their descendants.
func resolvePeerPIDs(table []proc, t peerTarget) []int {
	var roots []int
	for _, p := range table {
		if peerRoot(p, t) {
			roots = append(roots, p.pid)
		}
	}
	if len(roots) == 0 {
		return nil
	}
	children := map[int][]int{}
	for _, p := range table {
		if p.pid != p.ppid {
			children[p.ppid] = append(children[p.ppid], p.pid)
		}
	}
	seen := map[int]bool{}
	var out []int
	queue := roots
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		if seen[pid] {
			continue
		}
		seen[pid] = true
		out = append(out, pid)
		queue = append(queue, children[pid]...)
	}
	slices.Sort(out)
	return out
}

// mayBeRoot reports whether a process called name can be one of t's roots.
// A browser's binary may have any name.
func (t peerTarget) mayBeRoot(name string) bool {
	switch t.kind {
	case fwdSimulator:
		return strings.Contains(name, "launchd_sim")
	case fwdEmulator:
		return strings.HasPrefix(name, "qemu-system")
	}
	return t.kind == fwdBrowser
}

// peerRoot reports whether p is one of target's root processes: a
// simulator's launchd_sim (its arguments name the UDID's device
// directory), an emulator's qemu (named for its AVD or its console port),
// a browser started with the lease's profile directory.
func peerRoot(p proc, t peerTarget) bool {
	switch t.kind {
	case fwdSimulator:
		return t.udid != "" && strings.Contains(p.name+" "+strings.Join(p.args, " "), "launchd_sim") && argsContain(p.args, t.udid)
	case fwdEmulator:
		if !strings.HasPrefix(p.name, "qemu-system") && !strings.HasPrefix(baseName(p.args), "qemu-system") {
			return false
		}
		for i, a := range p.args {
			next := ""
			if i+1 < len(p.args) {
				next = p.args[i+1]
			}
			switch {
			case t.avd != "" && (a == "-avd" && next == t.avd || a == "@"+t.avd):
				return true
			case t.console > 0 && a == "-port" && next == strconv.Itoa(t.console):
				return true
			}
		}
		return false
	case fwdBrowser:
		if t.profile == "" {
			return false
		}
		for _, a := range p.args {
			if v, ok := strings.CutPrefix(a, "--user-data-dir="); ok && strings.TrimRight(v, "/") == strings.TrimRight(t.profile, "/") {
				return true
			}
		}
	}
	return false
}

func argsContain(args []string, s string) bool {
	for _, a := range args {
		if strings.Contains(a, s) {
			return true
		}
	}
	return false
}

// baseName is the last path element of args[0], or "".
func baseName(args []string) string {
	if len(args) == 0 {
		return ""
	}
	a := args[0]
	if i := strings.LastIndexByte(a, '/'); i >= 0 {
		a = a[i+1:]
	}
	return a
}

// peerSet is a loopback forward's pid set: resolved when the forward is
// created, and again when a connection's owner is not in it (the device
// may have started a process since). A refresh reads the node's whole
// process table, so one runs at a time, for every connection waiting.
type peerSet struct {
	reads  peerReads
	target peerTarget
	mu     sync.Mutex
	pids   []int
	// began is when the read behind pids began, and running the refresh
	// under way.
	began   time.Time
	running *peerRefresh
}

// peerRefresh is one read of the process table: err is set once done is
// closed.
type peerRefresh struct {
	done chan struct{}
	err  error
}

// newPeerSet resolves target's pid set now.
func newPeerSet(reads peerReads, target peerTarget) *peerSet {
	ps := &peerSet{reads: reads, target: target}
	_ = ps.refresh(context.Background(), time.Now())
	return ps
}

// refresh returns once the set was resolved from a table read that began
// at or after since: the one that made the set, or one it waits for,
// shared with every other caller. ctx ends the wait, not the read.
func (ps *peerSet) refresh(ctx context.Context, since time.Time) error {
	for {
		ps.mu.Lock()
		if !ps.began.Before(since) {
			ps.mu.Unlock()
			return nil
		}
		run, mine := ps.running, false
		if run == nil {
			run, mine = &peerRefresh{done: make(chan struct{})}, true
			ps.running = run
			go ps.resolve(run)
		}
		ps.mu.Unlock()
		select {
		case <-run.done:
		case <-ctx.Done():
			return ctx.Err()
		}
		if mine {
			return run.err
		}
		// Another's read may have begun too early for this caller, or
		// failed: look again.
	}
}

// resolve reads the table for run and stores the set.
func (ps *peerSet) resolve(run *peerRefresh) {
	began := time.Now()
	table, err := ps.reads.procs(ps.target.mayBeRoot)
	var pids []int
	if err == nil {
		pids = resolvePeerPIDs(table, ps.target)
	}
	ps.mu.Lock()
	if err == nil {
		ps.pids, ps.began = pids, began
	}
	run.err = err
	ps.running = nil
	ps.mu.Unlock()
	close(run.done)
}

func (ps *peerSet) current() []int {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	return slices.Clone(ps.pids)
}

// admits reports whether the connection this node just accepted at local
// from peer comes from one of the set's processes: looked for in the set,
// and on a miss in the set as it stands after the connection was made,
// whose process had started by then.
func (ps *peerSet) admits(ctx context.Context, peer, local netip.AddrPort) (bool, error) {
	accepted := time.Now()
	owner := ps.reads.owner()
	if pids := ps.current(); len(pids) > 0 {
		ok, err := owner.owns(ctx, pids, peer, local)
		if ok || ctx.Err() != nil {
			return ok, err
		}
	}
	if err := ps.refresh(ctx, accepted); err != nil {
		return false, err
	}
	pids := ps.current()
	if len(pids) == 0 {
		return false, fmt.Errorf("no process of the device was found")
	}
	return owner.owns(ctx, pids, peer, local)
}

// listener finds what listens on port among the set's processes: looked for
// in the set, and on a miss in the set as it stands now, for a process that
// started since. It returns the loopback address to connect to, IPv4 when
// both reach a listener, and the pids that hold a listener there; no pids
// when none listens.
func (ps *peerSet) listener(ctx context.Context, port int) (netip.AddrPort, []int, error) {
	asked := time.Now()
	for fresh := false; ; fresh = true {
		var found []listenSocket
		if pids := ps.current(); len(pids) > 0 {
			var err error
			if found, err = ps.reads.listeners(ctx, pids, port); err != nil {
				return netip.AddrPort{}, nil, err
			}
		}
		for _, lo := range []struct {
			addr    netip.Addr
			reaches func(listenSocket) bool
		}{
			{netip.AddrFrom4([4]byte{127, 0, 0, 1}), func(l listenSocket) bool { return l.v4 }},
			{netip.IPv6Loopback(), func(l listenSocket) bool { return l.v6 }},
		} {
			var holders []int
			for _, l := range found {
				if lo.reaches(l) && !slices.Contains(holders, l.pid) {
					holders = append(holders, l.pid)
				}
			}
			if len(holders) > 0 {
				return netip.AddrPortFrom(lo.addr, uint16(port)), holders, nil
			}
		}
		if fresh {
			return netip.AddrPort{}, nil, nil
		}
		if err := ps.refresh(ctx, asked); err != nil {
			return netip.AddrPort{}, nil, err
		}
	}
}

// fdOwner is the macOS check, on the reads proc_pidinfo and
// proc_pidfdinfo make: each pid's descriptors, and each socket's ports. It
// compares neither the addresses nor the protocol, which admits nobody
// else: only sockets of the device's own processes are looked at, and one
// whose local port is the peer's and whose remote port is this listener's
// is that device talking to the forward's port. Another process's
// connection from the same port number, over another address, would need
// such a socket to be open at that moment.
type fdOwner struct {
	// sockets lists pid's socket descriptors.
	sockets func(pid int) ([]int32, error)
	// tcpPorts reads descriptor fd of pid: its local and remote TCP
	// ports, and whether it is a TCP or IP socket at all.
	tcpPorts func(pid int, fd int32) (lport, fport int, ok bool)
}

func (o fdOwner) owns(ctx context.Context, pids []int, peer, local netip.AddrPort) (bool, error) {
	for _, pid := range pids {
		fds, err := o.sockets(pid)
		if err != nil {
			continue // the process has gone
		}
		for _, fd := range fds {
			if ctx.Err() != nil {
				return false, ctx.Err()
			}
			lport, fport, ok := o.tcpPorts(pid, fd)
			if ok && lport == int(peer.Port()) && fport == int(local.Port()) {
				return true, nil
			}
		}
	}
	return false, nil
}

// diagOwner is the Linux check: one SOCK_DIAG lookup of the socket by the
// connection's 4-tuple for its inode, then the set's pids' descriptors.
type diagOwner struct {
	// inode looks up the TCP socket from src to dst.
	inode func(src, dst netip.AddrPort) (uint32, error)
	// fdLinks lists the targets of /proc/<pid>/fd's links.
	fdLinks func(pid int) ([]string, error)
}

func (o diagOwner) owns(ctx context.Context, pids []int, peer, local netip.AddrPort) (bool, error) {
	ino, err := o.inode(peer, local)
	if err != nil {
		return false, err
	}
	want := "socket:[" + strconv.FormatUint(uint64(ino), 10) + "]"
	for _, pid := range pids {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		links, err := o.fdLinks(pid)
		if err != nil {
			continue
		}
		if slices.Contains(links, want) {
			return true, nil
		}
	}
	return false, nil
}

// The SOCK_DIAG request and answer (linux/inet_diag.h): an nlmsghdr, then
// inet_diag_req_v2 out and inet_diag_msg back.
const (
	nlmsgHdrLen      = 16
	inetDiagReqLen   = 56
	inetDiagMsgInode = 68 // offset of idiag_inode in inet_diag_msg
	sockDiagByFamily = 20 // SOCK_DIAG_BY_FAMILY
	nlmsgError       = 2  // NLMSG_ERROR
	nlmFRequest      = 1  // NLM_F_REQUEST
	afInet           = 2
	afInet6          = 10
	ipprotoTCP       = 6
)

// diagRequest is the SOCK_DIAG_BY_FAMILY request for the one TCP socket
// from src to dst: an exact lookup, not a dump, so the kernel answers with
// that socket alone.
func diagRequest(seq uint32, src, dst netip.AddrPort) []byte {
	b := make([]byte, nlmsgHdrLen+inetDiagReqLen)
	binary.NativeEndian.PutUint32(b[0:], uint32(len(b)))
	binary.NativeEndian.PutUint16(b[4:], sockDiagByFamily)
	binary.NativeEndian.PutUint16(b[6:], nlmFRequest)
	binary.NativeEndian.PutUint32(b[8:], seq)
	r := b[nlmsgHdrLen:]
	family := byte(afInet)
	if src.Addr().Is6() && !src.Addr().Is4In6() {
		family = afInet6
	}
	r[0], r[1] = family, ipprotoTCP
	binary.NativeEndian.PutUint32(r[4:], 0xffffffff) // every state
	id := r[8:]
	binary.BigEndian.PutUint16(id[0:], src.Port())
	binary.BigEndian.PutUint16(id[2:], dst.Port())
	putDiagAddr(id[4:20], src.Addr())
	putDiagAddr(id[20:36], dst.Addr())
	// idiag_if 0; idiag_cookie INET_DIAG_NOCOOKIE.
	binary.NativeEndian.PutUint32(id[40:], 0xffffffff)
	binary.NativeEndian.PutUint32(id[44:], 0xffffffff)
	return b
}

func putDiagAddr(dst []byte, a netip.Addr) {
	if a.Is4() || a.Is4In6() {
		v4 := a.Unmap().As4()
		copy(dst, v4[:])
		return
	}
	v6 := a.As16()
	copy(dst, v6[:])
}

// errNoSocket is a SOCK_DIAG answer that found no such socket.
var errNoSocket = errors.New("no such socket")

// diagInode reads the inode from a SOCK_DIAG answer to seq.
func diagInode(resp []byte, seq uint32) (uint32, error) {
	for len(resp) >= nlmsgHdrLen {
		n := int(binary.NativeEndian.Uint32(resp[0:]))
		typ := binary.NativeEndian.Uint16(resp[4:])
		if n < nlmsgHdrLen || n > len(resp) {
			return 0, errors.New("sock_diag: a cut answer")
		}
		msg := resp[nlmsgHdrLen:n]
		if binary.NativeEndian.Uint32(resp[8:]) == seq {
			switch typ {
			case nlmsgError:
				if len(msg) >= 4 && int32(binary.NativeEndian.Uint32(msg)) != 0 {
					return 0, errNoSocket
				}
			case sockDiagByFamily:
				if len(msg) < inetDiagMsgInode+4 {
					return 0, errors.New("sock_diag: a short answer")
				}
				return binary.NativeEndian.Uint32(msg[inetDiagMsgInode:]), nil
			}
		}
		// Messages are 4-byte aligned.
		resp = resp[(n+3)&^3:]
	}
	return 0, errNoSocket
}

// splitArgs splits a NUL-separated argument block (/proc/<pid>/cmdline,
// or the strings of macOS's kern.procargs2).
func splitArgs(b []byte) []string {
	b = bytes.TrimRight(b, "\x00")
	if len(b) == 0 {
		return nil
	}
	parts := bytes.Split(b, []byte{0})
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		out = append(out, string(p))
	}
	return out
}

// parseProcStat reads the name and parent pid from a /proc/<pid>/stat
// line: "pid (name) state ppid …", the name possibly holding spaces and
// parentheses.
func parseProcStat(stat string) (name string, ppid int, ok bool) {
	open, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if open < 0 || end < open {
		return "", 0, false
	}
	f := strings.Fields(stat[end+1:])
	if len(f) < 2 {
		return "", 0, false
	}
	ppid, err := strconv.Atoi(f[1])
	return stat[open+1 : end], ppid, err == nil
}
