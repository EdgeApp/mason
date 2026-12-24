package launchjob

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

// Release builds have no cgo, so libSystem is reached as golang.org/x/sys/unix
// reaches it: dlsym alone is bound when the binary loads, and every other
// function is looked up by name when it is called. A macOS that lacks one
// makes the job unavailable, never a binary that does not load.

//go:cgo_import_dynamic libc_dlsym dlsym "/usr/lib/libSystem.B.dylib"

var dlsymAddr uintptr // set in spawn_darwin.s

//go:linkname syscall_syscall syscall.syscall
func syscall_syscall(fn, a1, a2, a3 uintptr) (r1, r2 uintptr, err syscall.Errno)

//go:linkname syscall_syscall6 syscall.syscall6
func syscall_syscall6(fn, a1, a2, a3, a4, a5, a6 uintptr) (r1, r2 uintptr, err syscall.Errno)

// setDisclaim makes a spawned process responsible for itself: macOS then
// asks for its privacy grants in its own name, not in its parent's. Apple
// does not document it.
const setDisclaim = "responsibility_spawnattrs_setdisclaim"

// symbols are the functions spawn calls.
var symbols = []string{
	"posix_spawnattr_init", "posix_spawnattr_destroy",
	"posix_spawnattr_setflags", "posix_spawnattr_setsigmask", "posix_spawnattr_setsigdefault",
	setDisclaim,
	"posix_spawn_file_actions_init", "posix_spawn_file_actions_destroy",
	"posix_spawn_file_actions_adddup2", "posix_spawn_file_actions_addchdir_np",
	"posix_spawn", "fcntl",
}

// Flags of posix_spawnattr_setflags, from <spawn.h>.
const (
	spawnSetSigDef      = 0x0004
	spawnSetSigMask     = 0x0008
	spawnCloexecDefault = 0x4000 // the child inherits only what the file actions name
)

// lookup finds a libSystem function's address, 0 when there is none, and
// callC calls one that answers 0 or an errno. Tests replace them.
var (
	lookup = dlsym
	callC  = callSymbol
)

func dlsym(name string) uintptr {
	b, err := syscall.BytePtrFromString(name)
	if err != nil {
		return 0
	}
	const rtldDefault = ^uintptr(1) // -2
	addr, _, _ := syscall_syscall(dlsymAddr, rtldDefault, uintptr(unsafe.Pointer(b)), 0)
	runtime.KeepAlive(b)
	return addr
}

// missingSymbol names a function of spawn's that this macOS lacks, or "".
func missingSymbol() string {
	for _, name := range symbols {
		if lookup(name) == 0 {
			return name
		}
	}
	return ""
}

func callSymbol(name string, args ...uintptr) error {
	fn := lookup(name)
	if fn == 0 {
		return fmt.Errorf("macOS has no %s", name)
	}
	var a [6]uintptr
	copy(a[:], args)
	r, _, _ := syscall_syscall6(fn, a[0], a[1], a[2], a[3], a[4], a[5])
	if errno := syscall.Errno(uint32(r)); errno != 0 {
		return fmt.Errorf("%s: %w", name, errno)
	}
	return nil
}

// spawn starts a command that is responsible for itself, in this process's
// process group. fds[i] becomes its file descriptor i, and it gets no other;
// every signal is at its default and none is blocked. noFile, unless 0, is
// its open-file limit, which is set on this process too.
//
// An error of the command itself (a missing program or directory) is a
// *fs.PathError; any other means that the spawn could not be prepared.
func spawn(path string, args, env []string, dir string, fds []int, noFile uint64) (int, error) {
	argv, err := syscall.SlicePtrFromStrings(append([]string{path}, args...))
	if err != nil {
		return 0, &fs.PathError{Op: "spawn", Path: path, Err: err}
	}
	envv, err := syscall.SlicePtrFromStrings(env)
	if err != nil {
		return 0, &fs.PathError{Op: "spawn", Path: path, Err: err}
	}
	dirp, err := syscall.BytePtrFromString(dir)
	if err != nil {
		return 0, &fs.PathError{Op: "spawn", Path: path, Err: err}
	}
	// What the C functions read and write, on the heap and kept there.
	c := &struct {
		attr, actions uintptr
		mask, defs    uint32
		pid           int32
	}{defs: ^uint32(0)}
	var pin runtime.Pinner
	defer pin.Unpin()
	pin.Pin(c)
	pin.Pin(dirp)
	pin.Pin(&argv[0])
	pin.Pin(&envv[0])
	attr, actions := uintptr(unsafe.Pointer(&c.attr)), uintptr(unsafe.Pointer(&c.actions))

	if err := callC("posix_spawnattr_init", attr); err != nil {
		return 0, err
	}
	defer func() { _ = callC("posix_spawnattr_destroy", attr) }()
	if err := callC("posix_spawn_file_actions_init", actions); err != nil {
		return 0, err
	}
	defer func() { _ = callC("posix_spawn_file_actions_destroy", actions) }()

	do := func(name string, args ...uintptr) {
		if err == nil {
			err = callC(name, args...)
		}
	}
	do("posix_spawnattr_setflags", attr, spawnCloexecDefault|spawnSetSigDef|spawnSetSigMask)
	do("posix_spawnattr_setsigmask", attr, uintptr(unsafe.Pointer(&c.mask)))
	do("posix_spawnattr_setsigdefault", attr, uintptr(unsafe.Pointer(&c.defs)))
	do(setDisclaim, attr, 1)
	// The child's dup2 calls run one after another, so each source is first
	// moved above every target: none is overwritten before it is used.
	for i, fd := range fds {
		if err != nil {
			break
		}
		var above int
		if above, err = dupAbove(fd, len(fds)); err == nil {
			defer syscall.Close(above)
			do("posix_spawn_file_actions_adddup2", actions, uintptr(above), uintptr(i))
		}
	}
	do("posix_spawn_file_actions_addchdir_np", actions, uintptr(unsafe.Pointer(dirp)))
	if err == nil && noFile > 0 {
		// The child inherits this process's limit, which Go has raised.
		err = setFileLimit(noFile)
	}
	if err != nil {
		return 0, err
	}
	err = callC("posix_spawn", uintptr(unsafe.Pointer(&c.pid)), uintptr(unsafe.Pointer(argv[0])), actions, attr,
		uintptr(unsafe.Pointer(&argv[0])), uintptr(unsafe.Pointer(&envv[0])))
	if err != nil {
		var errno syscall.Errno
		if !errors.As(err, &errno) {
			return 0, err
		}
		// posix_spawn does not say which of the two it could not use.
		if !isDir(dir) {
			return 0, &fs.PathError{Op: "chdir", Path: dir, Err: errno}
		}
		return 0, &fs.PathError{Op: "spawn", Path: path, Err: errno}
	}
	return int(c.pid), nil
}

// dupAbove duplicates fd to a number of at least low, close-on-exec.
func dupAbove(fd, low int) (int, error) {
	fn := lookup("fcntl")
	if fn == 0 {
		return 0, fmt.Errorf("macOS has no fcntl")
	}
	r, _, errno := syscall_syscall(fn, uintptr(fd), syscall.F_DUPFD_CLOEXEC, uintptr(low))
	if errno != 0 {
		return 0, os.NewSyscallError("fcntl", errno)
	}
	return int(r), nil
}

// Responsible answers the pid of the process that macOS holds responsible
// for what pid does under a privacy grant, or 0 when macOS does not say.
func Responsible(pid int) int {
	fn := lookup("responsibility_get_pid_responsible_for_pid")
	if fn == 0 {
		return 0
	}
	r, _, _ := syscall_syscall(fn, uintptr(pid), 0, 0)
	return max(0, int(int32(r)))
}

func setFileLimit(n uint64) error {
	var lim syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &lim); err != nil {
		return os.NewSyscallError("getrlimit", err)
	}
	lim.Cur = min(n, lim.Max)
	return os.NewSyscallError("setrlimit", syscall.Setrlimit(syscall.RLIMIT_NOFILE, &lim))
}
