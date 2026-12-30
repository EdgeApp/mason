//go:build linux

package hubd

// The Linux reads of forward_peer.go: the process table from /proc (read
// only when a forward is created or its pid set is refreshed), and a
// connection's socket by one NETLINK_SOCK_DIAG lookup of its exact
// 4-tuple, whose inode is then looked for in /proc/<pid>/fd of the set's
// pids only. /proc/net/tcp and /proc/net/tcp6, which list every socket on
// the node, are never read.

import (
	"context"
	"net/netip"
	"os"
	"strconv"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
)

type linuxReads struct{}

func platformPeerReads() peerReads { return linuxReads{} }

func (linuxReads) owner() socketOwner {
	return diagOwner{inode: sockDiagInode, fdLinks: procFDLinks}
}

func (linuxReads) listeners(context.Context, []int, int) ([]listenSocket, error) {
	return nil, errNoListenerCheck
}

var diagSeq atomic.Uint32

// sockDiagInode asks the kernel for the TCP socket from src to dst and
// returns its inode.
func sockDiagInode(src, dst netip.AddrPort) (uint32, error) {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, unix.NETLINK_SOCK_DIAG)
	if err != nil {
		return 0, err
	}
	defer unix.Close(fd)
	// The lookup takes no context: this ends it before
	// forwardCheckDeadline (250 ms), so its goroutine does not outlive the
	// check. Keep it the shorter of the two.
	tv := unix.NsecToTimeval((200 * time.Millisecond).Nanoseconds())
	_ = unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &tv)
	seq := diagSeq.Add(1)
	if err := unix.Sendto(fd, diagRequest(seq, src, dst), 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK}); err != nil {
		return 0, err
	}
	buf := make([]byte, 8192)
	n, _, err := unix.Recvfrom(fd, buf, 0)
	if err != nil {
		return 0, err
	}
	return diagInode(buf[:n], seq)
}

// procFDLinks lists the targets of pid's /proc/<pid>/fd links.
func procFDLinks(pid int) ([]string, error) {
	dir := "/proc/" + strconv.Itoa(pid) + "/fd"
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(ents))
	for _, e := range ents {
		if l, err := os.Readlink(dir + "/" + e.Name()); err == nil {
			out = append(out, l)
		}
	}
	return out, nil
}

func (linuxReads) procs(root func(name string) bool) ([]proc, error) {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var out []proc
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		name, ppid, ok := parseProcStat(string(stat))
		if !ok {
			continue
		}
		p := proc{pid: pid, ppid: ppid, name: name}
		if root(name) {
			if cmd, err := os.ReadFile("/proc/" + e.Name() + "/cmdline"); err == nil {
				p.args = splitArgs(cmd)
			}
		}
		out = append(out, p)
	}
	return out, nil
}
