package cmds

import (
	"bytes"
	"os"
	"syscall"
	"unsafe"
)

// openPty opens a pseudo-terminal: the side a person types into, and the
// terminal mason opens.
func openPty() (master, tty *os.File, err error) {
	m, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		return nil, nil, err
	}
	var name [128]byte
	for _, req := range []struct {
		op  uintptr
		arg uintptr
	}{{syscall.TIOCPTYGRANT, 0}, {syscall.TIOCPTYUNLK, 0}, {syscall.TIOCPTYGNAME, uintptr(unsafe.Pointer(&name[0]))}} {
		if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, m.Fd(), req.op, req.arg); e != 0 {
			m.Close()
			return nil, nil, e
		}
	}
	t, err := os.OpenFile(string(name[:bytes.IndexByte(name[:], 0)]), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		m.Close()
		return nil, nil, err
	}
	return m, t, nil
}
