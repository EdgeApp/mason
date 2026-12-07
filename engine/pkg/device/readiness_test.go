package device

import "testing"

func TestReadiness(t *testing.T) {
	for _, c := range []struct {
		platform, kind, state string
		ready                 bool
		message               string
	}{
		{"android", "device", "device", true, ""},
		{"android", "device", "unauthorized", false, "Allow USB debugging on the phone (tap Always allow)"},
		{"android", "device", "offline", false, "Offline: unplug and replug"},
		{"android", "device", "no permissions", false, "No USB permission for this phone: replug it, or check this node's udev rules"},
		{"android", "device", "authorizing", false, "Connecting…"},
		{"android", "device", "connecting", false, "Connecting…"},
		{"android", "device", "recovery", false, "Not booted normally: restart the phone"},
		{"android", "device", "sideload", false, "Not booted normally: restart the phone"},
		{"android", "device", "bootloader", false, "Not booted normally: restart the phone"},
		{"android", "device", "rescue", false, "Not booted normally: restart the phone"},
		{"android", "device", "host", false, "Not ready (host)"},
		{"android", "emulator", "offline", false, ""},
		{"android", "emulator", "authorizing", false, ""},
		{"android", "emulator", "device", true, ""},
		{"ios", "device", "untrusted", false, "Unlock the iPhone and tap Trust"},
		{"ios", "device", "connected", true, ""},
		{"mock", "device", "device", true, ""},
	} {
		ready, message := Readiness(c.platform, c.kind, c.state)
		if ready != c.ready || message != c.message {
			t.Errorf("Readiness(%q, %q, %q) = %v, %q; want %v, %q", c.platform, c.kind, c.state, ready, message, c.ready, c.message)
		}
	}
}
