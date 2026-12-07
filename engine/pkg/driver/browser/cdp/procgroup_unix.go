//go:build !windows

package cdp

import (
	"os/exec"
	"syscall"
)

// killGroupOnCancel starts cmd in its own process group and makes its
// context's end kill the whole group, so the helper processes Chromium
// spawns end with it.
func killGroupOnCancel(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
}
