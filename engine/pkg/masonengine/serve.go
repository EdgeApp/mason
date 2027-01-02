package masonengine

// serve.go: `mason-engine serve`, the engine masond runs as its child.
//
// It wires pkg/daemon, pkg/hubd and pkg/hub as maestro-d-hub's serveHub
// does, without the TCP parts: no client listener, no client or peer
// token, no mDNS and no static peer. It shares only what
// <home>/config.json lists (masond writes it from the master's node
// configuration), under each entry's name and limits, the computer device
// included when listed, and serves no /v1/config/devices: --share-local
// (tests) shares every local device but the computer instead. It serves an admin
// socket (owner-only, local, full power) and a front socket (every caller
// remote, named by a verified X-Mason-Principal), in the foreground until
// SIGTERM, SIGINT or, with --exit-with-stdin, the end of its stdin.
//
// Its mesh runs in cluster mode (cluster.go): masond pushes the cluster's
// CA, this node's mesh certificate and the peer list to PUT
// /v1/hub/cluster on the admin socket, and the engine then listens on
// --mesh-listen for its peers' mutually authenticated links. With
// --mesh-relay-socket it also reaches the peers listed via relay through
// masond's relay socket (hub.Relay), which carries the link over masond's
// own link to the master. On the master, masond also pushes Device Farm
// to PUT /v1/cloud/devicefarm (devicefarm.go).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/browsers"
	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/hub"
	"github.com/devicelab-dev/maestro-runner/pkg/hubd"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/version"
	"github.com/urfave/cli/v2"
)

// hubDaemonName is the engine's daemon name (maestro-d-hub's
// DefaultHubDaemon).
const hubDaemonName = "hub"

// Options are serve's flags.
type Options struct {
	Home            string
	AdminSocket     string
	FrontSocket     string
	KeyFile         string
	Name            string
	ShareLocal      bool
	ExitWithStdin   bool
	LeaseMax        []string
	ReservationLead string
	PassEnv         []string
	// MeshListen is the cluster mesh listener's address, bound at the
	// first cluster push; MasonVersion is masond's version, which links,
	// status and the refusal of a missing call carry.
	MeshListen   string
	MasonVersion string
	// ForwardPorts is the range port forwards listen in, "<lo>-<hi>"
	// (--forward-ports, else MASON_FORWARD_PORTS); empty takes the
	// default (daemon.DefaultForwardPorts).
	ForwardPorts string
	// MeshRelaySocket, when set, is masond's relay socket: peers listed
	// via relay are dialed through it. Without it they are not dialed.
	MeshRelaySocket string
	// AuditDir, when set, is the spool of the engine's audit records
	// (pkg/audit), read and acknowledged on the admin socket. Without it
	// the engine records nothing.
	AuditDir string
	// Discovery is MASON_ENGINE_DISCOVERY (discovery.go): under mock the
	// engine has no browser pool, so it never launches the host's Chrome.
	Discovery string
}

// ExitError carries serve's exit status to main.
type ExitError struct {
	Code int
	Err  error
}

func (e *ExitError) Error() string { return e.Err.Error() }
func (e *ExitError) Unwrap() error { return e.Err }

// ExitCode is the process status for an error app.Run returned: an
// ExitError's own, else 2 (usage).
func ExitCode(err error) int {
	var e *ExitError
	if errors.As(err, &e) {
		return e.Code
	}
	return 2
}

// Command is `serve`. full and plain are the deps for full discovery
// (client.HubDriverDeps) and for the mock switch (client.DaemonDeps).
func Command(full, plain func() daemon.Deps) *cli.Command {
	return &cli.Command{
		Name:      "serve",
		Usage:     "Serve this computer's devices to masond, on an admin socket and a front socket",
		ArgsUsage: " ",
		Description: `masond runs this in the foreground and is its only supervisor. The
admin socket is owner-only and full power. On the front socket every
caller is remote, named by an X-Mason-Principal header signed with the
key in --principal-key-file; a request without a valid one is refused.
Nothing listens on TCP until masond pushes this node's cluster mesh to
PUT /v1/hub/cluster on the admin socket: then the engine listens on
--mesh-listen for the links of the cluster's other nodes, over mutual TLS.
With --mesh-relay-socket it dials the peers listed via relay through
masond's relay socket, which carries the links through the master.
With --audit-dir the engine records every device step there, typed text
and secret-named values reduced to their length, until masond reads and
acknowledges the records on the admin socket (GET /v1/audit).

MASON_ENGINE_DISCOVERY=mock lists only the MAESTRO_D_MOCK_DEVICES mocks;
MASON_ENGINE_DISCOVERY=only:<id>,<id> lists only those devices.`,
		Flags: []cli.Flag{
			&cli.StringFlag{Name: "home", Usage: "The daemon home: leases, run files, config.json and caches (default MASON_DAEMON_HOME, else ~/.mason/daemon)"},
			&cli.StringFlag{Name: "admin-socket", Usage: "The admin socket's path", Required: true},
			&cli.StringFlag{Name: "front-socket", Usage: "The front socket's path", Required: true},
			&cli.StringFlag{Name: "principal-key-file", Usage: "A file holding the 32-byte principal key, read once at start", Required: true},
			&cli.StringFlag{Name: "name", Usage: "This node's name: principals must be signed for it", Required: true},
			&cli.BoolFlag{Name: "share-local", Usage: "Share every local device but the computer with front-socket callers, in place of config.json's list"},
			&cli.BoolFlag{Name: "exit-with-stdin", Usage: "Shut down, as on SIGTERM, when stdin ends"},
			&cli.StringSliceFlag{Name: "lease-max", Usage: "The longest lease window, DURATION or DEVICE=DURATION; repeatable (default 8h)"},
			&cli.StringFlag{Name: "reservation-lead", Usage: "How far ahead a reservation may start, DURATION (default 24h)"},
			&cli.StringSliceFlag{Name: "pass-env", Usage: "A variable of this process's environment that sessions may import; repeatable"},
			&cli.StringFlag{Name: "mesh-listen", Usage: "HOST:PORT of the cluster mesh listener, bound at the first cluster push"},
			&cli.StringFlag{Name: "mesh-relay-socket", Usage: "PATH of masond's relay socket, through which peers listed via relay are dialed"},
			&cli.StringFlag{Name: "mason-version", Usage: "masond's Mason version, which cluster peers compare"},
			&cli.StringFlag{Name: "audit-dir", Usage: "The directory (0700) of the audit spool: a record of every device step, read on the admin socket"},
			&cli.StringFlag{Name: "forward-ports", Usage: "The range port forwards listen in, LO-HI (default MASON_FORWARD_PORTS, else " + daemon.DefaultForwardPorts + ")"},
		},
		Action: func(c *cli.Context) error {
			if c.NArg() > 0 {
				return fmt.Errorf("serve takes no arguments, got %q", c.Args().First())
			}
			o := Options{
				Home: c.String("home"), AdminSocket: c.String("admin-socket"), FrontSocket: c.String("front-socket"),
				KeyFile: c.String("principal-key-file"), Name: c.String("name"), ShareLocal: c.Bool("share-local"),
				ExitWithStdin: c.Bool("exit-with-stdin"), LeaseMax: c.StringSlice("lease-max"),
				ReservationLead: c.String("reservation-lead"), PassEnv: c.StringSlice("pass-env"),
				MeshListen: c.String("mesh-listen"), MasonVersion: c.String("mason-version"),
				MeshRelaySocket: c.String("mesh-relay-socket"), AuditDir: c.String("audit-dir"),
				ForwardPorts: c.String("forward-ports"),
				Discovery:    os.Getenv(EnvDiscovery),
			}
			return Serve(c.Context, o, os.Stdin, os.Stdout, func() daemon.Deps {
				return discoveryDeps(o.Discovery, full, plain)
			})
		},
	}
}

// Serve runs the engine until it is stopped. Its startup line goes to
// stdout: READY, or FAILED code=<code> <message> with an ExitError of 1.
func Serve(ctx context.Context, o Options, stdin io.Reader, stdout io.Writer, deps func() daemon.Deps) error {
	ready := &readyWriter{w: stdout}
	fail := func(err error) error {
		if !ready.wrote {
			e := asDaemonError(err)
			fmt.Fprintf(stdout, "FAILED code=%s %s\n", e.Code, e.Message)
		}
		return &ExitError{Code: 1, Err: err}
	}
	// The router lowercases every hub suffix a client sends back, so a
	// name that is not a valid hub name never matches itself.
	if !hub.ValidName(o.Name) {
		return fail(daemon.Errorf(daemon.CodeUsage, "--name %q: a node name is 1-32 of a-z, 0-9 and -", o.Name))
	}
	if o.ForwardPorts == "" {
		o.ForwardPorts = os.Getenv(daemon.EnvForwardPorts)
	}
	if o.ForwardPorts != "" {
		if _, _, e := daemon.ParsePortRange(o.ForwardPorts); e != nil {
			return fail(daemon.Errorf(daemon.CodeUsage, "--forward-ports: %s", e.Message))
		}
	}
	if o.MeshListen != "" {
		if _, port, err := net.SplitHostPort(o.MeshListen); err != nil || port == "" {
			return fail(daemon.Errorf(daemon.CodeUsage, "--mesh-listen %q: want HOST:PORT", o.MeshListen))
		}
	}
	if o.Home != "" {
		home, err := filepath.Abs(o.Home)
		if err != nil {
			return fail(daemon.WrapErr(daemon.CodeUsage, err))
		}
		_ = os.Setenv(daemon.Env(daemon.EnvHome), home)
	}
	cache := filepath.Join(daemon.Home(), "cache")
	if err := os.MkdirAll(cache, 0o700); err != nil {
		return fail(daemon.WrapErr(daemon.CodeUsage, err))
	}
	config.SetCacheDir(cache)
	key, err := readKey(o.KeyFile)
	if err != nil {
		return fail(err)
	}
	runDir := daemon.HubRunDir()
	if err := os.MkdirAll(runDir, 0o700); err != nil {
		return fail(daemon.WrapErr(daemon.CodeDaemonUnavailable, err))
	}
	if err := logger.Init(filepath.Join(runDir, "daemon.log")); err != nil {
		fmt.Fprintf(os.Stderr, "warning: cannot open daemon.log: %v\n", err)
	}
	defer logger.Close()
	var sink audit.Sink
	if o.AuditDir != "" {
		dir, err := filepath.Abs(o.AuditDir)
		if err != nil {
			return fail(daemon.WrapErr(daemon.CodeUsage, err))
		}
		spool, err := audit.OpenSpool(dir)
		if err != nil {
			return fail(daemon.Errorf(daemon.CodeUsage, "--audit-dir %s: %v", o.AuditDir, err))
		}
		defer spool.Close()
		sink = spool
	}
	srv, err := newServer(o, key, deps(), ready, sink)
	if err != nil {
		return fail(err)
	}
	if o.ExitWithStdin {
		var cancel context.CancelFunc
		ctx, cancel = context.WithCancel(ctx)
		defer cancel()
		go func() {
			_, _ = io.Copy(io.Discard, stdin)
			logger.Info("stdin ended; shutting down")
			cancel()
		}()
	}
	if err := srv.Run(ctx); err != nil {
		logger.Error("engine exited: %v", err)
		return fail(err)
	}
	return nil
}

// newServer is the engine's daemon: a hub with its policy and a cluster
// mesh, on the two sockets.
func newServer(o Options, key []byte, deps daemon.Deps, ready io.Writer, sink audit.Sink) (*daemon.Server, error) {
	lead, err := parseReservationLead(o.ReservationLead)
	if err != nil {
		return nil, err
	}
	leaseMax, leaseMaxDevices, err := parseLeaseMax(o.LeaseMax)
	if err != nil {
		return nil, err
	}
	// Device Farm comes only from the master's push (devicefarm.go), never
	// from this process's AWS credentials.
	deps.Providers = nil
	policy := &hubd.Server{}
	// Browsers are configured by count, not discovered: the pool sits
	// outside the discovery gate, except under mock, which reaches only
	// mocks.
	if o.Discovery != "mock" {
		deps = policy.UseBrowsers(browsers.New(browsers.Options{Home: daemon.Home(), Counts: policy.BrowserCounts, Probe: cdp.Probe}), deps)
	}
	// Without --share-local the engine shares what masond's config.json
	// lists, with its names, limits and WebDriverAgent team, read live.
	configured := !o.ShareLocal
	meshLead := func() time.Duration { return lead }
	var wda func() (string, string, bool)
	if configured {
		meshLead, wda = policy.ReservationLead, policy.WDATeam
	}
	mesh := hub.New(hub.Config{
		Cluster: true, SelectorJournal: policy, Name: o.Name, Version: version.Version, MasonVersion: o.MasonVersion,
		MeshListen: o.MeshListen, ReservationLead: meshLead,
		Logf: func(format string, args ...any) { logger.Info(format, args...) },
	})
	mesh.RegisterTransport(hub.ViaDirect, hub.Direct{})
	if o.MeshRelaySocket != "" {
		mesh.RegisterTransport(hub.ViaRelay, hub.Relay{Socket: o.MeshRelaySocket})
	}
	df := newDeviceFarm(mesh, o.MasonVersion)
	stale, retry := prepareTimings(os.Getenv, func(format string, args ...any) { logger.Warn(format, args...) })
	srv := daemon.New(daemon.Config{
		HubProcess: true,
		// The hub daemon's name, as maestro-d-hub's: its journal is
		// <home>/hub/leases.json.
		Name:            hubDaemonName,
		MasonVersion:    o.MasonVersion,
		Hub:             policy,
		HubName:         o.Name,
		LeaseMax:        leaseMax,
		LeaseMaxDevices: leaseMaxDevices,
		ReservationLead: lead,
		ForwardPorts:    o.ForwardPorts,
		PassEnv:         o.PassEnv,
		StartArgs:       os.Args[1:],
		Ready:           ready,
		Mesh:            mesh,
		Socket:          o.AdminSocket,
		FrontSocket:     o.FrontSocket,
		PrincipalKey:    key,
		VerifyPrincipal: VerifyPrincipal,
		ShareLocal:      o.ShareLocal,
		// masond owns config.json: the engine serves no config API.
		ConfiguredSharing: configured,
		NoConfigAPI:       true,
		// The engine prepares the phones it shares before they are
		// leased, and reads their Wi-Fi addresses (hubd/prepare.go).
		PrepareDevices: true,
		AddressStale:   stale,
		PrepareRetry:   retry,
		WDAFromConfig:  wda,
		MeshForwarding: true,
		HubCluster:     ClusterHandler(mesh, o.Name),
		CloudAdmin:     df,
		CloudWording:   &daemon.CloudWording{Unconfigured: DeviceFarmUnconfigured},
		Audit:          sink,
		// masond limits daemon.log over the admin socket while its logs
		// are shipped; maestro-d's own daemon has no such route.
		LogLimit: logger.SizeLimit{},
	}, deps)
	df.srv = srv
	return srv, nil
}

// The environment variables that shorten the engine's preparation cycle
// (E8; unset in production): how old an idle phone's address gets before
// it is read again, and how soon a failed iPhone or a phone without an
// address is tried again. masond passes them through (ENGINE_ENV).
const (
	EnvAddressStaleSec = "MASON_ENGINE_ADDRESS_STALE_SEC"
	EnvPrepareRetrySec = "MASON_ENGINE_PREPARE_RETRY_SEC"
)

// minPrepareOverride is the shortest value either variable takes.
const minPrepareOverride = 30 * time.Second

// prepareTimings reads EnvAddressStaleSec and EnvPrepareRetrySec: whole
// seconds, at least 30. Anything else is ignored with a warning, and an
// unset variable keeps the default (zero).
func prepareTimings(getenv func(string) string, warn func(string, ...any)) (stale, retry time.Duration) {
	read := func(name string) time.Duration {
		v := strings.TrimSpace(getenv(name))
		if v == "" {
			return 0
		}
		n, err := strconv.Atoi(v)
		if err != nil || time.Duration(n)*time.Second < minPrepareOverride {
			warn("%s=%q: want whole seconds, at least %d; ignored", name, v, int(minPrepareOverride/time.Second))
			return 0
		}
		return time.Duration(n) * time.Second
	}
	return read(EnvAddressStaleSec), read(EnvPrepareRetrySec)
}

// readKey reads the principal key file: exactly KeySize bytes.
func readKey(path string) ([]byte, error) {
	key, err := os.ReadFile(path)
	if err != nil {
		return nil, daemon.Errorf(daemon.CodeUsage, "--principal-key-file: %v", err)
	}
	if len(key) != KeySize {
		return nil, daemon.Errorf(daemon.CodeUsage, "--principal-key-file %s holds %d bytes, not %d", path, len(key), KeySize)
	}
	return key, nil
}

// parseReservationLead reads --reservation-lead: "" is the default.
func parseReservationLead(v string) (time.Duration, error) {
	if strings.TrimSpace(v) == "" {
		return daemon.DefaultReservationLead, nil
	}
	return common.ParseLeaseDuration("reservation-lead", v)
}

// parseLeaseMax reads --lease-max values, as maestro-d-hub start does:
// DURATION sets the engine's maximum window (the last one wins),
// DEVICE=DURATION one device's.
func parseLeaseMax(vals []string) (time.Duration, []daemon.LeaseMax, error) {
	var hubMax time.Duration
	var devs []daemon.LeaseMax
	for _, v := range vals {
		dev, dur, perDevice := "", v, false
		if i := strings.LastIndexByte(v, '='); i >= 0 {
			dev, dur, perDevice = strings.TrimSpace(v[:i]), v[i+1:], true
			if dev == "" {
				return 0, nil, daemon.Errorf(daemon.CodeUsage, "--lease-max %q: want DURATION or DEVICE=DURATION", v)
			}
		}
		d, err := common.ParseLeaseDuration("lease-max", dur)
		if err != nil {
			return 0, nil, err
		}
		if perDevice {
			devs = append(devs, daemon.LeaseMax{Device: dev, Max: d})
		} else {
			hubMax = d
		}
	}
	return hubMax, devs, nil
}

// readyWriter remembers whether the daemon wrote its startup line, so a
// failure after it (or the daemon's own FAILED) is not reported twice.
type readyWriter struct {
	w     io.Writer
	wrote bool
}

func (r *readyWriter) Write(p []byte) (int, error) {
	r.wrote = true
	return r.w.Write(p)
}

func asDaemonError(err error) *daemon.Error {
	var e *daemon.Error
	if errors.As(err, &e) {
		return e
	}
	return daemon.WrapErr(daemon.CodeDaemonUnavailable, err)
}
