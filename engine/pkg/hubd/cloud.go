package hubd

import (
	"net/http"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// leaseCloud launches a cloud device for a selector lease with location
// cloud, on this hub, and leases it. Its checks run in this order, each
// before anything the next one costs: the caller's testDevices.cloud, the
// budget gate, the provider (PrepareCloudLease, the first provider
// lookup), the window (at most the provider's session), and the cap: the
// hub's --cloud-max-devices, or the limit its master pushed (BUSY when
// full, launches in progress included). The device is reserved from its
// launch until the lease is granted, so no other request takes it.
func (s *Server) leaseCloud(r *http.Request, sel daemon.LeaseSelector, cloud *cloudprov.CloudSpec, holder string, ttlSec int) (*leaseEntry, *daemon.Error) {
	if e := daemon.RequireCloudPerm(r); e != nil {
		return nil, e
	}
	if b := s.CloudBudgetGate(); !b.Open {
		// Devices already held run to their lease's end.
		return nil, daemon.Errorf(daemon.CodeBusy, "%s", b.Reason).WithDetails("budget", "spent")
	}
	spec, e := s.PrepareCloudLease(sel, cloud)
	if e != nil {
		return nil, e
	}
	maxTTL := min(s.hubLeaseMax(), s.cloudLeaseMax())
	if sel.Name != "" {
		// A per-device maximum named for the model is checked before the
		// launch, so a window over it costs no session. (A model the name
		// matches only as a pattern is checked once it is launched.)
		maxTTL = min(maxTTL, s.leaseMaxInfo(daemon.DeviceInfo{ID: sel.Name, Name: sel.Name, Provider: spec.Provider}))
	}
	if _, e := leaseWindow("", ttlSec, maxTTL); e != nil {
		return nil, e
	}
	// The cap counts the devices held and the launches under way.
	s.leaseMu.Lock()
	held := s.CloudHeld(spec.Provider) + s.cloudLaunching
	if limit := s.CloudMaxDevices(); held >= limit {
		s.leaseMu.Unlock()
		setting := "--cloud-max-devices"
		if name := s.CloudCapSetting(); name != "" {
			setting = name
		}
		return nil, daemon.Errorf(daemon.CodeBusy, "hub %s holds %d cloud device(s), its limit (%s %d); release one or try another hub",
			s.HubName(), held, setting, limit).WithDetails("limit", limit)
	}
	s.cloudLaunching++
	s.leaseMu.Unlock()
	defer func() {
		s.leaseMu.Lock()
		s.cloudLaunching--
		s.leaseMu.Unlock()
	}()
	allocation, e := s.LaunchCloudAllocation(r.Context(), spec, holder, func(id string) {
		// Reserved before it is listed: nothing else leases it first.
		s.leases.mu.Lock()
		s.leases.booting[id] = true
		s.leases.mu.Unlock()
	})
	if e != nil {
		return nil, e
	}
	defer func() {
		s.leases.mu.Lock()
		delete(s.leases.booting, allocation.ID)
		s.leases.mu.Unlock()
	}()
	// The grant counts as a request on the device: its idle clock stays
	// stopped until the lease exists, then starts. Otherwise a short idle
	// release could take the device while the grant waits for leaseMu.
	done, ce := s.CloudBusy(allocation.ID)
	if ce != nil {
		allocation.Release(false)
		return nil, ce
	}
	defer done()
	// Its record, not a listing: a cloud device is never among the live
	// devices, and a listing would scan adb and simctl first.
	d, ok := s.Registry().Record(allocation.ID)
	if !ok {
		allocation.Release(false)
		return nil, daemon.Errorf(daemon.CodeDeviceError, "cloud device %s vanished before its lease was granted", allocation.ID)
	}
	if s.ShuttingDown() {
		// The hub's leases have ended: no new one, and the device goes.
		allocation.Release(false)
		return nil, daemon.Errorf(daemon.CodeDaemonUnavailable, "hub %s is shutting down", s.HubName())
	}
	// The device is bound to the lease as it is granted, under leaseMu: a
	// lease ended at once (the hub stopping) still releases it.
	entry, le := s.leaseDevice(daemon.CallerFrom(r.Context()).Remote, d, holder, ttlSec, claimReserved, func(e *leaseEntry) {
		e.cloudDone = make(chan struct{})
		e.releaseCloud = func() *cloudprov.DeviceMinutes {
			return allocation.Release(true)
		}
		// A failed journal save has no caller here; the next save rewrites
		// the whole journal.
		allocation.OnEnd(func() { _ = s.endLease(e, endCloudReleased) })
	})
	if le != nil {
		allocation.Release(false)
		return nil, le
	}
	s.Events().Publish(daemon.Event{Type: "device.created", Device: allocation.ID, Message: d.Name, Cloud: allocation.Cloud})
	s.Events().Publish(daemon.Event{Type: "device.booted", Device: allocation.ID, Message: d.Name})
	return entry, nil
}

// cloudLeaseMax is the longest window of a cloud lease: the provider's
// session, or the shorter session limit the hub's master pushed.
func (s *Server) cloudLeaseMax() time.Duration {
	if limit := s.CloudSessionLimit(); limit > 0 {
		return min(cloudLeaseMax, limit)
	}
	return cloudLeaseMax
}
