package cmds

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

const machineAgentUsage = `mason machine-agent --config <file> [--sshd <host:port>]`

func machineAgentCommand(version string) *cli.Command {
	return command("machine-agent", "Connect a test machine nobody can dial to its master (run by its systemd unit)", machineAgentUsage+`

Runs on a test machine whose master cannot dial it (an outbound reach).
The machine's bootstrap writes --config (/etc/mason/reach.json: the master's
origin and certificate pin, the machine's id and its reach token) and
enables the mason-machine-agent unit, which runs this command.

It opens one WebSocket to the master's /api/v2/test-machines/<id>/reach,
pinned to the master's certificate and carrying the reach token, and
connects the master's onward SSH connection over it to this machine's sshd
(--sshd, 127.0.0.1:22 by default). Every client session is multiplexed over
that one link. When an accepted link that lived 5 s or more ends it dials
again at once; a dial that fails, or a link that ended sooner, is tried
again after 1 s, doubling to 30 s. It runs until it is stopped.`, func(c *cli.Context, argv []string) error {
		return machineAgentMain(envOf(c, version), argv)
	})
}

// reachConfig is /etc/mason/reach.json, as the bootstrap writes it.
type reachConfig struct {
	Origin string `json:"origin"`
	Pin    string `json:"pin"`
	ID     string `json:"id"`
	Token  string `json:"token"`
}

// readReachConfig reads and checks the agent's config file.
func readReachConfig(path string) (reachConfig, error) {
	var cfg reachConfig
	data, err := os.ReadFile(path)
	if err != nil {
		return cfg, fmt.Errorf("mason machine-agent: %w", err)
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, fmt.Errorf("mason machine-agent: %s is not a reach file: %w", path, err)
	}
	u, err := url.Parse(cfg.Origin)
	switch {
	case err != nil || u.Scheme != "https" || u.Host == "":
		return cfg, fmt.Errorf("mason machine-agent: %s: origin %q is not an https:// origin", path, cfg.Origin)
	case !machineID.MatchString(cfg.ID):
		return cfg, fmt.Errorf("mason machine-agent: %s: %q is not a test machine id", path, cfg.ID)
	case cfg.Token == "":
		return cfg, fmt.Errorf("mason machine-agent: %s holds no reach token", path)
	}
	return cfg, nil
}

func machineAgentMain(env Env, argv []string) error {
	a, err := parseArgs(argv, []string{"--config", "--sshd"}, nil)
	if err != nil {
		return err
	}
	vals, err := a.singles("--config", "--sshd")
	if err != nil {
		return err
	}
	if vals[0] == "" || len(a.positional) != 0 {
		return usagef("usage: %s", machineAgentUsage)
	}
	cfg, err := readReachConfig(vals[0])
	if err != nil {
		return err
	}
	sshd := vals[1]
	if sshd == "" {
		sshd = "127.0.0.1:22"
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ag := newAgent(cfg, env.Version, sshd, env.Stderr)
	ag.run(ctx)
	return nil
}

// The agent's backoff after a failed dial, or a link shorter than
// agentLinkFloor: 1 s, doubling to 30 s.
const (
	agentFirstBackoff = time.Second
	agentMaxBackoff   = 30 * time.Second
	agentLinkFloor    = 5 * time.Second
)

// agent keeps one link from this machine to its master up.
type agent struct {
	cfg reachConfig
	// dial opens the link to the master.
	dial func(ctx context.Context) (net.Conn, error)
	// local connects to this machine's sshd.
	local func(ctx context.Context) (net.Conn, error)
	// sleep waits d, or until ctx ends; the tests' fake clock records it.
	sleep func(ctx context.Context, d time.Duration)
	// now times a link, against agentLinkFloor.
	now func() time.Time
	log io.Writer
}

func newAgent(cfg reachConfig, version, sshd string, log io.Writer) *agent {
	path := "/api/v2/test-machines/" + url.PathEscape(cfg.ID) + "/reach"
	return &agent{
		cfg: cfg,
		dial: func(ctx context.Context) (net.Conn, error) {
			ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			return client.DialWebSocket(ctx, cfg.Origin, cfg.Pin, cfg.Token, version, path)
		},
		local: func(ctx context.Context) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", sshd)
		},
		sleep: func(ctx context.Context, d time.Duration) {
			t := time.NewTimer(d)
			defer t.Stop()
			select {
			case <-ctx.Done():
			case <-t.C:
			}
		},
		now: time.Now,
		log: log,
	}
}

// run dials, serves each accepted link until it ends, and dials again: at
// once after a link that lived agentLinkFloor or more (the backoff starts
// over), after the backoff after a failed dial or a shorter link, so a
// master that accepts and drops the link at once (another agent holding
// the same reach.json replaces it) is not redialled in a tight loop. It
// returns when ctx ends.
func (a *agent) run(ctx context.Context) {
	backoff := agentFirstBackoff
	for ctx.Err() == nil {
		conn, err := a.dial(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			var refused *client.UpgradeRefused
			if errors.As(err, &refused) {
				fmt.Fprintf(a.log, "mason machine-agent: %s refused the link: %s; again in %s\n", a.cfg.Origin, refused, backoff)
			} else {
				fmt.Fprintf(a.log, "mason machine-agent: %v; again in %s\n", err, backoff)
			}
			a.sleep(ctx, backoff)
			backoff = min(backoff*2, agentMaxBackoff)
			continue
		}
		fmt.Fprintf(a.log, "mason machine-agent: %s is connected to %s\n", a.cfg.ID, a.cfg.Origin)
		start := a.now()
		a.serve(ctx, conn)
		if ctx.Err() != nil {
			return
		}
		if lived := a.now().Sub(start); lived < agentLinkFloor {
			fmt.Fprintf(a.log, "mason machine-agent: the link to %s ended after %s; again in %s\n", a.cfg.Origin, lived.Round(time.Millisecond), backoff)
			a.sleep(ctx, backoff)
			backoff = min(backoff*2, agentMaxBackoff)
			continue
		}
		backoff = agentFirstBackoff
		fmt.Fprintf(a.log, "mason machine-agent: the link to %s ended; dialling again\n", a.cfg.Origin)
	}
}

// serve connects the link to sshd once the master speaks, and copies both
// ways until either side ends; then both are closed.
func (a *agent) serve(ctx context.Context, link net.Conn) {
	defer link.Close()
	stop := context.AfterFunc(ctx, func() { _ = link.Close() })
	defer stop()
	first := make([]byte, 32*1024)
	n, err := link.Read(first)
	if err != nil {
		return
	}
	sshd, err := a.local(ctx)
	if err != nil {
		fmt.Fprintf(a.log, "mason machine-agent: cannot reach sshd: %v\n", err)
		return
	}
	defer sshd.Close()
	if _, err := sshd.Write(first[:n]); err != nil {
		return
	}
	var once sync.Once
	done := make(chan struct{})
	end := func() {
		once.Do(func() {
			_ = link.Close()
			_ = sshd.Close()
			close(done)
		})
	}
	go func() {
		_, _ = io.Copy(sshd, link)
		end()
	}()
	go func() {
		_, _ = io.Copy(link, sshd)
		end()
	}()
	<-done
}
