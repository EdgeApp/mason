package cdp

import (
	"os/exec"
	"strings"
	"syscall"
	"testing"
)

// noCoreDumps keeps the browsers the tests start from leaving a core dump. A
// page's process ends, and Chrome tells of its crash, only once the kernel has
// written the dump: six seconds and more on GitHub's runners, which have no
// limit on one and run Chromium without the sandbox that prevents it. A limit
// of one byte is the kernel's sign to start no dump handler, which a limit of
// zero is not.
func noCoreDumps() error {
	var limit syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_CORE, &limit); err != nil {
		return err
	}
	limit.Cur = min(1, limit.Max)
	return syscall.Setrlimit(syscall.RLIMIT_CORE, &limit)
}

// What the tests start has the limit too.
func TestNoCoreDumps(t *testing.T) {
	out, err := exec.Command("cat", "/proc/self/limits").Output()
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(out), "\n") {
		if name, limits, ok := strings.Cut(line, "Max core file size"); ok && name == "" {
			// Zero is right only where the hard limit allows no more.
			soft, hard := strings.Fields(limits)[0], strings.Fields(limits)[1]
			if soft != "1" && (soft != "0" || hard != "0") {
				t.Errorf("the core dump limit of a process the tests start is %s bytes, of %s at most; want 1", soft, hard)
			}
			return
		}
	}
	t.Errorf("no core file size among the limits:\n%s", out)
}
