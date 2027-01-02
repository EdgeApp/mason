package procmem

import (
	"encoding/binary"
	"fmt"
	"syscall"
	"unsafe"
)

// proc_info's call for a process's resource usage, which libproc's
// proc_pid_rusage makes. Release builds have no cgo, and no Go package
// wraps it. It reads the kernel's counters and does not stop the process.
const (
	sysProcInfo       = 336
	procInfoPidRusage = 9
	rusageInfoV4      = 4
	// footprintOffset is ri_phys_footprint in rusage_info_v4: a 16-byte
	// uuid, then the eighth 64-bit field.
	footprintOffset = 16 + 7*8
)

// footprint is a process of this Mac's physical footprint in bytes.
func footprint(pid int) (int64, error) {
	var buf [512]byte
	_, _, errno := syscall.Syscall6(sysProcInfo, procInfoPidRusage, uintptr(pid), rusageInfoV4, 0, uintptr(unsafe.Pointer(&buf[0])), 0)
	if errno != 0 {
		return 0, fmt.Errorf("proc_pid_rusage %d: %w", pid, errno)
	}
	return int64(binary.LittleEndian.Uint64(buf[footprintOffset:])), nil
}
