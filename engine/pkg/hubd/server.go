// Package hubd implements the lease and sharing policy of a maestro-d hub.
package hubd

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/browsers"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

type Server struct {
	*daemon.Server
	cfg  daemon.Config
	deps daemon.Deps

	leases         *leaseTable
	leaseMu        sync.Mutex
	writer         leaseWriter
	teardowns      pending
	cloudLaunching int

	configEdits sync.Mutex      // serializes socket mutations, including publication
	removing    map[string]bool // protected by leaseMu; includes verified aliases
	config      *configCache
	shareMu     sync.Mutex
	sharedIDs   map[string]bool
	shareSeen   map[string]shareAnswer
	shareGen    int
	// prep, with Config.PrepareDevices (Mason's engine), prepares the
	// shared phones and reads their addresses (prepare.go); nil otherwise.
	prep *preparer

	// browsers is the hub's browser pool (browsers.go); nil without one.
	browsers *browsers.Pool
}

func (s *Server) Bind(host *daemon.Server, cfg daemon.Config, deps daemon.Deps) {
	s.Server, s.cfg, s.deps = host, cfg, deps
	s.config = newConfigCache(daemon.DeviceConfigPath(cfg.DeviceConfig), s.forgetShares, s.configChanged)
	s.leases = newLeaseTable()
	s.writer.write = writeLeases
	s.removing = make(map[string]bool)
	s.sharedIDs = make(map[string]bool)
	s.shareSeen = make(map[string]shareAnswer)
	if cfg.PrepareDevices {
		s.prep = newPreparer(s)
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
	if s.prep != nil {
		mux.HandleFunc("POST /v1/devices/{id}/prepare", s.handlePrepare)
		mux.HandleFunc("POST /v1/devices/{id}/address", s.handleReadAddress)
	} else {
		mux.HandleFunc("POST /v1/devices/{id}/prepare", noPrepareRoute)
		mux.HandleFunc("POST /v1/devices/{id}/address", noPrepareRoute)
	}
}

// noPrepareRoute answers POST /v1/devices/{id}/prepare on a hub that does
// not prepare its phones (no Config.PrepareDevices): 404, as a route it
// does not have.
func noPrepareRoute(w http.ResponseWriter, r *http.Request) {
	e := daemon.Errorf(daemon.CodeUsage, "%s", daemon.NoRouteMessage(r.Method, r.URL.Path))
	w.Header().Set(daemon.HeaderErrorCode, string(e.Code))
	daemon.WriteJSON(w, http.StatusNotFound, daemon.FailureEnvelope(e))
}

// noConfigAPI answers every /v1/config/devices request on a hub with
// NoConfigAPI: 404, as a route it does not have.
func noConfigAPI(w http.ResponseWriter, r *http.Request) {
	e := daemon.Errorf(daemon.CodeUsage, "%s: this engine has no config API; its devices are configured on the Mason master",
		daemon.NoRouteMessage(r.Method, r.URL.Path))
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
	}
	if s.browsers != nil {
		s.browsers.Close()
	}
	return s.stopLeases(false)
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
