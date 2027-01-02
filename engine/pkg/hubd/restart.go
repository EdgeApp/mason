package hubd

// A restart of a phone.
//
// It runs under a hold of its own, taken under s.leaseMu and p.mu in the step
// that decides whether it may begin. While the hold lasts the phone is listed
// as restarting, also when nothing lists it, and is nobody's: no lease of it
// is granted, no command of its holder runs, and nothing else prepares, reads,
// wakes or recovers it (idleLocked). Its lease, when it has one, stays.
//
// The hold ends by itself: restartCloseMax for the sessions to close, then
// phonerestart's bounds for the commands (1 minute) and the phone's return (5
// minutes), restartLaneMax for the preparation lane, and prepareMax for the
// preparation.
//
// Nothing slow runs under a lock here. What is known of the restart is in
// restartFacts, which outlives the hold.

import (
	"cmp"
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/phonerestart"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

// restartReservationLead is how soon a reservation must start to keep its
// phone from being restarted: a restart's bounds together, rounded up.
const restartReservationLead = 15 * time.Minute

// Variables for tests.
var (
	// restartCloseMax bounds the wait for the lease's sessions to close: a
	// phone that hangs may be why it is restarted.
	restartCloseMax = 30 * time.Second
	// restartLaneMax is how long the phone's preparation waits for the lane
	// under the hold.
	restartLaneMax = 4 * time.Minute
)

// phoneWays are the ways to a phone that each preparer uses; the package's
// tests put some there that reach none.
var phoneWays = phonerestart.Real

const (
	restartCommand   = "restartDevice" // its name in the command log
	lateForLane      = "it is back; its preparation still waits behind other phones"
	awaitsUnlock     = "waits for its first unlock"
	enterPasscode    = "enter the passcode on the phone"
	mayAwaitPasscode = "it may be waiting for its passcode"
)

// restartAsk is a restart to make.
type restartAsk struct {
	d       daemon.DeviceInfo // the phone as it is listed
	by, why string
	origin  audit.Origin
	args    map[string]any
	// lease is the lease of the caller, whose sessions are closed first;
	// nil for none.
	lease *leaseEntry
	// still, when set, says under s.leaseMu and p.mu, as the hold is taken,
	// that the restart is still to be made.
	still func() bool
}

// restartHold is a restart that runs.
type restartHold struct {
	restartAsk
	since time.Time
	began time.Time // on the real clock, for its record
	// preparing is set once the phone's preparation is the hold's: it waits
	// for the lane ahead of the others. Under preparer.mu.
	preparing bool
	// ended is set once the hold is over. Under preparer.mu.
	ended bool
	lift  func() // ends the bar of its attaches
}

// restartHolds are the restarts that run, by device. Its lock is taken last.
type restartHolds struct {
	mu   sync.Mutex
	byID map[string]*restartHold
	// past are the phones' last holds that ended, at most one each.
	past map[string]pastHold
}

// pastHold is a hold that ended at at, on the real clock.
type pastHold struct {
	*restartHold
	at time.Time
	// listed is set once a whole discovery that began after at may answer
	// GET /v1/devices.
	listed bool
}

func (h *restartHolds) of(id string) *restartHold {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.byID[id]
}

func (h *restartHolds) begin(id string, hold *restartHold) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.byID == nil {
		h.byID, h.past = map[string]*restartHold{}, map[string]pastHold{}
	}
	h.byID[id] = hold
}

func (h *restartHolds) end(id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.past[id] = pastHold{restartHold: h.byID[id], at: time.Now()}
	delete(h.byID, id)
}

// since are the holds that run, and those that had not ended at began.
func (h *restartHolds) since(began time.Time) []*restartHold {
	out := h.all()
	h.mu.Lock()
	defer h.mu.Unlock()
	for id, past := range h.past {
		if h.byID[id] == nil && !began.After(past.at) {
			out = append(out, past.restartHold)
		}
	}
	return out
}

// listing notes that a whole discovery for GET /v1/devices was made, which
// began at began.
func (h *restartHolds) listing(began time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for id, past := range h.past {
		if began.After(past.at) {
			past.listed = true
			h.past[id] = past
		}
	}
}

// unlisted are the holds that run, and those that ended since the last such
// discovery began: what it found may lack their phones.
func (h *restartHolds) unlisted() []*restartHold {
	out := h.all()
	h.mu.Lock()
	defer h.mu.Unlock()
	for id, past := range h.past {
		if h.byID[id] == nil && !past.listed {
			out = append(out, past.restartHold)
		}
	}
	return out
}

// all are the holds that run, by device id.
func (h *restartHolds) all() []*restartHold {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []*restartHold
	for _, hold := range h.byID {
		out = append(out, hold)
	}
	slices.SortFunc(out, func(a, b *restartHold) int { return strings.Compare(a.d.ID, b.d.ID) })
	return out
}

// restartOf is the restart that holds device id; nil for none.
func (s *Server) restartOf(id string) *restartHold {
	if s.prep == nil {
		return nil
	}
	return s.prep.holds.of(id)
}

// restartRefusal is DEVICE_IN_USE while a restart holds device id, listed or
// not; nil otherwise.
func (s *Server) restartRefusal(id string) *daemon.Error {
	h := s.restartOf(id)
	if h == nil {
		return nil
	}
	return h.refusal()
}

func (h *restartHold) refusal() *daemon.Error {
	return notReadyErr(daemon.Errorf(daemon.CodeDeviceInUse, "device %s is restarting", h.d.ID), daemon.HeldByRestart, rfc3339(h.since))
}

// offListRefusal refuses device id, which nothing lists, while the hub itself
// has it away: a restart, or a USB recovery. nil when it is just not there.
func (s *Server) offListRefusal(id string) *daemon.Error {
	if e := s.restartRefusal(id); e != nil {
		return e
	}
	return s.usbHoldRefusal(id)
}

// Away is device id as it was listed when the restart that holds it began.
func (s *Server) Away(id string) (daemon.DeviceInfo, bool) {
	h := s.restartOf(id)
	if h == nil {
		return daemon.DeviceInfo{}, false
	}
	return h.away(), true
}

// away is the phone as it was listed when the restart began.
func (h *restartHold) away() daemon.DeviceInfo {
	d := h.d
	d.Attached, d.Busy, d.AttachedAt, d.AppID, d.ReportDir = false, false, "", "", ""
	return d
}

// withAway is the whole listing devs, which began at began, with every phone
// under a restart then or now as it was when that restart began, listed or not;
// with ready, as one that is ready.
func (s *Server) withAway(began time.Time, devs []daemon.DeviceInfo, ready bool) []daemon.DeviceInfo {
	holds := s.prep.holds.since(began)
	if len(holds) == 0 {
		return devs
	}
	out := slices.Clone(devs)
	for _, h := range holds {
		d := h.d
		d.Ready = d.Ready || ready
		i := slices.IndexFunc(out, func(o daemon.DeviceInfo) bool { return o.ID == d.ID })
		if i >= 0 {
			out[i] = d
		} else {
			out = append(out, d)
		}
	}
	return out
}

// withRestarting is a listing devs with the phones that it lacks as a restart
// holds them, or held them when it was made.
func (s *Server) withRestarting(devs []daemon.DeviceInfo) []daemon.DeviceInfo {
	if s.prep == nil {
		return devs
	}
	for _, h := range s.prep.holds.unlisted() {
		if !slices.ContainsFunc(devs, func(d daemon.DeviceInfo) bool { return d.ID == h.d.ID }) {
			devs = append(slices.Clone(devs), h.away())
		}
	}
	return devs
}

// annotateRestart lists d as restarting while a restart holds it, with what
// the phone cannot say of itself meanwhile.
func (s *Server) annotateRestart(d *daemon.DeviceInfo) {
	h := s.restartOf(d.ID)
	if h == nil {
		return
	}
	d.State, d.Ready, d.Fault, d.Available = daemon.StateRestarting, false, "", false
	d.Name, d.Model = cmp.Or(d.Name, h.d.Name), cmp.Or(d.Model, h.d.Model)
	d.OSVersion = cmp.Or(d.OSVersion, h.d.OSVersion)
}

// restartView is device id's prep while a restart holds it, and the address it
// had, which its forwards keep; nil otherwise.
func (p *preparer) restartView(id string) (*daemon.DevicePrep, *daemon.DeviceAddress) {
	h := p.holds.of(id)
	if h == nil {
		return nil, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	since := h.since
	var addr *daemon.DeviceAddress
	if rec := p.recs[id]; rec != nil {
		if rec.state != daemon.PrepReady && !rec.since.IsZero() && rec.since.Before(since) {
			since = rec.since
		}
		if rec.address != nil {
			a := *rec.address
			addr = &a
		}
	}
	return &daemon.DevicePrep{State: daemon.PrepPreparing, Step: daemon.PrepStepRestart, Since: rfc3339(since), Recovery: p.recoveryLocked(id)}, addr
}

// leftForHandLocked is the prep of phone id that its restart left for a person
// and that has no record, as it is not listed ready; nil for any other. The
// caller holds p.mu.
func (p *preparer) leftForHandLocked(id string) *daemon.DevicePrep {
	facts := p.s.restarts.of(id)
	hand := facts.needsHand()
	if hand == nil {
		return nil
	}
	step, reason := daemon.PrepStepRestart, facts.Restart.Reason
	switch {
	case hand.Reason == daemon.NeedsUnreachable:
		step, reason = daemon.PrepStepConnection, hand.Message
	case facts.ReadLocked:
		step = daemon.PrepStepUnlock
	}
	return &daemon.DevicePrep{State: daemon.PrepFailed, Step: step, Reason: reason, Since: hand.Since,
		NeedsHand: hand, Recovery: p.recoveryLocked(id)}
}

// mockRestartPrep is mock id's prep: what its props say (prep), with its
// restart.
func (s *Server) mockRestartPrep(id string, prep *daemon.DevicePrep) *daemon.DevicePrep {
	if running, _ := s.prep.restartView(id); running != nil {
		return running
	}
	last := s.restarts.of(id).restart()
	if prep == nil && last == nil {
		return nil
	}
	out := daemon.DevicePrep{State: daemon.PrepReady}
	if prep != nil {
		out = *prep
	}
	if last != nil {
		r := daemon.DeviceRecovery{}
		if out.Recovery != nil {
			r = *out.Recovery
		}
		r.Restart = last
		out.Recovery = &r
	}
	return &out
}

// neverRestarts is why device d cannot be restarted whoever asks, "" for a
// phone and for a mock that a test gave an outcome.
func (s *Server) neverRestarts(d daemon.DeviceInfo) string {
	m, mock := s.mockProps(d.ID)
	switch {
	case mock && m.Restart != "" || s.preparable(d):
		return ""
	case mock:
		return "it is a mock, which has nothing to restart"
	case d.Provider != "":
		return "it is a cloud phone, which its provider starts anew for each lease"
	case daemon.IsBrowser(d):
		return "it is a browser, which starts anew with each attach"
	case daemon.IsComputer(d):
		return "it is the computer itself, which Mason does not restart"
	case d.Kind == "tv":
		return "it is a TV; only a physical phone or tablet is restarted"
	case d.Kind == "simulator":
		return "it is a simulator; stop it and boot it again instead"
	case isEmulator(d):
		return "it is an emulator; stop it and boot it again instead"
	}
	return "only a physical phone or tablet is restarted"
}

// handleRestart serves POST /v1/devices/{id}/restart: the phone is restarted
// for the holder of its lease, who keeps it, or, when nobody holds it, for a
// caller with testDevices.manage. It answers once the hold is taken and the
// holder's sessions are closed.
func (s *Server) handleRestart(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ask := restartAsk{by: daemon.RestartByPerson, why: "a person asked for it", origin: daemon.RecordContextFrom(r), args: map[string]any{}}
	refused := func(e *daemon.Error) {
		if rec := s.Audit(); rec.Enabled() {
			rec.Record(audit.Entry{Origin: ask.origin, Device: id, Kind: audit.KindCommand, Name: restartCommand,
				Args: ask.args, Result: audit.ResultRefused, Error: e.Message})
		}
		daemon.WriteError(w, e)
	}
	var req daemon.RestartRequest
	if e := daemon.DecodeBody(r, &req); e != nil {
		refused(e)
		return
	}
	ask.args["allowPasscode"] = req.AllowPasscode
	s.startDue()
	listed := false
	if s.sharedWith(r, id) {
		if ask.d, listed = s.Registry().Lookup(id); !listed {
			ask.d, listed = s.Away(id)
		}
	}
	if !listed || !s.sharedInfo(ask.d) {
		refused(daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id))
		return
	}
	if why := s.neverRestarts(ask.d); why != "" {
		refused(daemon.Errorf(daemon.CodeCapabilityUnavailable, "device %s cannot be restarted: %s", id, why).WithDetails("device", id, "reason", why))
		return
	}
	h, e := s.beginRestart(r, ask, req.AllowPasscode)
	if e != nil {
		if e.Code == daemon.CodeForbidden {
			s.LogForbidden(r, e)
		}
		refused(e)
		return
	}
	var answer daemon.RestartStarted
	if h.lease != nil {
		if lease, ok := s.AttachmentLease(id); ok && lease == h.lease.ended {
			answer.Restart = &daemon.RestartEffect{Reattach: true}
		}
	}
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		if h.lease != nil {
			s.DetachLease(h.lease.ended)
		}
	}()
	ready := make(chan struct{})
	go s.prep.runRestart(h, closed, ready)
	<-ready
	devs := []daemon.DeviceInfo{ask.d}
	s.annotate(devs)
	present(devs)
	s.ApplyDeviceConfig(devs)
	answer.OK, answer.Device = true, devs[0]
	daemon.WriteJSON(w, http.StatusOK, answer)
}

// beginRestart decides whether the caller of r may have ask's phone restarted
// now, and takes the restart's hold in the same step.
func (s *Server) beginRestart(r *http.Request, ask restartAsk, allowPasscode bool) (*restartHold, *daemon.Error) {
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	lease, e := s.mayRestartLocked(r, ask.d)
	if e != nil {
		return nil, e
	}
	if ask.lease = lease; lease != nil {
		ask.origin.LeaseID = lease.id
	}
	return s.prep.takeRestartLocked(ask, allowPasscode)
}

// mayRestartLocked is whether the caller of r may restart phone d, by who it
// is and by who has the phone or is soon to have it: as the holder of the
// returned lease, or, with nil, for a phone nobody holds. The caller holds
// s.leaseMu.
func (s *Server) mayRestartLocked(r *http.Request, d daemon.DeviceInfo) (holder *leaseEntry, _ *daemon.Error) {
	c := daemon.CallerFrom(r.Context())
	now := s.leases.now()
	s.leases.mu.Lock()
	cur := s.leases.byDevice[d.ID]
	if cur != nil && cur.id == r.Header.Get(daemon.HeaderLease) && cur.liveAt(now) && ownsLease(c.Principal, cur) {
		holder = cur
	}
	s.leases.mu.Unlock()
	if holder == nil {
		if c.Remote && !c.Principal.Has(daemon.PermTestDevicesManage) {
			return nil, daemon.Forbidden("restarting device %s needs a lease on it, sent in %s, or %s", d.ID, daemon.HeaderLease, daemon.PermTestDevicesManage)
		}
		if cur != nil {
			return nil, overlapErr(d.ID, cur)
		}
	}
	if e := s.reservedWithin(d.ID, now, restartReservationLead); e != nil {
		return nil, overlapErr(d.ID, e)
	}
	return holder, nil
}

// takeRestartLocked takes the hold of a restart of ask.d, unless something
// else is at work on the phone, or it has or may have a passcode and
// allowPasscode is false. The caller holds s.leaseMu, and runs the restart.
func (p *preparer) takeRestartLocked(ask restartAsk, allowPasscode bool) (*restartHold, *daemon.Error) {
	s, id := p.s, ask.d.ID
	if e := s.restartRefusal(id); e != nil {
		return nil, e
	}
	if e := s.occupiedLocked(ask.d, ask.lease); e != nil {
		return nil, e
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	switch {
	case p.ctx.Err() != nil:
		return nil, daemon.Errorf(daemon.CodeDaemonUnavailable, "hub is shutting down")
	case p.usbHeldLocked(id):
		return nil, usbHoldErr(id, p.episodes[id].heldSince)
	case p.cd.resetting && ask.d.Platform == "ios":
		return nil, p.cdRefusalLocked(id)
	case rec != nil && rec.running && rec.state == daemon.PrepPreparing:
		return nil, notReadyErr(daemon.Errorf(daemon.CodeDeviceInUse, "device %s is preparing (%s)", id, rec.step), daemon.HeldByPreparation, rfc3339(rec.since))
	case rec != nil && (rec.running || rec.probing):
		return nil, notReadyErr(daemon.Errorf(daemon.CodeDeviceInUse, "device %s is having its address read; try again", id), daemon.HeldByProbe, rfc3339(rec.heldSince))
	}
	if ask.still != nil && !ask.still() {
		return nil, daemon.Errorf(daemon.CodeDeviceInUse, "device %s is not to be restarted now", id)
	}
	if code := s.restarts.of(id).passcode(); code != phonestate.PasscodeNone && !allowPasscode && !s.isMock(id) {
		has := "may have a passcode"
		if code == phonestate.PasscodeSet {
			has = "has a passcode"
		}
		return nil, daemon.Errorf(daemon.CodeUsage, "device %s %s; after a restart somebody must enter it on the phone. Send allowPasscode to restart it anyway", id, has).
			WithDetails("device", id, "passcode", string(code))
	}
	now := p.now()
	h := &restartHold{restartAsk: ask, since: now, began: time.Now()}
	p.holds.begin(id, h)
	// Barred in the same step: no attach lands between the two.
	h.lift = s.BarAttach(id, h.refusal)
	if rec != nil && rec.wakeQueued {
		rec.wakeQueued = false
		rec.wakeGen++
	}
	s.restarts.edit(id, func(facts *phoneFacts) {
		e := &facts.Restart
		if ask.by == daemon.RestartByMason {
			e.Count++
			e.TriedAt = now.UTC().Truncate(time.Second)
		}
		e.LastAt, e.By, e.Why = now.UTC().Truncate(time.Second), ask.by, ask.why
		e.Running, e.Outcome, e.Reason, e.Seen, e.ReadySince = true, "", "", "", time.Time{}
		facts.NeedsHand = daemon.NeedsHand{}
	})
	p.runs.add()
	return h, nil
}

// occupiedLocked is DEVICE_IN_USE while device d is in use by anything but
// lease (nil: by anything). The caller holds s.leaseMu.
func (s *Server) occupiedLocked(d daemon.DeviceInfo, lease *leaseEntry) *daemon.Error {
	if lease == nil {
		if s.idleLocked(d.ID) {
			return nil
		}
		return s.inUseRefusalLocked(d)
	}
	if s.leases.tearingDown(d.ID) {
		return beingReleasedErr(d.ID)
	}
	if owner := s.cfg.FindDeviceOwner(d.ID); owner != nil {
		return daemon.Errorf(daemon.CodeDeviceInUse, "device %s is attached to daemon %q (pid %d)", d.ID, owner.Name, owner.Info.PID).
			WithDetails("heldBy", daemon.HeldByDaemon, "owner", owner.Name, "ownerPid", owner.Info.PID)
	}
	return nil
}

// restartEnd is how a restart ended.
type restartEnd struct {
	outcome, reason string
	// step is where the phone failed, for its record; "" leaves the record
	// as the phone's preparation left it.
	step string
	// hand is what a person must do, for needs (daemon.NeedsPasscode, …); ""
	// for nothing.
	hand, needs string
	// late is that the preparation still waits for the lane.
	late bool
}

// runRestart makes restart h, once the holder's sessions have closed (closed)
// or had their time; it closes ready then. It was counted in p.runs.
func (p *preparer) runRestart(h *restartHold, closed <-chan struct{}, ready chan<- struct{}) {
	defer p.runs.done()
	id := h.d.ID
	logger.Info("restart %s: %s", id, h.why)
	wait := time.NewTimer(restartCloseMax)
	defer wait.Stop()
	select {
	case <-closed:
	case <-wait.C:
		logger.Warn("restart %s: its session did not close within %v; restarting it all the same", id, restartCloseMax)
	case <-p.ctx.Done():
	}
	close(ready)
	// Before the command: an engine that stops meanwhile finds it.
	p.s.restarts.save()
	end := p.restartPhone(h)
	if p.ctx.Err() != nil {
		// The next engine settles it, from restarts.json.
		p.recordRestart(h, restartEnd{outcome: daemon.RestartUnsure, reason: restartStopped})
		return
	}
	p.endRestart(h, end)
}

// saw notes what was seen of restart h.
func (p *preparer) saw(h *restartHold, step string) {
	logger.Info("restart %s: %s", h.d.ID, step)
	changed := p.s.restarts.edit(h.d.ID, func(facts *phoneFacts) {
		facts.Restart.Seen = step
		if step == phonerestart.SeenSent && h.d.Platform == "android" && !p.s.isMock(h.d.ID) {
			facts.AwaitsUnlock, facts.ReadLocked = true, false
		}
	})
	if changed {
		p.s.saveFacts()
	}
}

// restartPhone restarts h's phone, follows it and prepares it.
func (p *preparer) restartPhone(h *restartHold) restartEnd {
	id := h.d.ID
	if m, ok := p.s.mockProps(id); ok {
		return p.restartMock(h, m.Restart)
	}
	android := h.d.Platform == "android"
	var sent time.Time
	left := false
	err := p.phones.Restart(p.ctx, phonerestart.Phone{ID: id, Android: android}, func(step string) {
		switch step {
		case phonerestart.SeenSent:
			sent = p.phones.Now()
		case phonerestart.SeenLeft:
			left = true
		}
		p.saw(h, step)
	})
	if err != nil {
		end := p.notBack(h, daemon.PrepStepRestart, err.Error(), left)
		if errors.Is(err, phonerestart.ErrNotSent) {
			end.hand, end.needs = unreachedMessage, daemon.NeedsUnreachable
		}
		return end
	}
	if android {
		unlock, err := p.phones.AwaitUnlock(p.ctx, id, sent)
		switch {
		case err != nil:
			return p.notBack(h, daemon.PrepStepConnection, "adb: "+err.Error(), true)
		case unlock == phonestate.UnlockWaiting:
			return restartEnd{outcome: daemon.RestartUnsure, reason: awaitsUnlock, step: daemon.PrepStepUnlock}
		}
		p.unlocked(id)
	}
	return p.prepareRestarted(h)
}

// notBack is the end of restart h whose phone failed at step for reason. left
// is that it had left: it may then wait for a passcode.
func (p *preparer) notBack(h *restartHold, step, reason string, left bool) restartEnd {
	end := restartEnd{outcome: daemon.RestartFailed, reason: reason, step: step}
	if left && p.s.restarts.of(h.d.ID).passcode() != phonestate.PasscodeNone {
		end.hand, end.needs = mayAwaitPasscode, daemon.NeedsPasscode
	}
	return end
}

// restartMock plays a mock's restart to the outcome a test gave it.
func (p *preparer) restartMock(h *restartHold, outcome string) restartEnd {
	steps := map[string]int{daemon.RestartOK: len(restartSteps), daemon.RestartUnsure: len(restartSteps) - 1}[outcome]
	for _, step := range restartSteps[:max(steps, 1)] {
		p.saw(h, step)
	}
	end := restartEnd{outcome: outcome}
	if outcome != daemon.RestartOK {
		end.reason = "the mock's restart is " + outcome
	}
	return end
}

// prepareRestarted prepares h's phone, back from its restart, in the
// preparation lane ahead of whatever else waits for it.
func (p *preparer) prepareRestarted(h *restartHold) restartEnd {
	id := h.d.ID
	if !p.s.sharedInfo(h.d) {
		return restartEnd{outcome: daemon.RestartUnsure, reason: "it is back, and is no longer shared"}
	}
	p.mu.Lock()
	if h.d.Platform == "ios" {
		p.answersLocked(id) // its lockdown did; an Android phone's shell is to
	}
	rec := p.recs[id]
	if rec == nil {
		rec = &prepState{platform: h.d.Platform}
		p.recs[id] = rec
	}
	h.preparing = true
	wasReady := rec.state == "" || rec.state == daemon.PrepReady
	run := p.beginLocked(id, rec, false)
	if wasReady {
		rec.since = h.since
	}
	p.mu.Unlock()
	run.run() // it ends the hold itself when it waited too long for the lane
	p.mu.Lock()
	state, reason := rec.state, rec.reason
	dropped := p.recs[id] != rec || rec.gen != run.gen
	ended := h.ended
	p.mu.Unlock()
	switch {
	case ended:
		return restartEnd{} // it waited too long for the lane (enterLane)
	case dropped:
		return restartEnd{outcome: daemon.RestartUnsure, reason: "it is back, and is no longer shared"}
	case state != daemon.PrepReady:
		// An Android phone that got here has been unlocked.
		return p.notBack(h, "", reason, h.d.Platform == "ios")
	case h.d.Platform == "ios" && reason == noAppleTeam:
		return restartEnd{outcome: daemon.RestartOK, reason: "its preparation was skipped: " + noAppleTeam}
	}
	p.saw(h, daemon.SeenPrepared)
	return restartEnd{outcome: daemon.RestartOK}
}

// enterLane waits for the preparation lane of rec's phone id, and reports
// whether run gen goes on. A restart's preparation goes ahead of the others
// for restartLaneMax; then its hold ends, and an idle phone's waits on as any
// other, while that of a phone in use is given up.
func (p *preparer) enterLane(ctx context.Context, id string, rec *prepState) (entered bool) {
	l := p.lanes[rec.platform]
	p.mu.Lock()
	h := p.holds.of(id)
	ahead := h != nil && h.preparing
	p.mu.Unlock()
	if ahead {
		switch {
		case l.lockAhead(ctx, restartLaneMax):
			return true
		case ctx.Err() != nil:
			return false
		case !p.endRestart(h, restartEnd{outcome: daemon.RestartUnsure, reason: lateForLane, late: true}):
			return false
		}
	}
	l.Lock()
	return true
}

// endRestart ends hold h as end says, once. With end.late it reports whether
// the phone's preparation goes on waiting for the lane.
func (p *preparer) endRestart(h *restartHold, end restartEnd) (goesOn bool) {
	s, id := p.s, h.d.ID
	s.leaseMu.Lock()
	idle := s.unusedLocked(id)
	p.mu.Lock()
	if h.ended {
		p.mu.Unlock()
		s.leaseMu.Unlock()
		return false
	}
	h.ended = true
	p.holds.end(id)
	now := p.now()
	rec := p.recs[id]
	if rec == nil && end.step != "" && !p.cd.unshared[id] && s.sharedInfo(h.d) {
		rec = &prepState{platform: h.d.Platform}
		p.recs[id] = rec
	}
	s.restarts.edit(id, func(facts *phoneFacts) {
		e := &facts.Restart
		e.Running, e.Outcome, e.Reason = false, end.outcome, end.reason
		if end.hand != "" {
			facts.NeedsHand = daemon.NeedsHand{Reason: end.needs, Message: end.hand, Since: rfc3339(now)}
		}
	})
	wasReady := rec != nil && (rec.state == "" || rec.state == daemon.PrepReady)
	switch {
	case rec == nil:
	case end.step == daemon.PrepStepUnlock:
		p.failUnlockLocked(id, rec, now)
		p.answerLocked(id, rec)
	case end.step != "":
		p.failPhoneLocked(id, rec, end.step, end.reason, now)
		p.answerLocked(id, rec)
	case end.late && idle:
		goesOn = true
	case end.late:
		rec.gen++
		rec.running, rec.cancel = false, nil
		p.inUseLocked(id, rec, "its restart ended")
	}
	if end.step != "" && wasReady {
		rec.since = h.since
	}
	if rec != nil {
		p.readyFactsLocked(id, rec)
	}
	p.persistLater()
	p.mu.Unlock()
	s.leaseMu.Unlock()
	h.lift()
	s.saveFacts()
	p.recordRestart(h, end)
	p.passcodesSoon()
	return goesOn
}

// recordRestart writes restart h's result to the engine's log and the command
// log.
func (p *preparer) recordRestart(h *restartHold, end restartEnd) {
	id := h.d.ID
	seen := p.s.restarts.of(id).Restart.seen()
	text := end.outcome
	if end.reason != "" {
		text += ": " + end.reason
	}
	logger.Info("restart %s: %s (seen: %s)", id, text, strings.Join(seen, ", "))
	rec := p.s.Audit()
	if !rec.Enabled() {
		return
	}
	args := map[string]any{"seen": seen}
	for k, v := range h.args {
		args[k] = v
	}
	result := map[string]audit.Result{daemon.RestartOK: audit.ResultOK, daemon.RestartFailed: audit.ResultFailed}[end.outcome]
	errText := end.reason
	switch result {
	case "":
		result = audit.ResultUnsure
	case audit.ResultOK:
		errText = ""
	}
	rec.Record(audit.Entry{Origin: h.origin, Device: id, Kind: audit.KindCommand, Name: restartCommand, Args: args,
		Result: result, Error: errText, Start: h.began, Duration: time.Since(h.began)})
}

// handleRestartProgress serves GET /v1/devices/{id}/restart, from memory: the
// restart that runs, or the last one.
func (s *Server) handleRestartProgress(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	facts := s.restarts.of(id)
	// As the phone is known, listed or not: a listing would be a discovery.
	d := daemon.DeviceInfo{ID: id, Name: facts.Name, Kind: "device"}
	if h := s.restartOf(id); h != nil {
		d = h.d
	}
	if daemon.CallerFrom(r.Context()).Remote && !s.sharedInfo(d) && !s.heldBy(r, id) {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id))
		return
	}
	e := facts.Restart
	if e.LastAt.IsZero() {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s has no restart on record", id))
		return
	}
	daemon.WriteJSON(w, http.StatusOK, daemon.RestartResult{Envelope: daemon.Envelope{OK: true}, Restart: daemon.RestartProgress{
		Running: e.Running, LastAt: rfc3339(e.LastAt), By: e.By, Seen: e.seen(), Outcome: e.Outcome, Reason: e.Reason, NeedsHand: facts.needsHand()}})
}

// failPhoneLocked fails phone id's record rec at step for reason: one that
// does not answer, or that waits for a person. It is prepared again p.retry
// later, or as it is listed again; an unreachable one only once it answers. The
// caller holds p.mu, and makes it the phone's last answer when it is one.
func (p *preparer) failPhoneLocked(id string, rec *prepState, step, reason string, now time.Time) {
	setSince(rec, daemon.PrepFailed, now)
	rec.state, rec.step, rec.reason, rec.retryAt, rec.address = daemon.PrepFailed, step, reason, now.Add(p.retry), nil
	rec.destination, rec.failedAt = false, now
	if p.unreachableLocked(id) {
		rec.retryAt = time.Time{}
		logger.Warn("prepare %s: failed (%s): %s; prepared again once it answers", id, step, reason)
		return
	}
	logger.Warn("prepare %s: failed (%s): %s; retried at %s", id, step, reason, rfc3339(rec.retryAt))
}

// failUnlockLocked fails Android phone id's record rec, since the phone was
// read as locked: it waits for somebody to unlock it for the first time since
// it booted, who then may have changed its passcode. The caller holds p.mu,
// and has the facts written.
func (p *preparer) failUnlockLocked(id string, rec *prepState, now time.Time) {
	p.failPhoneLocked(id, rec, daemon.PrepStepUnlock, awaitsUnlock, now)
	p.s.restarts.edit(id, func(facts *phoneFacts) {
		facts.AwaitsUnlock, facts.ReadLocked, facts.UsedSince = true, true, facts.Passcode != ""
		if facts.NeedsHand.Message != enterPasscode {
			facts.NeedsHand = daemon.NeedsHand{Reason: daemon.NeedsPasscode, Message: enterPasscode, Since: rfc3339(now)}
		}
	})
}

// unlocked ends the wait for Android phone id's first unlock.
func (p *preparer) unlocked(id string) {
	if p.s.restarts.edit(id, func(facts *phoneFacts) {
		facts.AwaitsUnlock, facts.ReadLocked, facts.NeedsHand = false, false, daemon.NeedsHand{}
	}) {
		p.s.saveFacts()
	}
}

// errLocked is an Android phone that waits for its first unlock.
var errLocked = errors.New(awaitsUnlock)

// askUnlock asks an Android phone that was restarted whether it has been
// unlocked since, before it is read or prepared: nil when it has, or was not
// restarted; errLocked when it waits; else adb's error.
func (p *preparer) askUnlock(ctx context.Context, id string) error {
	facts := p.s.restarts.of(id)
	if !facts.AwaitsUnlock {
		return nil
	}
	answer, err := p.phones.Unlocked(ctx, id)
	if err == nil && answer == phonestate.UnlockUnknown && !facts.ReadLocked {
		// It may still boot: it has the time a phone in its hold has.
		answer, err = p.phones.AwaitUnlock(ctx, id, p.phones.Now())
	}
	switch {
	case answer == phonestate.UnlockWaiting || facts.ReadLocked && answer != phonestate.UnlockDone:
		// A phone read as locked stays so until it says that it is not.
		return errLocked
	case err != nil:
		return err
	}
	p.unlocked(id)
	return nil
}

// unlockEvery is how often a phone that waits for its first unlock is asked.
const unlockEvery = 30 * time.Second

// watchUnlocks asks, until ctx ends, the phones that wait for their first
// unlock.
func (p *preparer) watchUnlocks(ctx context.Context) {
	for phonerestart.Sleep(ctx, unlockEvery) == nil && p.ctx.Err() == nil {
		p.askUnlocks()
	}
}

// askUnlocks asks each listed phone that was restarted and not seen unlocked
// since, leased or not, whether it is now. One that is gets prepared at once
// when it is idle; one in use is its holder's again.
func (p *preparer) askUnlocks() {
	for _, id := range p.s.restarts.awaiting() {
		p.mu.Lock()
		rec := p.recs[id]
		// A phone that adb does not list as working has no record.
		skip := rec == nil || rec.running || rec.probing
		p.mu.Unlock()
		if skip || p.holds.of(id) != nil {
			continue
		}
		err := p.askUnlock(p.ctx, id)
		if err != nil && !errors.Is(err, errLocked) {
			continue // it says nothing of the lock
		}
		p.unlockAnswered(id, rec, err == nil)
	}
}

// unlockAnswered follows phone id, with record rec, that said whether it is
// unlocked.
func (p *preparer) unlockAnswered(id string, rec *prepState, unlocked bool) {
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.recs[id] != rec || rec.running || rec.probing || p.holds.of(id) != nil {
		return
	}
	switch {
	case !unlocked && rec.step != daemon.PrepStepUnlock:
		p.failUnlockLocked(id, rec, p.now())
		p.answerLocked(id, rec)
		p.persistLater()
		s.saveFacts()
	case !unlocked || rec.state != daemon.PrepFailed:
	case idle:
		logger.Info("prepare %s: unlocked; preparing it", id)
		p.startLocked(id, rec, false)
	default:
		p.inUseLocked(id, rec, "it was unlocked")
	}
}
