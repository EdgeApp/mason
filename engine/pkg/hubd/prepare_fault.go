package hubd

// prepare_fault.go: a test switch that fakes xcodebuild's destination
// failure for a shared iPhone's next preparations, so the engine's
// handling of that failure can be proven on a real phone whose
// WebDriverAgent works. Only the admin socket (masond, a tester on the
// node) may arm it; it is kept in memory, and an engine restart clears it.

import (
	"errors"
	"net/http"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// faultMax is the most preparations one arm fakes.
const faultMax = 10

// injectedDestinationFault is the failure an armed preparation records in
// place of WebDriverAgent's: xcodebuild's words when it cannot find the
// phone's destination, marked as the test's.
const injectedDestinationFault = "xcodebuild: error: Unable to find a destination matching the provided destination specifier (injected test fault)"

// faultBody is POST /v1/devices/{id}/prepare/fault's body.
type faultBody struct {
	Count int `json:"count"`
}

// faultResult is the answer of both fault routes: how many preparations
// of the device are still faked.
type faultResult struct {
	daemon.Envelope
	Device string `json:"device"`
	Faults int    `json:"faults"`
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
	if n == 0 {
		delete(p.faults, id)
		return
	}
	if p.faults == nil {
		p.faults = map[string]int{}
	}
	p.faults[id] = n
}

// injectedFault is the preparation result an armed fault gives.
func injectedFault() readResult {
	return readResult{wdaErr: errors.New(injectedDestinationFault)}
}

// handlePrepareFault serves POST /v1/devices/{id}/prepare/fault, which
// arms {"count": n} (1 to faultMax) faked destination failures for the
// iPhone's next preparations, and DELETE, which clears what is left. Only
// the admin socket may (403 on the front socket, and on a request a peer
// forwards); a device that is not a shared physical iPhone is 400.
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
	if !d.Ready || !s.preparable(d) || !s.sharedInfo(d) || d.Platform != "ios" {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "device %s is not a shared physical iPhone; only an iPhone's preparation can be faked to fail", id))
		return
	}
	n := 0
	if r.Method == http.MethodPost {
		var body faultBody
		if e := daemon.DecodeBody(r, &body); e != nil {
			daemon.WriteError(w, e)
			return
		}
		if body.Count < 1 || body.Count > faultMax {
			daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "count must be 1 to %d", faultMax))
			return
		}
		n = body.Count
	}
	s.prep.setFaults(id, n)
	if n > 0 {
		logger.Warn("prepare %s: its next %d preparations fail with an injected destination fault, for %s", id, n, daemon.DescribeCaller(daemon.CallerFrom(r.Context())))
	} else {
		logger.Info("prepare %s: injected destination faults cleared, for %s", id, daemon.DescribeCaller(daemon.CallerFrom(r.Context())))
	}
	daemon.WriteJSON(w, http.StatusOK, faultResult{Envelope: daemon.Envelope{OK: true}, Device: id, Faults: n})
}
