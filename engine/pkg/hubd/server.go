// Package hubd implements the lease and sharing policy of a maestro-d hub.
package hubd

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/browsers"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

type Server struct {
	*daemon.Server
	cfg  daemon.Config
	deps daemon.Deps

	leases         *leaseTable
	leaseMu        sync.Mutex
	writer         leaseWriter
	endedLog       endedLog
	teardowns      pending
	cloudLaunching int

	configEdits sync.Mutex      // serializes socket mutations, including publication
	removing    map[string]bool // protected by leaseMu; includes verified aliases
	// staleStarts are the stale attachments the last startDue found on the
	// devices of reservations whose start has come, for sweepLeases to
	// detach. Protected by leaseMu.
	staleStarts []*staleAttachment
	config      *configCache
	shareMu     sync.Mutex
	sharedIDs   map[string]bool
	shareSeen   map[string]shareAnswer
	shareGen    int
	// prep, with Config.PrepareDevices (Mason's engine), prepares the
	// shared phones and reads their addresses (prepare.go); nil otherwise.
	prep *preparer
	// restarts, with prep, is what the hub knows of its phones across their
	// absences and its own restarts (restart_state.go); nil otherwise.
	restarts *restartFacts

	// browsers is the hub's browser pool (browsers.go); nil without one.
	browsers     *browsers.Pool
	browserLocal browserState

	// fwd is the hub's port forwarding (forward.go).
	fwd forwardState
	// devtools gives the DevTools endpoint of the browser open on a device,
	// for its devtools forwards (forward_devtools.go); nil on a node
	// without browsers.
	devtools func(device string) (http.Handler, error)
}

func (s *Server) Bind(host *daemon.Server, cfg daemon.Config, deps daemon.Deps) {
	s.Server, s.cfg, s.deps = host, cfg, deps
	s.config = newConfigCache(daemon.DeviceConfigPath(cfg.DeviceConfig), s.forgetShares, s.configChanged)
	s.leases = newLeaseTable()
	s.writer.write = writeLeases
	s.endedLog.append = appendSynced
	s.removing = make(map[string]bool)
	s.sharedIDs = make(map[string]bool)
	s.shareSeen = make(map[string]shareAnswer)
	s.initForwards()
	if cfg.PrepareDevices {
		s.prep = newPreparer(s)
		s.restarts = newRestartFacts(restartsPath(cfg.Name))
		s.guardDeviceAddrs(true)
	}
}

func (s *Server) Start(ctx context.Context) error {
	if _, err := s.config.snapshot(time.Now(), true); err != nil {
		return err
	}
	if s.browsers != nil {
		// The stored probe is back; its probes end with the hub.
		s.browsers.Start(ctx)
	}
	if err := s.loadLeases(); err != nil {
		return err
	}
	if s.browsers != nil {
		// The browsers listed at the start, the restored leases' held
		// ones included, are the first publish's: listed once, here.
		s.listBrowsersAtStart()
		// No lease has a browser running yet: what an earlier run left
		// goes, but for the profiles of the durable leases just restored,
		// which last as long as their leases.
		s.browsers.Sweep(func(lease string) bool {
			_, ok := s.leases.get(lease)
			return ok
		})
	}
	share := s.shareList()
	if share == "" {
		share = "nothing (list devices in config.json's hubDevices)"
	}
	logger.Info("hub %q: leases on (max window %v%s); sharing %s; remote runShell %t", s.HubName(), s.hubLeaseMax(), leaseMaxNote(s.cfg.LeaseMaxDevices), share, s.cfg.AllowRemoteShell)
	go s.runLeaseSweeper(ctx)
	if s.prep != nil {
		logger.Info("hub %q: prepares its shared phones (address read again after %v idle, retried every %v)", s.HubName(), s.prep.stale, s.prep.retry)
		go s.prep.loop(ctx)
	}
	return nil
}

// guardDeviceAddrs registers (on) or removes the hub's prepared phones'
// addresses as netguard device addresses: a phone's WebDriverAgent and
// runner listen unauthenticated on its Wi-Fi address, which the listing
// shows, so a remote caller's browser device or session JavaScript on
// this hub never connects to it. A peer's phones come from the mesh's
// cached listings (pkg/hub).
func (s *Server) guardDeviceAddrs(on bool) {
	name := fmt.Sprintf("hub %p", s)
	if !on {
		netguard.SetDeviceAddrs(name, nil)
		return
	}
	netguard.SetDeviceAddrs(name, s.prep.addresses)
}

func (s *Server) Routes(mux *http.ServeMux) {
	if s.cfg.NoConfigAPI {
		// Mason's engine has no local config API: masond owns config.json.
		mux.HandleFunc("/v1/config/devices", noConfigAPI)
		mux.HandleFunc("/v1/config/devices/", noConfigAPI)
	} else {
		mux.HandleFunc("GET /v1/config/devices", s.localConfig(s.getConfigDevices))
		mux.HandleFunc("PUT /v1/config/devices/{id}", s.localConfig(s.putConfigDevice))
		mux.HandleFunc("DELETE /v1/config/devices/{id}", s.localConfig(s.deleteConfigDevice))
	}
	mux.HandleFunc("POST /v1/leases", s.acquisition(s.handleAcquireLease))
	mux.HandleFunc("POST /v1/reservations", s.acquisition(s.handleReserve))
	mux.HandleFunc("GET /v1/leases", s.handleListLeases)
	mux.HandleFunc("GET /v1/leases/{lid}", s.handleGetLease)
	mux.HandleFunc("POST /v1/leases/{lid}/renew", s.handleRenewLease)
	mux.HandleFunc("DELETE /v1/leases/{lid}", s.handleReleaseLease)
	mux.HandleFunc("POST /v1/holders/ended", s.handleHoldersEnded)
	s.forwardRoutes(mux)
	if s.prep != nil {
		mux.HandleFunc("POST /v1/devices/{id}/prepare", s.handlePrepare)
		mux.HandleFunc("POST /v1/devices/{id}/restart", s.handleRestart)
		mux.HandleFunc("GET /v1/devices/{id}/restart", s.handleRestartProgress)
		mux.HandleFunc("POST /v1/devices/{id}/address", s.handleReadAddress)
		mux.HandleFunc("POST /v1/devices/{id}/prepare/fault", s.handlePrepareFault)
		mux.HandleFunc("DELETE /v1/devices/{id}/prepare/fault", s.handlePrepareFault)
	} else {
		mux.HandleFunc("POST /v1/devices/{id}/prepare", noPrepareRoute)
		mux.HandleFunc("POST /v1/devices/{id}/restart", noPrepareRoute)
		mux.HandleFunc("GET /v1/devices/{id}/restart", noPrepareRoute)
		mux.HandleFunc("POST /v1/devices/{id}/address", noPrepareRoute)
		mux.HandleFunc("POST /v1/devices/{id}/prepare/fault", noPrepareRoute)
		mux.HandleFunc("DELETE /v1/devices/{id}/prepare/fault", noPrepareRoute)
	}
}

// noPrepareRoute answers the preparation routes (prepare, restart,
// address and prepare/fault) on a hub that does not prepare its phones (no
// Config.PrepareDevices): 404, as a route it does not have.
func noPrepareRoute(w http.ResponseWriter, r *http.Request) {
	e := daemon.Errorf(daemon.CodeUsage, "%s", daemon.NoRouteMessage(r.Method, r.URL.Path))
	w.Header().Set(daemon.HeaderErrorCode, string(e.Code))
	daemon.WriteJSON(w, http.StatusNotFound, daemon.FailureEnvelope(e))
}

// noConfigAPI answers every /v1/config/devices request on a hub with
// NoConfigAPI: 404. The cause is its configuration, not its version, so the
// message does not open as a missing route's, which clients add versions to.
func noConfigAPI(w http.ResponseWriter, r *http.Request) {
	e := daemon.Errorf(daemon.CodeUsage, "this engine has no config API (%s %s): its devices are configured on the Mason master",
		r.Method, r.URL.Path)
	w.Header().Set(daemon.HeaderErrorCode, string(e.Code))
	daemon.WriteJSON(w, http.StatusNotFound, daemon.FailureEnvelope(e))
}

// PrepareStop commits outstanding changes before an ordinary stop suspends
// the surviving grants. An explicit end-leases stop also commits their removal.
func (s *Server) PrepareStop(endLeases bool) error {
	if endLeases {
		s.startLeaseTeardowns(true)
	}
	return s.flushLeases()
}

// Shutdown drains already-ending grants and suspends grants kept across
// restart, after a running browser probe has been cancelled and has ended.
func (s *Server) Shutdown(ctx context.Context) error {
	if s.prep != nil {
		// A read in flight is cancelled, its hold ended unread.
		s.prep.shutdown(leaseShutdownWait)
		s.guardDeviceAddrs(false)
	}
	if s.browsers != nil {
		s.browsers.Close()
	}
	err := s.stopLeases(false)
	// The suspended leases' forwards sent their ended frames over the
	// brokers' sessions; now those close.
	s.fwd.sessions.closeAll()
	return err
}

func (s *Server) DeviceStopped(ctx context.Context, deleted bool, ids ...string) *daemon.Error {
	reason := endStopped
	if deleted {
		reason = endDeleted
	}
	if err := s.endStoppedLease(ctx, reason, ids...); err != nil {
		return daemon.WrapErr(daemon.CodeInternal, err)
	}
	return nil
}
