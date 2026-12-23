package cli

// devices_avd.go (maestro-d): Android emulators in device listings carry
// their AVD names, and shut-down AVDs are listed as avd:<name>, so they can
// be booted, shared and deleted by name.

import (
	"maps"
	"sync"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/emulator"
)

// Seams over the emulator tools, for tests.
var (
	runningAVDsBySerial = emulator.RunningAVDsBySerial
	listAVDNames        = func() []string {
		avds, err := emulator.ListAVDs()
		if err != nil {
			return nil
		}
		names := make([]string, 0, len(avds))
		for _, a := range avds {
			names = append(names, a.Name)
		}
		return names
	}
)

// avdNames are the AVDs of the running emulators by serial, as adb last
// told them.
var avdNames struct {
	mu       sync.Mutex
	bySerial map[string]string
}

// namesBySerial asks adb for the AVD names of the running emulators serials.
// While it fails (confirmed is false) its last answer stands in, as its
// device list does, and it is asked nothing more. A serial whose name it did
// not say, though it lists it, keeps the name it had; one it does not list
// loses it, since the next emulator there may be another AVD's.
func namesBySerial(serials []string, confirmed bool) map[string]string {
	var names map[string]string
	complete := false
	if confirmed && len(serials) > 0 {
		names, complete = runningAVDsBySerial() // seconds on a loaded host: no lock held
	}
	avdNames.mu.Lock()
	defer avdNames.mu.Unlock()
	if confirmed {
		if !complete && names != nil {
			for _, serial := range serials {
				if last := avdNames.bySerial[serial]; last != "" && names[serial] == "" {
					names[serial] = last
				}
			}
		}
		avdNames.bySerial = names
	}
	return maps.Clone(avdNames.bySerial)
}

// avdEntries names each running emulator after its AVD and, with
// includeShutdown, appends every AVD that is not running as avd:<name>. A
// running AVD is listed once, under its serial. confirmed is androidEntries':
// without a live answer from adb, any AVD may be running.
func avdEntries(entries []DeviceEntry, confirmed, includeShutdown bool) []DeviceEntry {
	running := map[string]bool{}
	complete := confirmed
	var serials []string
	for _, e := range entries {
		if e.Platform == "android" && emulator.IsEmulator(e.ID) {
			serials = append(serials, e.ID)
		}
	}
	bySerial := namesBySerial(serials, confirmed)
	for i := range entries {
		e := &entries[i]
		if e.Platform != "android" || !emulator.IsEmulator(e.ID) {
			continue
		}
		if name := bySerial[e.ID]; name != "" {
			e.Name = name
			e.DeviceType = avdDeviceType(name)
			running[name] = true
		} else {
			complete = false // This serial could be any installed AVD.
		}
	}
	if !includeShutdown {
		return entries
	}
	state := "Shutdown"
	if !complete {
		state = "Unknown"
	}
	for _, name := range listAVDNames() {
		if running[name] {
			continue
		}
		entries = append(entries, DeviceEntry{
			Platform:   "android",
			Kind:       "emulator",
			ID:         daemon.AVDPrefix + name,
			Name:       name,
			DeviceType: avdDeviceType(name),
			State:      state,
		})
	}
	return entries
}

// avdDeviceType distinguishes the configured hardware profile from both the
// user's AVD name and the generic model returned by the emulator's adb.
func avdDeviceType(name string) string {
	if !emulator.ValidAVDName(name) {
		return ""
	}
	return readAVDValue(emulator.AVDConfigPath(name), "hw.device.name")
}
