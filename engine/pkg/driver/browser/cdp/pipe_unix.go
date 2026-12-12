//go:build !windows

package cdp

import (
	"os/exec"
	"syscall"
)

// pipeSupported: Chrome's DevTools pipe is fds 3 and 4, which
// exec.Cmd.ExtraFiles passes on Unix.
const pipeSupported = true

// setProcessGroup starts cmd in its own process group, as go-rod's
// launcher does, so killProcessGroup ends Chrome's helpers too.
func setProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killProcessGroup(pid int) {
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}
