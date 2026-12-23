package quicktime

// learn.go: what proves that a capture device is a phone's. The phone is
// re-enumerated on USB, alone, and the capture device that leaves and returns
// with it is its own. This file is the evidence and the rules, pure Go that
// is tested on every platform; learn_darwin.go is the run.

import (
	"fmt"
	"maps"
	"slices"
	"strings"
)

// learning is what one run has seen, from just before the re-enumeration.
type learning struct {
	udid string
	// name is the phone's name as devicectl gave it before the run, or
	// empty. lockdown's is never used here: it can be an old one.
	name string

	usbBefore     map[string]int // usbmux's USB listing, UDID to DeviceID
	devicesBefore []captureDevice

	left    map[string]bool // IDs of devicesBefore that a later list lacked
	devices []captureDevice // the latest list
	usb     map[string]int  // the latest listing that answered
	away    bool            // a listing answered without the phone
}

func newLearning(udid, name string, usb map[string]int, devices []captureDevice) *learning {
	return &learning{udid: udid, name: name, usbBefore: maps.Clone(usb), devicesBefore: slices.Clone(devices),
		left: map[string]bool{}, devices: devices, usb: usb}
}

// list records a capture list.
func (l *learning) list(devices []captureDevice) {
	l.devices = devices
	for _, d := range l.devicesBefore {
		if !listsID(devices, d.ID) {
			l.left[d.ID] = true
		}
	}
}

// listing records a usbmux listing. One that failed says nothing.
func (l *learning) listing(devices map[string]int, err error) {
	if err != nil {
		return
	}
	l.usb = devices
	if _, ok := devices[l.udid]; !ok {
		l.away = true
	}
}

// back reports whether the phone has left USB and returned: usbmux lists it
// with another DeviceID, or lists it again after a listing without it. Its old
// entry stays listed for a moment after the re-enumeration.
func (l *learning) back() bool {
	id, ok := l.usb[l.udid]
	return ok && (l.away || id != l.usbBefore[l.udid])
}

// awaited reports whether the one capture device that left with the phone is
// not listed again yet. With more than one gone the run has failed already.
func (l *learning) awaited() bool {
	for id := range l.left {
		return len(l.left) == 1 && !listsID(l.devices, id)
	}
	return false
}

// verdict is the ID of the capture device the run proved to be the phone's,
// or why it proved none. remembered is the memory; owner, when not empty, is
// the other UDID that has that device there, so one of the two is wrong.
func (l *learning) verdict(remembered map[string]memoryEntry) (id, owner, why string) {
	if len(l.left) != 1 {
		return "", "", fmt.Sprintf("%d capture devices left with it, want 1", len(l.left))
	}
	for id = range l.left {
	}
	if !listsID(l.devices, id) {
		return "", "", "capture device " + id + " left with it and did not return"
	}
	switch now, ok := l.usb[l.udid]; {
	case !ok:
		return "", "", "usbmux does not list it"
	case now == l.usbBefore[l.udid]:
		return "", "", fmt.Sprintf("its usbmux DeviceID is still %d", now)
	}
	var moved []string
	for udid, before := range l.usbBefore {
		if now, ok := l.usb[udid]; udid != l.udid && (!ok || now != before) {
			moved = append(moved, udid)
		}
	}
	if len(moved) > 0 {
		slices.Sort(moved)
		return "", "", "another USB iOS device left USB too: " + strings.Join(moved, ", ")
	}
	for udid, e := range remembered {
		if udid != l.udid && normalizedID(e.Capture) == normalizedID(id) {
			return "", udid, "capture device " + id + " was remembered as that of " + udid + "; both are forgotten"
		}
	}
	if l.name != "" {
		var named []captureDevice
		for _, d := range l.devices {
			if d.Name == l.name {
				named = append(named, d)
			}
		}
		if len(named) == 1 && named[0].ID != id {
			return "", "", fmt.Sprintf("capture device %s left with it, but %s is the one with its name", id, named[0].ID)
		}
	}
	return id, "", ""
}

// others describes the other phones' DeviceIDs, which an accepted run did
// not change, for its log line.
func (l *learning) others() string {
	var ids []string
	for _, udid := range slices.Sorted(maps.Keys(l.usbBefore)) {
		if udid != l.udid {
			ids = append(ids, fmt.Sprintf("%s %d", udid, l.usbBefore[udid]))
		}
	}
	return orNone(ids)
}

func listsID(devices []captureDevice, id string) bool {
	return slices.ContainsFunc(devices, func(d captureDevice) bool { return d.ID == id })
}
