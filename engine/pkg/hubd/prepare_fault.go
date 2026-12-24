package hubd

// prepare_fault.go: a test switch that fakes xcodebuild's destination
// failure for a shared iPhone's next preparations, or for a shared Apple
// device's next attaches, so the engine's handling of that failure can be
// proven on a real device whose WebDriverAgent works. Only the admin
// socket (masond, a tester on the node) may arm it; it is kept in memory,
// and an engine restart clears it.

import (
	"errors"
	"net/http"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// faultMax is the most preparations or attaches one arm fakes.
const faultMax = 10

// injectedDestinationFault is the failure an armed preparation records in
// place of WebDriverAgent's: xcodebuild's words when it cannot find the
// phone's destination, marked as the test's.
const injectedDestinationFault = "xcodebuild: error: Unable to find a destination matching the provided destination specifier (injected test fault)"

// faultBody is POST /v1/devices/{id}/prepare/fault's body: attach arms
// the device's attaches in place of its preparations.
type faultBody struct {
	Count  int  `json:"count"`
	Attach bool `json:"attach"`
}

// faultResult is the answer of both fault routes: how many preparations
// and attaches of the device are still faked.
type faultResult struct {
	daemon.Envelope
	Device       string `json:"device"`
	Faults       int    `json:"faults"`
	AttachFaults int    `json:"attachFaults"`
}

// takeFault spends one of id's armed faults; false when it has none. Only
// a preparation calls it (read, with probe false, on an iPhone): a wake or
// an address read under a probe hold never spends one.
func (p *preparer) takeFault(id string) (left int, ok bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := p.faults[id]
	if n <= 0 {
		return 0, false
	}
	n--
	if n == 0 {
		delete(p.faults, id)
	} else {
		p.faults[id] = n
	}
	return n, true
}

// setFaults arms id's next n preparations to fail; 0 clears them.
func (p *preparer) setFaults(id string, n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.faults = setCount(p.faults, id, n)
}

// setAttachFaults arms id's next n attaches to fail; 0 clears them.
func (p *preparer) setAttachFaults(id string, n int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.attachFaults = setCount(p.attachFaults, id, n)
}

// faultCounts is how many preparations and attaches of id are still
// faked.
func (p *preparer) faultCounts(id string) (faults, attachFaults int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.faults[id], p.attachFaults[id]
}

// setCount sets m[id] to n, deleting it at 0, and returns m (made when
// nil).
func setCount(m map[string]int, id string, n int) map[string]int {
	if n == 0 {
		delete(m, id)
		return m
	}
	if m == nil {
		m = map[string]int{}
	}
	m[id] = n
	return m
}

// injectedFault is the preparation result an armed fault gives.
func injectedFault() readResult {
	return readResult{wdaErr: errors.New(injectedDestinationFault)}
}

// handlePrepareFault serves POST /v1/devices/{id}/prepare/fault, which
// arms {"count": n} (1 to faultMax) faked destination failures for the
// iPhone's next preparations, or, with "attach": true, for the Apple
// device's next attaches (an iPhone, iPad or Apple TV), and DELETE, which
// clears what is left of both. Only the admin socket may (403 on the front
// socket, and on a request a peer forwards); a device that is not a shared
// physical iPhone (for an attach or DELETE, a shared Apple device) is 400.
func (s *Server) handlePrepareFault(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if c := daemon.CallerFrom(r.Context()); c.Remote {
		e := daemon.Forbidden("faking device %s's preparation failure is for its node's admin socket", id)
		s.LogForbidden(r, e)
		daemon.WriteError(w, e)
		return
	}
	d, listed := s.Registry().Lookup(id)
	if !listed {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id))
		return
	}
	var body faultBody
	if r.Method == http.MethodPost {
		if e := daemon.DecodeBody(r, &body); e != nil {
			daemon.WriteError(w, e)
			return
		}
	}
	apple := d.Ready && s.appleHardware(d) && s.sharedInfo(d)
	switch {
	case r.Method == http.MethodDelete || body.Attach:
		if !apple {
			daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "device %s is not a shared Apple device (an iPhone, iPad or Apple TV); only an Apple device's attach or an iPhone's preparation can be faked to fail", id))
			return
		}
	case !d.Ready || !s.preparable(d) || !s.sharedInfo(d) || d.Platform != "ios":
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "device %s is not a shared physical iPhone; only an iPhone's preparation can be faked to fail", id))
		return
	}
	caller := daemon.DescribeCaller(daemon.CallerFrom(r.Context()))
	if r.Method == http.MethodPost {
		if body.Count < 1 || body.Count > faultMax {
			daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "count must be 1 to %d", faultMax))
			return
		}
		if body.Attach {
			s.prep.setAttachFaults(id, body.Count)
			logger.Warn("prepare %s: its next %d attaches fail with an injected destination fault, for %s", id, body.Count, caller)
		} else {
			s.prep.setFaults(id, body.Count)
			logger.Warn("prepare %s: its next %d preparations fail with an injected destination fault, for %s", id, body.Count, caller)
		}
	} else {
		s.prep.setFaults(id, 0)
		s.prep.setAttachFaults(id, 0)
		logger.Info("prepare %s: injected destination faults cleared, for %s", id, caller)
	}
	faults, attachFaults := s.prep.faultCounts(id)
	daemon.WriteJSON(w, http.StatusOK, faultResult{Envelope: daemon.Envelope{OK: true}, Device: id, Faults: faults, AttachFaults: attachFaults})
}
