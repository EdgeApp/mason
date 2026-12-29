package holder

import (
	"errors"
	"fmt"
	"syscall"

	"golang.org/x/sys/unix"
)

// zombie is SZOMB of sys/proc.h.
const zombie = 5

// computer names this boot of this Mac: no process outlives it, and it
// stays the same through sleep. (kern.uuid is the kernel build's, the same
// on every Mac that runs it, and a hostname changes with the network.)
func computer() (string, error) {
	boot, err := unix.Sysctl("kern.bootsessionuuid")
	if err == nil && boot == "" {
		err = errors.New("the kernel names no boot session")
	}
	return boot, err
}

// look asks the kernel for one process. Its start is the wall clock's time
// when it started, which the kernel keeps as it was.
func look(pid int) (*Process, error) {
	// The kernel answers nothing, which this reads as EIO, for no process.
	k, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if errors.Is(err, syscall.EIO) || errors.Is(err, syscall.ESRCH) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	at := k.Proc.P_starttime
	return &Process{
		Parent:  int(k.Eproc.Ppid),
		Started: fmt.Sprintf("%d.%06d", at.Sec, at.Usec),
		Name:    unix.ByteSliceToString(k.Proc.P_comm[:]),
		Exited:  k.Proc.P_stat == zombie,
	}, nil
}
