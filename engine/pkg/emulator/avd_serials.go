package emulator

// avd_serials.go (maestro-d): which AVD each running emulator is, so a
// listing can name an emulator by its AVD rather than only its serial.

import (
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/execbound"
)

// RunningAVDsBySerial maps each running emulator's adb serial to its AVD
// name, read from `adb -s <serial> shell getprop ro.boot.qemu.avd_name`.
// Upstream's RunningAVDNames returns only the set of names. An emulator
// that does not answer yet (still booting, offline) is left out, and
// complete is then false, as it is when adb lists nothing.
func RunningAVDsBySerial() (names map[string]string, complete bool) {
	names, complete = map[string]string{}, true
	out, err := execbound.Listing(execCommand("adb", "devices"))
	if err != nil {
		return names, false
	}
	for _, line := range strings.Split(string(out), "\n") {
		parts := strings.Fields(strings.TrimSpace(line))
		if len(parts) < 2 || !IsEmulator(parts[0]) {
			continue
		}
		if parts[1] != "device" {
			complete = false
			continue
		}
		serial := parts[0]
		nameOut, err := execbound.Listing(execCommand("adb", "-s", serial, "shell", "getprop", "ro.boot.qemu.avd_name"))
		if err != nil {
			complete = false
			continue
		}
		if name := strings.TrimSpace(string(nameOut)); name != "" {
			names[serial] = name
		} else {
			complete = false
		}
	}
	return names, complete
}
