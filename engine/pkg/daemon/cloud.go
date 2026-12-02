package daemon

// cloud.go: the cloud providers a daemon launches devices on, how their
// errors map to error codes, and the cloud section of the catalog
// (GET /v1/catalog?location=cloud).
//
// A daemon starts with Deps.Providers and, on a hub, --cloud-max-devices.
// Mason's engine starts with none and is given them by its master
// (SetCloud, from PUT /v1/cloud/devicefarm on the admin socket), together
// with the cap, the idle and session limits and the budget gate, all of
// which can change while it runs. Every reader goes through s.cloud.

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
)

// CloudAdminOnly answers /v1/cloud/… anywhere but the unix socket.
const CloudAdminOnly = "Device Farm is configured only over the admin socket"

// CloudPermMessage refuses a cloud request from a principal without
// testDevices.cloud.
const CloudPermMessage = "testDevices.cloud is needed to use cloud devices"

// CloudWording is how a daemon names its cloud setup in its answers.
// nil (maestro-d-hub, a plain daemon) keeps the maestro-d sentences.
type CloudWording struct {
	// Unconfigured answers a request for a provider this daemon has no
	// credentials for.
	Unconfigured string
}

// CloudBudget is the budget gate: while Open is false a hub launches no
// cloud device and answers BUSY with Reason.
type CloudBudget struct {
	Open   bool   `json:"open"`
	Reason string `json:"reason,omitempty"`
}

// CloudConfig is what SetCloud installs.
type CloudConfig struct {
	// Providers are the provider constructors by name; nil or empty
	// removes every provider.
	Providers map[string]func() (cloudprov.RemoteProvider, error)
	// Rebuild drops the providers built so far, so the next request builds
	// them from Providers (new credentials). A provider not in Providers is
	// always dropped. A held device keeps the provider that launched it.
	Rebuild bool
	// MaxDevices caps the cloud devices a hub holds.
	MaxDevices int
	// IdleRelease, when set, is the idle release of a cloud lease that
	// names none, and the longest one may name.
	IdleRelease time.Duration
	// SessionLimit, when set, is the longest cloud session and so the
	// longest cloud lease window.
	SessionLimit time.Duration
	// CapSetting names the setting MaxDevices comes from, in the cap's BUSY
	// sentence; "" names --cloud-max-devices.
	CapSetting string
	// Budget is the budget gate.
	Budget CloudBudget
	// Account names the account the providers launch on (Mason's engine:
	// the master's id of the pushed AWS account). A launch takes it with
	// its provider, and its cloud events and ledger entries carry it, so a
	// session is billed to the account that launched it even when a later
	// SetCloud switches accounts under the same provider name.
	Account string
}

// providerSet is the daemon's cloud state: the provider constructors, the
// providers built from them, the limits and the budget gate. Every field is
// guarded by mu.
type providerSet struct {
	mu           sync.Mutex
	factories    map[string]func() (cloudprov.RemoteProvider, error)
	made         map[string]cloudprov.RemoteProvider
	maxDevices   int
	idle         time.Duration
	sessionLimit time.Duration
	capSetting   string
	budget       CloudBudget
	account      string
	// pushed is set by the first SetCloud with a provider, which runs the
	// self-release the start could not (it had no provider then).
	pushed bool
	// releasedFor is the account of the last SetCloud that ran the
	// self-release. Each entry is released on its own account's
	// credentials, so a SetCloud that installs another account runs it
	// again for the entries that account left.
	releasedFor string
	// removals counts, by provider, the SetCloud calls that removed it. A
	// launch that took its provider before a removal and finishes after it
	// releases its session (launchCloud) rather than hold it on credentials
	// that are gone.
	removals map[string]uint64
	// releasing serializes the self-release runs (the start's and each
	// SetCloud's), so no session is released twice. It is not mu: a run
	// takes mu to read its providers.
	releasing sync.Mutex
}

// ReleaseCredentialsRemoved is the release reason of a cloud device whose
// provider's credentials were removed (Mason's engine: its master turned
// Device Farm off).
const ReleaseCredentialsRemoved = "credentials-removed"

// SetCloud replaces the daemon's cloud providers, limits and budget gate.
// The first call that installs a provider releases the sessions an earlier
// run left in the cloud ledger, which the start skipped for want of one,
// and so does each later call that installs another account: the sessions
// an earlier run left on that account are released on its credentials.
func (s *Server) SetCloud(c CloudConfig) {
	s.cloud.mu.Lock()
	for name := range s.cloud.factories {
		if c.Providers[name] == nil {
			if s.cloud.removals == nil {
				s.cloud.removals = map[string]uint64{}
			}
			s.cloud.removals[name]++
		}
	}
	s.cloud.factories = c.Providers
	for name := range s.cloud.made {
		if c.Rebuild || c.Providers[name] == nil {
			delete(s.cloud.made, name)
		}
	}
	s.cloud.maxDevices, s.cloud.idle, s.cloud.sessionLimit = c.MaxDevices, c.IdleRelease, c.SessionLimit
	s.cloud.capSetting, s.cloud.budget, s.cloud.account = c.CapSetting, c.Budget, c.Account
	release := len(c.Providers) > 0 && (!s.cloud.pushed || c.Account != s.cloud.releasedFor)
	if release {
		s.cloud.pushed, s.cloud.releasedFor = true, c.Account
	}
	s.cloud.mu.Unlock()
	if release {
		go s.selfRelease()
	}
}

// SetCloudBudget changes the budget gate alone: the providers stay built.
func (s *Server) SetCloudBudget(b CloudBudget) {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	s.cloud.budget = b
}

// CloudBudgetGate is the budget gate.
func (s *Server) CloudBudgetGate() CloudBudget {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	return s.cloud.budget
}

// CloudMaxDevices is how many cloud devices a hub holds at most.
func (s *Server) CloudMaxDevices() int {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	return s.cloud.maxDevices
}

// CloudCapSetting names the setting the cap comes from ("" for
// --cloud-max-devices).
func (s *Server) CloudCapSetting() string {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	return s.cloud.capSetting
}

// CloudSessionLimit is the longest cloud session SetCloud set; 0 when none
// was set (the provider's own).
func (s *Server) CloudSessionLimit() time.Duration {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	return s.cloud.sessionLimit
}

// CloudIdleRelease is the idle release SetCloud set; 0 when none was set.
func (s *Server) CloudIdleRelease() time.Duration {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	return s.cloud.idle
}

// HasCloudProviders reports whether the daemon has any cloud provider.
func (s *Server) HasCloudProviders() bool {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	return len(s.cloud.factories) > 0
}

// providerNames lists the providers this daemon is configured with, sorted.
func (s *Server) providerNames() []string {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	return s.providerNamesLocked()
}

func (s *Server) providerNamesLocked() []string {
	names := make([]string, 0, len(s.cloud.factories))
	for n := range s.cloud.factories {
		names = append(names, n)
	}
	sort.Strings(names)
	return names
}

// provider returns the named provider, constructing it on first use. A
// provider this daemon is not configured with, or one whose construction
// fails (no credentials), is USAGE.
func (s *Server) provider(name string) (cloudprov.RemoteProvider, *Error) {
	at, e := s.providerAt(name)
	return at.p, e
}

// providerTaken is a provider as a launch takes it: the count of its
// removals at the time (cloudRemovals) and the account it launches on.
type providerTaken struct {
	p        cloudprov.RemoteProvider
	removals uint64
	account  string
}

// providerAt is provider, with its removals and account read under the
// same lock.
func (s *Server) providerAt(name string) (providerTaken, *Error) {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	p, e := s.providerLocked(name)
	return providerTaken{p: p, removals: s.cloud.removals[name], account: s.cloud.account}, e
}

// cloudRemovals counts the SetCloud calls that removed provider name.
func (s *Server) cloudRemovals(name string) uint64 {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	return s.cloud.removals[name]
}

func (s *Server) providerLocked(name string) (cloudprov.RemoteProvider, *Error) {
	mk := s.cloud.factories[name]
	if mk == nil {
		switch {
		case s.cfg.CloudWording != nil && s.cfg.CloudWording.Unconfigured != "":
			return nil, Errorf(CodeUsage, "%s", s.cfg.CloudWording.Unconfigured)
		case s.cfg.Hub != nil:
			return nil, Errorf(CodeUsage, "hub %q has no %s credentials (start it with --%s)", s.HubName(), name, name)
		}
		return nil, Errorf(CodeUsage, "cloud provider %q is not supported", name)
	}
	if p := s.cloud.made[name]; p != nil {
		return p, nil
	}
	p, err := mk()
	if err != nil {
		return nil, cloudError(err)
	}
	if s.cloud.made == nil {
		s.cloud.made = map[string]cloudprov.RemoteProvider{}
	}
	s.cloud.made[name] = p
	return p, nil
}

// RequireCloudPerm refuses a cloud request whose caller is a principal
// without testDevices.cloud: a front-socket caller, or one a cluster peer
// forwarded. It runs before any provider lookup, so a refused caller costs
// the provider nothing. Callers with no principal (the admin socket,
// maestro-d-hub's TCP clients) pass.
func RequireCloudPerm(r *http.Request) *Error {
	if p := RequestPrincipal(r.Context()); p != nil && !p.Has(PermTestDevicesCloud) {
		return Forbidden("%s", CloudPermMessage)
	}
	return nil
}

// requireCloudPerm is RequireCloudPerm, logging and answering a refusal;
// it reports whether the request may go on.
func (s *Server) requireCloudPerm(w http.ResponseWriter, r *http.Request) bool {
	if e := RequireCloudPerm(r); e != nil {
		s.LogForbidden(r, e)
		WriteError(w, e)
		return false
	}
	return true
}

// madeProviders lists the providers constructed so far, by name.
func (s *Server) madeProviders() []string {
	s.cloud.mu.Lock()
	defer s.cloud.mu.Unlock()
	out := make([]string, 0, len(s.cloud.made))
	for n := range s.cloud.made {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// cloudStatus is the cloud entry of GET /v1/status and GET /v1/hub: on a hub
// every provider it was started with, on a plain daemon the ones it has
// used.
func (s *Server) cloudStatus() []CloudStatus {
	var names []string
	max := 0
	if s.cfg.Hub != nil {
		// One snapshot: the providers and the cap SetCloud last installed.
		s.cloud.mu.Lock()
		names, max = s.providerNamesLocked(), s.cloud.maxDevices
		s.cloud.mu.Unlock()
	} else {
		names = s.madeProviders()
	}
	out := make([]CloudStatus, 0, len(names))
	for _, n := range names {
		out = append(out, CloudStatus{Provider: n, Held: s.CloudHeld(n), MaxDevices: max})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// CloudHeld counts the devices of provider this daemon holds.
func (s *Server) CloudHeld(provider string) int {
	n := 0
	for _, d := range s.registry.Held() {
		if d.Provider == provider {
			n++
		}
	}
	return n
}

// cloudError maps a provider failure to an error code: credentials and
// denied actions are USAGE, capacity and busy models BUSY, no matching
// model DEVICE_NOT_FOUND, and the rest DEVICE_ERROR. The message is the
// provider's, already redacted.
func cloudError(err error) *Error {
	if err == nil {
		return nil
	}
	var ce *cloudprov.Error
	if !errors.As(err, &ce) {
		// A constructor that fails before any call: credentials or
		// configuration.
		return Errorf(CodeUsage, "%s", err.Error())
	}
	var e *Error
	switch ce.Kind {
	case cloudprov.Auth:
		e = Errorf(CodeUsage, "%s", ce.Error())
		if ce.Action != "" {
			e = e.WithDetails("action", ce.Action)
		}
	case cloudprov.NoCapacity, cloudprov.DeviceBusy:
		e = Errorf(CodeBusy, "%s", ce.Error())
	case cloudprov.NotFound:
		e = Errorf(CodeDeviceNotFound, "%s", ce.Error())
	default:
		e = Errorf(CodeDeviceError, "%s", ce.Error())
	}
	return e
}

// cloudCatalog answers the cloud section of the catalog: each asked-for
// provider's models that pass q.
func (s *Server) cloudCatalog(ctx context.Context, q DeviceQuery) ([]CloudCatalog, *Error) {
	names := s.providerNames()
	if q.Provider != "" {
		if !slices.Contains(names, q.Provider) {
			_, e := s.provider(q.Provider)
			return nil, e
		}
		names = []string{q.Provider}
	}
	if len(names) == 0 {
		_, e := s.provider("devicefarm")
		return nil, e
	}
	hub := ""
	if s.cfg.Hub != nil {
		hub = s.HubName()
	}
	out := make([]CloudCatalog, 0, len(names))
	for _, n := range names {
		p, e := s.provider(n)
		if e != nil {
			return nil, e
		}
		models, err := p.Catalog(ctx, q.Platform)
		if err != nil {
			return nil, cloudError(err)
		}
		cat := CloudCatalog{Provider: n, Hub: hub, Models: []cloudprov.CloudModel{}}
		for _, m := range models {
			if q.MatchModel(m.Platform, m.Name, m.ID, m.OSVersion, m.Available) {
				cat.Models = append(cat.Models, m)
			}
		}
		out = append(out, cat)
	}
	return out, nil
}
