package hubd

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

// The preparer asks usbreenum.Supported before it counts an attempt.
func TestPreparerUSBSupport(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "mason-usb-reenumerate"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	prevGOOS, prevExe := usbreenum.GOOS, usbreenum.Executable
	t.Cleanup(func() { usbreenum.GOOS, usbreenum.Executable = prevGOOS, prevExe })
	usbreenum.Executable = func() (string, error) { return filepath.Join(dir, "mason-engine"), nil }
	p := newPreparer(&Server{})

	usbreenum.GOOS = "darwin"
	if err := p.usbSupport(); err != nil {
		t.Fatalf("darwin with the helper: %v", err)
	}
	usbreenum.GOOS = "linux"
	if err := p.usbSupport(); !errors.Is(err, usbreenum.ErrUnsupported) {
		t.Fatalf("linux: %v, want ErrUnsupported", err)
	}
}
