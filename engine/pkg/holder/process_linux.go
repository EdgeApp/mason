package holder

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// proc is where the kernel shows its processes; tests swap it.
var proc = "/proc"

// computer names this boot of this computer and this process's pid
// namespace: the processes that a pid seen here can mean.
func computer() (string, error) {
	boot, err := os.ReadFile(proc + "/sys/kernel/random/boot_id")
	if err != nil {
		return "", err
	}
	ns, err := os.Readlink(proc + "/self/ns/pid")
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(boot))
	if id == "" {
		return "", errors.New("the kernel names no boot")
	}
	return id + " " + ns, nil
}

// look reads one process's stat. Its start is in ticks since the boot: ps's
// start time is worked out from the wall clock, and moves with it.
func look(pid int) (*Process, error) {
	data, err := os.ReadFile(proc + "/" + strconv.Itoa(pid) + "/stat")
	if errors.Is(err, syscall.ESRCH) {
		return nil, nil
	}
	if errors.Is(err, fs.ErrNotExist) {
		// With no /proc mounted every process is missing.
		_, err := os.Stat(proc + "/self/stat")
		return nil, err
	}
	if err != nil {
		return nil, err
	}
	// pid (name) state parent ... start is the 22nd; a name can hold spaces
	// and parentheses.
	stat := string(data)
	open, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if open < 0 || end < open {
		return nil, fmt.Errorf("process %d: unreadable stat", pid)
	}
	f := strings.Fields(stat[end+1:])
	if len(f) < 20 {
		return nil, fmt.Errorf("process %d: unreadable stat", pid)
	}
	parent, err := strconv.Atoi(f[1])
	if err != nil {
		return nil, fmt.Errorf("process %d: unreadable stat", pid)
	}
	p := &Process{Parent: parent, Started: f[19], Name: stat[open+1 : end], Program: program(pid), Exited: f[0] == "Z" || f[0] == "X"}
	p.Script = shell(p.Program) && script(pid, p.Name)
	return p, nil
}

// script is whether name, a process's in stat, is that of a script its
// interpreter was started with, and not the interpreter's own: rbash is bash
// and ash is busybox, by another name. The kernel puts the script after the
// interpreter and the one argument its #! line may have, and cuts a name to
// 15 bytes.
func script(pid int, name string) bool {
	data, err := os.ReadFile(proc + "/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil {
		return false
	}
	args := strings.Split(string(data), "\x00")
	for _, arg := range args[1:min(len(args), 3)] {
		if base := filepath.Base(arg); base == name || len(name) == 15 && strings.HasPrefix(base, name) {
			return true
		}
	}
	return false
}

// program is the base name of the file that process pid runs, "" when it
// cannot be read: another user's process, or one that has exited. The name in
// stat is the script's own for an executable script; this is its interpreter.
func program(pid int) string {
	exe, err := os.Readlink(proc + "/" + strconv.Itoa(pid) + "/exe")
	if err != nil {
		return ""
	}
	// An upgrade replaced the file under the running process.
	return filepath.Base(strings.TrimSuffix(exe, " (deleted)"))
}
