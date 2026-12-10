package hubd

// browsers.go: a hub's browser pool (pkg/browsers). Only the two hub
// constructors (maestro-d-hub and Mason's engine) build one; a plain
// daemon, and Mason's engine under MASON_ENGINE_DISCOVERY=mock, have none.

import (
	"github.com/devicelab-dev/maestro-runner/pkg/browsers"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// UseBrowsers keeps pool on the hub, for its start, its first probe and
// its stop, and returns deps with the pool, which serves
// /v1/host/browsers. Call it before daemon.New.
func (s *Server) UseBrowsers(pool *browsers.Pool, deps daemon.Deps) daemon.Deps {
	s.browsers = pool
	deps.Browsers = pool
	return deps
}

// BrowserCounts is config.json's browsers block, read live at each call:
// all zeros before Bind and without the block.
func (s *Server) BrowserCounts() netshape.Browsers {
	if s.config == nil {
		return netshape.Browsers{}
	}
	if cfg := s.DeviceConfig(); cfg != nil {
		return cfg.Browsers
	}
	return netshape.Browsers{}
}

// Ready starts the browser probe of the hub's start, once it serves.
func (s *Server) Ready() {
	if s.browsers != nil {
		s.browsers.Ready()
	}
}
