package holder

import (
	"testing"

	"golang.org/x/sys/unix"
)

// Two Macs that share a home never share a directory of it: what names this
// one is nothing that another Mac of the same model and macOS build has too,
// and it is the same each time it is asked for.
func TestComputer(t *testing.T) {
	id, err := computer()
	if err != nil || id == "" {
		t.Fatalf("%q %v", id, err)
	}
	if again, err := computer(); err != nil || again != id {
		t.Errorf("then %q %v", again, err)
	}
	for _, name := range []string{"kern.uuid", "kern.version", "kern.osversion", "kern.osrelease", "hw.model", "kern.hostname"} {
		if shared, err := unix.Sysctl(name); err == nil && shared == id {
			t.Errorf("this Mac is named by its %s, %q", name, id)
		}
	}
	if boot, err := unix.Sysctl("kern.bootsessionuuid"); err != nil || boot != id {
		t.Errorf("%q, not the boot session's %q (%v)", id, boot, err)
	}
}
