//go:build darwin

package hubd

// The macOS reads of forward_peer.go: the process table from sysctl
// (kern.proc.all, then kern.procargs2 of each process that may be a root,
// read only when a forward is created or its pid set is refreshed), and a pid's sockets
// through the proc_info system call (proc_pidinfo PROC_PIDLISTFDS,
// proc_pidfdinfo PROC_PIDFDSOCKETINFO), called raw: the engine builds
// without cgo, for both darwin architectures, and execs nothing per
// connection.

import (
	"bytes"
	"context"
	"encoding/binary"
	"net/netip"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// proc_info's call numbers and flavors, and the layouts it fills
// (sys/proc_info.h; the same on arm64 and amd64).
const (
	procInfoCallPIDInfo   = 2 // PROC_INFO_CALL_PIDINFO
	procInfoCallPIDFDInfo = 3 // PROC_INFO_CALL_PIDFDINFO
	procPIDListFDs        = 1 // PROC_PIDLISTFDS
	procPIDFDSocketInfo   = 3 // PROC_PIDFDSOCKETINFO
	proxFDTypeSocket      = 2 // PROX_FDTYPE_SOCKET
	procFDInfoSize        = 8 // struct proc_fdinfo: fd, type
	socketFDInfoSize      = 792
	// Offsets in struct socket_fdinfo: socket_info starts at 24;
	// soi_kind at 24+232, soi_proto at 24+240, whose in_sockinfo (alone,
	// or at the start of tcp_sockinfo) holds insi_fport then insi_lport,
	// each an int with the port in network byte order.
	soiKindOff  = 24 + 232
	soiProtoOff = 24 + 240
	sockinfoIn  = 1 // SOCKINFO_IN
	sockinfoTCP = 2 // SOCKINFO_TCP
	// Offsets in struct in_sockinfo: insi_vflag, whose bits are INI_IPV4
	// and INI_IPV6, and insi_laddr, an in6_addr or, for an IPv4 socket, an
	// in4in6_addr with the address in its last four bytes. tcpsi_state
	// follows the in_sockinfo of a tcp_sockinfo.
	insiVflagOff  = 24
	insiLaddrOff  = 48
	tcpsiStateOff = 80
	iniIPv4       = 1
	iniIPv6       = 2
	tcpsListen    = 1 // TSI_S_LISTEN
)

type darwinReads struct{}

func platformPeerReads() peerReads { return darwinReads{} }

func (darwinReads) owner() socketOwner {
	return fdOwner{sockets: pidSockets, tcpPorts: pidTCPPorts}
}

func procInfo(call, pid, flavor int, arg uint64, buf []byte) (int, error) {
	var p unsafe.Pointer
	if len(buf) > 0 {
		p = unsafe.Pointer(&buf[0])
	}
	r, _, errno := syscall.Syscall6(syscall.SYS_PROC_INFO, uintptr(call), uintptr(pid), uintptr(flavor), uintptr(arg), uintptr(p), uintptr(len(buf)))
	if errno != 0 {
		return 0, errno
	}
	return int(r), nil
}

// pidSockets lists pid's socket descriptors.
func pidSockets(pid int) ([]int32, error) {
	// A size query first, then the list, with room for a few more.
	n, err := procInfo(procInfoCallPIDInfo, pid, procPIDListFDs, 0, nil)
	if err != nil {
		return nil, err
	}
	buf := make([]byte, n+32*procFDInfoSize)
	n, err = procInfo(procInfoCallPIDInfo, pid, procPIDListFDs, 0, buf)
	if err != nil {
		return nil, err
	}
	var out []int32
	for off := 0; off+procFDInfoSize <= n; off += procFDInfoSize {
		fd := int32(binary.NativeEndian.Uint32(buf[off:]))
		if binary.NativeEndian.Uint32(buf[off+4:]) == proxFDTypeSocket {
			out = append(out, fd)
		}
	}
	return out, nil
}

// pidSocketInfo reads socket fd of pid: its soi_kind and its soi_proto.
func pidSocketInfo(pid int, fd int32) (kind int32, proto []byte, ok bool) {
	buf := make([]byte, socketFDInfoSize)
	n, err := procInfo(procInfoCallPIDFDInfo, pid, procPIDFDSocketInfo, uint64(fd), buf)
	if err != nil || n < soiProtoOff+tcpsiStateOff+4 {
		return 0, nil, false
	}
	return int32(binary.NativeEndian.Uint32(buf[soiKindOff:])), buf[soiProtoOff:n], true
}

// pidTCPPorts reads socket fd of pid: its local and remote ports when it
// is an IP or TCP socket.
func pidTCPPorts(pid int, fd int32) (lport, fport int, ok bool) {
	kind, proto, ok := pidSocketInfo(pid, fd)
	if !ok || kind != sockinfoIn && kind != sockinfoTCP {
		return 0, 0, false
	}
	return netPort(proto[4:]), netPort(proto), true
}

func (darwinReads) listeners(ctx context.Context, pids []int, port int) ([]listenSocket, error) {
	var out []listenSocket
	for _, pid := range pids {
		fds, err := pidSockets(pid)
		if err != nil {
			continue // the process has gone
		}
		for _, fd := range fds {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			kind, proto, ok := pidSocketInfo(pid, fd)
			if !ok || kind != sockinfoTCP {
				continue
			}
			if v4, v6 := loopbackListener(proto, port); v4 || v6 {
				out = append(out, listenSocket{pid: pid, v4: v4, v6: v6})
			}
		}
	}
	return out, nil
}

// loopbackListener reads a tcp_sockinfo: whether it listens on port at
// 127.0.0.1 and at ::1, on every address or on that one.
func loopbackListener(tcp []byte, port int) (v4, v6 bool) {
	if binary.NativeEndian.Uint32(tcp[tcpsiStateOff:]) != tcpsListen || netPort(tcp[4:]) != port {
		return false, false
	}
	flags := tcp[insiVflagOff]
	laddr := netip.AddrFrom16([16]byte(tcp[insiLaddrOff : insiLaddrOff+16]))
	if flags&iniIPv6 != 0 {
		// One that takes IPv4 too has both flags.
		any6 := laddr.IsUnspecified()
		return any6 && flags&iniIPv4 != 0, any6 || laddr == netip.IPv6Loopback()
	}
	a4 := netip.AddrFrom4([4]byte(tcp[insiLaddrOff+12 : insiLaddrOff+16]))
	return a4.IsUnspecified() || a4 == netip.AddrFrom4([4]byte{127, 0, 0, 1}), false
}

// netPort is an in_sockinfo port: an int holding the port in network
// byte order in its first two bytes.
func netPort(b []byte) int {
	return int(binary.BigEndian.Uint16(b[:2]))
}

func (darwinReads) procs(root func(name string) bool) ([]proc, error) {
	kps, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, err
	}
	out := make([]proc, 0, len(kps))
	for _, kp := range kps {
		pid := int(kp.Proc.P_pid)
		p := proc{pid: pid, ppid: int(kp.Eproc.Ppid), name: unix.ByteSliceToString(kp.Proc.P_comm[:])}
		if root(p.name) {
			if raw, err := unix.SysctlRaw("kern.procargs2", pid); err == nil {
				p.args = procArgs2(raw)
			}
		}
		out = append(out, p)
	}
	return out, nil
}

// procArgs2 reads a kern.procargs2 block: argc, the executable path, NUL
// padding, then argc NUL-terminated arguments.
func procArgs2(b []byte) []string {
	if len(b) < 4 {
		return nil
	}
	argc := int(binary.NativeEndian.Uint32(b))
	b = b[4:]
	i := bytes.IndexByte(b, 0)
	if i < 0 {
		return nil
	}
	b = b[i:]
	b = bytes.TrimLeft(b, "\x00")
	args := splitArgs(b)
	if len(args) > argc {
		args = args[:argc]
	}
	return args
}
