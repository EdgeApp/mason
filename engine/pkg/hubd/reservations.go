package hubd

// reservations.go: POST /v1/reservations, a lease whose window starts
// later.
//
// A reservation is a lease in state "scheduled": the lease table keeps it
// beside the device's started lease, no other window on the device may
// overlap it, and requests carrying its id answer LEASE_NOT_STARTED until
// its start. At the start the sweeper makes it an ordinary lease
// (lease.granted); no connection waits for that. The holder, or anyone it
// hands the id to, then sends the id in X-Maestro-Lease. A reservation
// starts at most the hub's lead (--reservation-lead, 24 hours by default)
// ahead and lasts at most the device's maximum window, and the caller's
// clock (clientTime) must agree with the hub's within a minute.
//
// The route is new rather than a field of POST /v1/leases: a hub that
// predates it answers "no route" and grants nothing, where it would grant
// an unknown startAt at once.

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// reservationSkew is how far the caller's clock (clientTime) may be from
// the hub's, and how far in the past a startAt may be and still mean now.
const reservationSkew = 60 * time.Second

// ReservationLead is the hub's lead, read live: config.json's
// engine.reservationLead under configured sharing, else --reservation-lead,
// else DefaultReservationLead. Mason's engine points its mesh's GET /v1/hub
// at it.
func (s *Server) ReservationLead() time.Duration { return s.reservationLead() }

// reservationLead is the hub's lead.
func (s *Server) reservationLead() time.Duration {
	if e := s.engineConfig(); e != nil && e.ReservationLead > 0 {
		return e.ReservationLead
	}
	if s.cfg.ReservationLead > 0 {
		return s.cfg.ReservationLead
	}
	return daemon.DefaultReservationLead
}

// decodeStrict decodes a JSON body, refusing a field v does not have.
func decodeStrict(r *http.Request, v any) *daemon.Error {
	if r.Body == nil {
		return daemon.Errorf(daemon.CodeUsage, "a JSON body is required")
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return daemon.WrapErr(daemon.CodeUsage, err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		msg := err.Error()
		if field, ok := strings.CutPrefix(msg, "json: unknown field "); ok {
			field = strings.Trim(field, `"`)
			return daemon.Errorf(daemon.CodeUsage, "reservations: unknown field %q", field).WithDetails("field", field)
		}
		return daemon.Errorf(daemon.CodeUsage, "invalid JSON body: %v", err)
	}
	return nil
}

// parseReservationTimes checks clientTime and startAt against the hub's
// clock and lead: the start, or zero for one that means now.
func (s *Server) parseReservationTimes(req daemon.ReservationRequest, now time.Time) (time.Time, *daemon.Error) {
	if req.ClientTime == "" {
		return time.Time{}, daemon.Errorf(daemon.CodeUsage, "reservations: clientTime (the caller's clock, RFC 3339) is required").WithDetails("field", "clientTime")
	}
	client, err := time.Parse(time.RFC3339, req.ClientTime)
	if err != nil {
		return time.Time{}, daemon.Errorf(daemon.CodeUsage, "reservations: clientTime %q is not RFC 3339", req.ClientTime).WithDetails("field", "clientTime")
	}
	if skew := client.Sub(now); skew > reservationSkew || skew < -reservationSkew {
		sec := int(math.Round(skew.Seconds()))
		return time.Time{}, daemon.Errorf(daemon.CodeUsage, "reservations: the client's clock is %d s off hub %s's (at most %d s is allowed); set the client's clock",
			sec, s.HubName(), int(reservationSkew/time.Second)).
			WithDetails("field", "clientTime", "reason", "clock-skew", "clientTime", client.UTC().Format(time.RFC3339),
				"hubTime", now.UTC().Format(time.RFC3339), "skewSec", sec)
	}
	if req.StartAt == "" {
		return time.Time{}, daemon.Errorf(daemon.CodeUsage, "reservations: startAt (RFC 3339) is required").WithDetails("field", "startAt")
	}
	start, err := time.Parse(time.RFC3339, req.StartAt)
	if err != nil {
		return time.Time{}, daemon.Errorf(daemon.CodeUsage, "reservations: startAt %q is not RFC 3339", req.StartAt).WithDetails("field", "startAt")
	}
	// Lease times are whole seconds, as they are reported: a fraction is
	// dropped, so the window starts where startsAt says.
	start = start.Truncate(time.Second)
	if start.Before(now.Add(-reservationSkew)) {
		return time.Time{}, daemon.Errorf(daemon.CodeUsage, "reservations: startAt %s is in the past", start.UTC().Format(time.RFC3339)).
			WithDetails("field", "startAt")
	}
	lead := s.reservationLead()
	if latest := now.Add(lead); start.After(latest) {
		return time.Time{}, daemon.Errorf(daemon.CodeUsage, "reservations: startAt %s is more than %s ahead; the latest start hub %s takes now is %s",
			start.UTC().Format(time.RFC3339), lead, s.HubName(), latest.UTC().Format(time.RFC3339)).
			WithDetails("field", "startAt", "maxStartAt", latest.UTC().Format(time.RFC3339), "maxLeadSec", int(lead/time.Second))
	}
	if !start.After(now) {
		return time.Time{}, nil
	}
	return start, nil
}

func (s *Server) handleReserve(w http.ResponseWriter, r *http.Request) {
	var req daemon.ReservationRequest
	if e := decodeStrict(r, &req); e != nil {
		daemon.WriteError(w, e)
		return
	}
	if (req.Device == "") == (req.Select == nil) {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "reservations: give device or select, not both or neither"))
		return
	}
	if req.TTLSec < 0 {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "reservations: ttlSec must be positive").WithDetails("field", "ttlSec"))
		return
	}
	s.startDue()
	start, e := s.parseReservationTimes(req, s.leases.now())
	if e != nil {
		daemon.WriteError(w, e)
		return
	}
	if req.Select != nil {
		switch {
		case req.Select.Boot:
			e = daemon.Errorf(daemon.CodeUsage, "reservations: select.boot does not apply; the hub boots nothing for a reservation").WithDetails("field", "boot")
		case req.Select.Location != "":
			e = daemon.Errorf(daemon.CodeUsage, "reservations: select.location does not apply; a reservation takes one of the hub's devices").WithDetails("field", "location")
		case req.Select.Provider != "":
			e = daemon.Errorf(daemon.CodeUsage, "reservations: select.provider does not apply; a reservation takes one of the hub's devices").WithDetails("field", "provider")
		}
		if e != nil {
			daemon.WriteError(w, e)
			return
		}
	}
	holder, label, _ := leaseHolder(daemon.CallerFrom(r.Context()), req.Holder)
	var entry *leaseEntry
	if req.Device != "" {
		d, de := s.reservable(r, req.Device)
		if de != nil {
			daemon.WriteError(w, de)
			return
		}
		if start.IsZero() {
			entry, e = s.leaseDevice(daemon.CallerFrom(r.Context()).Remote, d, leaseOwner{holder: holder}, req.TTLSec, claimNone)
		} else {
			s.leaseMu.Lock()
			entry, e = s.reserveDeviceLocked(daemon.CallerFrom(r.Context()).Remote, d, holder, start, req.TTLSec)
			s.leaseMu.Unlock()
		}
		if e != nil {
			s.recordRefusedGrant(daemon.RecordContextFrom(r), label, d.ID, audit.LeaseReserve, e)
		}
	} else {
		// A selector that matches no device it can reserve records
		// nothing: no device was touched.
		entry, e = s.reserveSelect(r, *req.Select, holder, start, req.TTLSec)
	}
	if e != nil {
		daemon.WriteError(w, e)
		return
	}
	s.leases.mu.Lock()
	entry.label = label
	entry.description = daemon.LeaseDescription(req.Description)
	l := entry.view()
	s.leases.mu.Unlock()
	if entry.pending() {
		logger.Info("lease %s: %s reserved by %s from %s until %s", entry.id, entry.device, holder, l.StartsAt, l.ExpiresAt)
		s.Events().Publish(daemon.Event{Type: "lease.scheduled", Device: entry.device, Message: holder})
	} else {
		logger.Info("lease %s: %s leased by %s for %v (a reservation starting now)", entry.id, entry.device, holder, entry.ttl)
		s.Events().Publish(daemon.Event{Type: "lease.granted", Device: entry.device, Message: holder})
	}
	var info *daemon.DeviceInfo
	if d, ok := s.Registry().Lookup(entry.device); ok {
		devs := []daemon.DeviceInfo{d}
		s.annotate(devs)
		present(devs)
		s.ApplyDeviceConfig(devs)
		info = &devs[0]
	}
	result := daemon.LeaseResult{Envelope: daemon.Envelope{OK: true}, Lease: l, Device: info}
	if ce := s.commitAcquisition(w, r, entry, result); ce != nil {
		s.recordLease(daemon.RecordContextFrom(r), entry, entry.device, audit.LeaseReserve, nil, audit.ResultFailed, ce.Message)
		return
	}
	s.recordGrant(daemon.RecordContextFrom(r), entry, audit.LeaseReserve)
	daemon.WriteJSON(w, http.StatusOK, result)
}

// reservable returns the listed, shared device id names (a phone under a
// restart or a USB recovery hold as it was listed when the hold began), refusing one no
// reservation can hold: a shut-down AVD and a running emulator (an
// emulator's serial names whichever AVD runs on that port when the
// reservation starts) and a cloud device (it goes with the lease that
// launched it).
func (s *Server) reservable(r *http.Request, id string) (daemon.DeviceInfo, *daemon.Error) {
	if !s.sharedWith(r, id) {
		return daemon.DeviceInfo{}, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id)
	}
	if isEmulator(daemon.DeviceInfo{ID: id}) {
		return daemon.DeviceInfo{}, notReservableEmulator(id)
	}
	d, listed := s.Registry().Lookup(id)
	if !listed {
		// A phone under a restart or a USB recovery hold is away for part of
		// it: in use, not gone. It is reserved as it was listed when the
		// hold began, and a start now gets the hold's 409.
		if d, listed = s.Away(id); !listed {
			d, listed = s.usbHeldDevice(id)
		}
		if !listed {
			return daemon.DeviceInfo{}, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s is not listed on hub %s", id, s.HubName())
		}
	}
	if daemon.CallerFrom(r.Context()).Remote && !s.sharedInfo(d) {
		return daemon.DeviceInfo{}, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id)
	}
	if d.Provider != "" {
		return daemon.DeviceInfo{}, daemon.Errorf(daemon.CodeUsage, "reservations: %s is a cloud device, which belongs to the lease that launched it; reserve a hub device", id).
			WithDetails("field", "device")
	}
	if isEmulator(d) {
		return daemon.DeviceInfo{}, notReservableEmulator(id)
	}
	return d, nil
}

// isEmulator reports whether d is an Android emulator, running or shut
// down: an emulator's serial names whichever AVD runs on that port when a
// reservation starts, so no reservation takes one, by id or by selector.
func isEmulator(d daemon.DeviceInfo) bool {
	return strings.HasPrefix(d.ID, daemon.AVDPrefix) || daemon.IsEmulatorSerial(d.ID) || strings.EqualFold(d.Kind, "emulator")
}

func notReservableEmulator(id string) *daemon.Error {
	return daemon.Errorf(daemon.CodeUsage, "reservations: %s is an Android emulator, whose serial names whichever AVD runs on that port; "+
		"reserve a phone, tablet, TV or simulator", id).WithDetails("field", "device")
}

// reserveDeviceLocked reserves listed device d from start, with
// Server.leaseMu held: a window of ttlSec seconds (0: the default, capped
// at the device's maximum), refused USAGE over the maximum and
// DEVICE_IN_USE when another lease's window overlaps it. Whether the
// device is attached or booting now does not matter: that is before the
// window.
func (s *Server) reserveDeviceLocked(remote bool, d daemon.DeviceInfo, holder string, start time.Time, ttlSec int) (*leaseEntry, *daemon.Error) {
	if e := s.admitConfigDevice(remote, d); e != nil {
		return nil, e
	}
	maxTTL := s.leaseMaxInfo(d)
	window, we := leaseWindow(d.ID, ttlSec, maxTTL)
	if we != nil {
		return nil, we
	}
	e, ge := s.leases.grant(d.ID, "", leaseOwner{holder: holder}, start, window, maxTTL, false)
	if ge == nil {
		e.sharedAtGrant.Store(s.sharedInfo(d))
	}
	return e, ge
}

// reserveSelect reserves the first device that matches sel and is free
// for the window, by the order leaseSelect uses (selectorMatches): ready
// now (the hub boots nothing for a reservation), not an emulator or a
// cloud device, and not reserved for a boot or a teardown. For a later
// start, whether it is leased or attached now does not matter: a lease
// that ends before the start leaves it free. A start of zero means now:
// the device must be available now too, and is leased at once, as
// POST /v1/leases leases it.
func (s *Server) reserveSelect(r *http.Request, sel daemon.LeaseSelector, holder string, start time.Time, ttlSec int) (*leaseEntry, *daemon.Error) {
	notFound := daemon.Errorf(daemon.CodeDeviceNotFound, "no device matches the selector %s", sel.String()).WithDetails("select", sel)
	if sel.Hub != "" && !strings.EqualFold(sel.Hub, s.HubName()) {
		return nil, notFound
	}
	remote := daemon.CallerFrom(r.Context()).Remote
	for detaches := 0; ; detaches++ {
		matches, e := s.selectorMatches(r, sel)
		if e != nil {
			return nil, e
		}
		if len(matches) == 0 {
			return nil, notFound
		}
		ids := make([]string, 0, len(matches))
		for _, d := range matches {
			ids = append(ids, d.ID)
		}
		entry, stale, tooLong := s.reserveFirst(remote, matches, holder, start, ttlSec)
		if entry != nil {
			return entry, nil
		}
		if stale == nil || detaches == grantTries {
			if tooLong != nil {
				return nil, tooLong
			}
			return nil, daemon.Errorf(daemon.CodeDeviceInUse, "every device matching %s is reserved, leased past the start, or not ready", sel.String()).
				WithDetails("candidates", ids)
		}
		// Detached outside leaseMu; then the matches are listed and
		// checked again.
		s.detachStale(stale)
	}
}

// reserveFirst reserves the first of matches that is free for the window,
// as reserveSelect says. When none is granted, stale is the attachment
// that kept a start now from a device nothing else holds, and tooLong the
// USAGE of a device whose maximum the window is over.
func (s *Server) reserveFirst(remote bool, matches []daemon.DeviceInfo, holder string, start time.Time, ttlSec int) (entry *leaseEntry, stale *staleAttachment, tooLong *daemon.Error) {
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	for _, d := range matches {
		if !d.Ready || isEmulator(d) {
			continue
		}
		s.leases.mu.Lock()
		reserved := s.leases.reservedLocked(d)
		s.leases.mu.Unlock()
		if reserved || (start.IsZero() && !d.Available) {
			continue
		}
		var e *leaseEntry
		var le *daemon.Error
		if start.IsZero() {
			var st *staleAttachment
			if e, st, le = s.leaseDeviceLocked(remote, d, leaseOwner{holder: holder}, ttlSec, claimNone); st != nil {
				return nil, st, tooLong
			}
		} else {
			e, le = s.reserveDeviceLocked(remote, d, holder, start, ttlSec)
		}
		if le == nil {
			return e, nil, nil
		}
		if le.Code == daemon.CodeUsage {
			tooLong = le
		}
	}
	return nil, nil, tooLong
}
