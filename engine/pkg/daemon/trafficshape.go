package daemon

// maestro-d: a host's device config (pkg/netshape: config.json) — each device's traffic-shaping calls and description —
// wired into sessions and device listings and answers.

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// DeviceConfigPath resolves an explicit config or the default in this home.
func DeviceConfigPath(config string) string {
	if config != "" {
		return config
	}
	return filepath.Join(Home(), netshape.ConfigFileName)
}

func (s *Server) logDeviceConfig() {
	path := DeviceConfigPath(s.cfg.DeviceConfig)
	logger.Info("device config: %s", path)
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		if _, err := os.Stat(filepath.Join(Home(), "network.json")); err == nil {
			logger.Warn("network.json is no longer read (4.0); move its devices into config.json (docs/daemon/config.md)")
		}
	}
}

// trafficShaper is a session's shaper for one device. The file is read on
// every call, so an edit needs no restart; the AVD a running emulator
// runs is looked up once, here at attach, so a set and its reset use the
// same entry and no shaping call runs discovery.
func (s *Server) trafficShaper(id string) *netshape.Shaper {
	shaper := &netshape.Shaper{ConfigPath: DeviceConfigPath(s.cfg.DeviceConfig), DeviceID: id, Alias: s.avdAlias(id), Log: logger.Info}
	if s.cfg.Hub != nil {
		shaper.Config = s.cfg.Hub.DeviceConfig
	}
	return shaper
}

// avdAlias is the avd:<name> entry of the AVD that emulator serial id
// runs, whose calls the session uses when the serial has none; "" for any
// other device.
func (s *Server) avdAlias(id string) string {
	if !IsEmulatorSerial(id) {
		return ""
	}
	if d, ok := s.registry.Lookup(id); ok {
		return AVDEntryID(d)
	}
	return ""
}

// AVDEntryID is the config entry that names a running emulator by its AVD,
// avd:<name>, since its serial changes from boot to boot; "" for any other
// device.
func AVDEntryID(d DeviceInfo) string {
	if d.Kind != "emulator" || d.Name == "" || strings.HasPrefix(d.ID, AVDPrefix) {
		return ""
	}
	return AVDPrefix + d.Name
}

// ConfigNames reports whether a hubDevices id names device d: its own id,
// or, for a running emulator, its avd:<name>. A boot or create by a bare
// name (no kind yet) is taken to be the AVD of that name only when it asks
// for android: without a platform a bare name may boot a simulator. Names
// alone do not identify entries.
func ConfigNames(entry string, d DeviceInfo) bool {
	if entry == d.ID {
		return true
	}
	if d.Kind == "" {
		return d.Platform == "android" && d.Name != "" && !strings.HasPrefix(d.ID, AVDPrefix) &&
			entry == AVDPrefix+d.Name
	}
	return entry != "" && entry == AVDEntryID(d)
}

// configEntries returns device d's config entries, its own id's first,
// then a running emulator's AVD's.
func configEntries(cfg *netshape.Config, d DeviceInfo) []netshape.Device {
	var out []netshape.Device
	for _, id := range []string{d.ID, AVDEntryID(d)} {
		if id == "" {
			continue
		}
		if e, ok := cfg.Lookup(id); ok {
			out = append(out, e)
		}
	}
	return out
}

// ConfigDescription resolves the description in device-id then AVD-alias order.
func ConfigDescription(cfg *netshape.Config, d DeviceInfo) string {
	for _, entry := range configEntries(cfg, d) {
		if entry.Description != "" {
			return entry.Description
		}
	}
	return ""
}

// ApplyDeviceConfig sets, from the device config, each device's
// description, capabilities and trafficShaping (whether this host can shape it now). Each
// comes from the first of the device's entries that has one (see
// configEntries), as the session's shaper picks its calls. The capabilities
// also list the features a physical device has by its kind
// (deriveCapabilities). For calls that
// need the phone's Wi-Fi address, trafficShaping is reported only while
// ShapingBlocked finds nothing, and trafficShapingReason says what it
// found; this is a listing report, and the calls are made regardless. A config that
// cannot be read sets neither, and is logged once per problem: listings
// are polled, the shaping commands answer USAGE.
func (s *Server) ApplyDeviceConfig(devs []DeviceInfo) {
	if len(devs) == 0 {
		return
	}
	var cfg *netshape.Config
	if s.cfg.Hub != nil {
		cfg = s.cfg.Hub.DeviceConfig()
	} else {
		path := DeviceConfigPath(s.cfg.DeviceConfig)
		var err error
		cfg, err = netshape.LoadConfig(path)
		if err != nil {
			warnShapingOnce(path, err.Error())
			return
		}
		shapingWarned.Delete(path)
	}
	prepSource, _ := s.cfg.Hub.(PrepSource)
	for i := range devs {
		dev := &devs[i]
		dev.TrafficShaping, dev.TrafficShapingReason, dev.Description, dev.Capabilities = false, "", ConfigDescription(cfg, *dev), nil
		needsAddress := false
		for _, e := range configEntries(cfg, *dev) {
			if e.Shapeable() && !dev.TrafficShaping {
				// The shaper's calls: the first entry with both.
				dev.TrafficShaping, needsAddress = true, e.NeedsAddress
			}
			if dev.Capabilities == nil {
				dev.Capabilities = e.Capabilities
			}
		}
		dev.Capabilities = deriveCapabilities(*dev, dev.Capabilities)
		if needsAddress {
			prep, addr := dev.Prep, dev.Address
			if prep == nil && addr == nil && prepSource != nil {
				// An answer the hub did not annotate (attach, boot).
				prep, addr = prepSource.ShapingPrep(dev.ID)
			}
			if reason := ShapingBlocked(prep, addr); reason != "" {
				dev.TrafficShaping, dev.TrafficShapingReason = false, reason
			}
		}
	}
}

// PrepSource is a Hub that prepares shared phones (Mason's engine): a
// device's prep and Wi-Fi address, as its listing carries them.
type PrepSource interface {
	ShapingPrep(id string) (*DevicePrep, *DeviceAddress)
}

// NoAddressReason is ShapingBlocked's reason for a phone with no Wi-Fi
// address and no preparation reason for it.
const NoAddressReason = "no Wi-Fi IPv4 address read yet"

// NotConnectedReason is the config listing's reason for a needsAddress
// device that is not connected and has no Wi-Fi address kept: the address
// is read once it connects.
const NotConnectedReason = "not connected"

// ShapingBlocked is why a listing reports a device whose shaping calls need
// its Wi-Fi address (config.json's needsAddress, which masond writes for a
// phone shaped through a UDM conditioner) as not shapeable now: it is
// preparing, its preparation failed, or it has no IPv4 address. "" when
// none applies. It gates nothing: the calls are made, and the relay decides.
func ShapingBlocked(prep *DevicePrep, addr *DeviceAddress) string {
	switch {
	case prep != nil && prep.State == PrepPreparing:
		if prep.Step != "" {
			return "preparing (" + prep.Step + ")"
		}
		return "preparing"
	case prep != nil && prep.State == PrepFailed:
		if prep.Reason != "" {
			return "not ready: " + prep.Reason
		}
		return "not ready"
	case addr == nil || addr.IPv4 == "":
		if prep != nil && prep.Reason != "" {
			return prep.Reason
		}
		return NoAddressReason
	}
	return ""
}

// withDeviceConfig is applyDeviceConfig for one device.
func (s *Server) withDeviceConfig(info DeviceInfo) DeviceInfo {
	devs := []DeviceInfo{info}
	s.ApplyDeviceConfig(devs)
	return devs[0]
}

// shapingWarned holds, per config path, the last problem a listing logged.
var shapingWarned sync.Map

// warnShapingOnce logs msg unless it is the problem last logged for path,
// and reports whether it logged.
func warnShapingOnce(path, msg string) bool {
	if prev, loaded := shapingWarned.Swap(path, msg); loaded && prev == msg {
		return false
	}
	logger.Warn("device config: %s", msg)
	return true
}
