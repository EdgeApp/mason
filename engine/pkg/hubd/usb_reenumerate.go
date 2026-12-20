package hubd

// usb_reenumerate.go: re-enumerating one USB iPhone, and reading the
// number usbmux gave its attach.
//
// mason-usb-reenumerate (engine/native/usbReenumerate) is a macOS program
// beside the running engine: engine/ for `make build`'s engine/mason-engine,
// dist/engine/bin for the engine masond runs from a checkout, and a
// release's bin/. Given a USB serial (the UDID without hyphens) it opens the
// device, seizing it when a plain open fails, and re-enumerates it: the
// phone leaves USB and attaches again. usbmuxd numbers each attach anew, so
// a DeviceID that changed means the phone left and came back.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
)

// usbHelperName is the re-enumeration program's file name.
const usbHelperName = "mason-usb-reenumerate"

// errUSBUnsupported is the answer on a host that cannot re-enumerate: not
// macOS, or no mason-usb-reenumerate beside the engine.
var errUSBUnsupported = errors.New("USB re-enumeration needs " + usbHelperName + " beside the engine, on macOS")

// usbHelperExits names each failing exit of mason-usb-reenumerate. Exit 0
// (re-enumerated after a plain open) and 3 (after a seize) succeed.
var usbHelperExits = map[int]string{
	2: "usage: not exactly one argument",
	4: "no USB device with that serial",
	5: "the plugin or the device interface could not be created",
	6: "both the plain open and the seize failed",
	7: "USBDeviceReEnumerate failed",
}

// Seams, replaced in tests.
var (
	// usbGOOS is the host's OS.
	usbGOOS = runtime.GOOS
	// usbExecutable is the running engine's path.
	usbExecutable = os.Executable
	// runHelper runs the helper on serial and returns its exit code and
	// stderr; err is set only when it did not run to an exit of its own.
	runHelper = runUSBHelper
	// listUSB lists usbmux's devices.
	listUSB = goios.ListDevices
	// usbHelperTimeout bounds one run of the helper.
	usbHelperTimeout = 10 * time.Second
	// usbListTimeout bounds one usbmux listing: go-ios sets no read
	// deadline on the socket.
	usbListTimeout = 5 * time.Second
)

// usbResult is a re-enumeration that worked; seized says the plain open
// failed and the helper seized the device.
type usbResult struct {
	seized bool
}

// usbHelperPath is mason-usb-reenumerate beside the running engine, with
// symlinks to the engine resolved.
func usbHelperPath() (string, error) {
	exe, err := usbExecutable()
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	return filepath.Join(filepath.Dir(exe), usbHelperName), nil
}

// usbSupported is nil on a host that can re-enumerate (darwin, with
// mason-usb-reenumerate beside the engine), and errUSBUnsupported, with
// why, elsewhere; helper is the program's path then.
func usbSupported() (helper string, err error) {
	if usbGOOS != "darwin" {
		return "", errUSBUnsupported
	}
	helper, err = usbHelperPath()
	if err == nil {
		_, err = os.Stat(helper)
	}
	if err != nil {
		return "", fmt.Errorf("%w: %v", errUSBUnsupported, err)
	}
	return helper, nil
}

// reenumerateUSB re-enumerates the USB device whose serial is udid without
// hyphens, within usbHelperTimeout. Every exit but 0 and 3 is an error
// naming its meaning, with the helper's stderr. A host that is not darwin,
// or has no helper, gets errUSBUnsupported. A run that hub, the hub's
// context, cuts short says the hub stopped, not that the helper did not
// answer.
func reenumerateUSB(hub context.Context, udid string) (usbResult, error) {
	helper, err := usbSupported()
	if err != nil {
		return usbResult{}, err
	}
	serial := strings.ReplaceAll(udid, "-", "")
	ctx, cancel := context.WithTimeout(hub, usbHelperTimeout)
	defer cancel()
	code, stderr, err := runHelper(ctx, helper, serial)
	if err != nil {
		if hub.Err() != nil {
			return usbResult{}, fmt.Errorf("%s %s: the hub stopped before it answered", usbHelperName, serial)
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return usbResult{}, fmt.Errorf("%s %s: no answer within %v", usbHelperName, serial, usbHelperTimeout)
		}
		return usbResult{}, fmt.Errorf("%s %s: %w", usbHelperName, serial, err)
	}
	switch code {
	case 0:
		return usbResult{}, nil
	case 3:
		return usbResult{seized: true}, nil
	}
	meaning, ok := usbHelperExits[code]
	if !ok {
		meaning = "unknown exit"
	}
	return usbResult{}, fmt.Errorf("%s %s: %s (exit %d): %s", usbHelperName, serial, meaning, code, strings.TrimSpace(stderr))
}

// runUSBHelper runs helper with serial as its one argument.
func runUSBHelper(ctx context.Context, helper, serial string) (int, string, error) {
	var stderr strings.Builder
	cmd := exec.CommandContext(ctx, helper, serial)
	cmd.Stderr = &stderr
	// A child holding stderr open cannot outlast the kill.
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) && ctx.Err() == nil {
		return exit.ExitCode(), stderr.String(), nil
	}
	if err != nil {
		return -1, stderr.String(), err
	}
	return 0, stderr.String(), nil
}

// usbDeviceID is the usbmux DeviceID of udid's USB entry, and whether it
// has one. A listing that has the phone only on the network, or not at
// all, is not on USB with err nil; one that fails or does not answer within
// usbListTimeout is not on USB with err saying so, since it shows nothing
// of where the phone is. The listing runs on its own goroutine, which a
// listing that never answers leaves behind.
func usbDeviceID(udid string) (id int, onUSB bool, err error) {
	type listing struct {
		list goios.DeviceList
		err  error
	}
	list := listUSB
	done := make(chan listing, 1)
	go func() {
		devices, err := list()
		done <- listing{devices, err}
	}()
	timer := time.NewTimer(usbListTimeout)
	defer timer.Stop()
	select {
	case l := <-done:
		if l.err != nil {
			return 0, false, fmt.Errorf("usbmux listing failed: %w", l.err)
		}
		for _, d := range l.list.DeviceList {
			if d.Properties.SerialNumber == udid && d.Properties.ConnectionType == "USB" {
				return d.DeviceID, true, nil
			}
		}
		return 0, false, nil
	case <-timer.C:
		return 0, false, fmt.Errorf("usbmux did not answer within %v", usbListTimeout)
	}
}
