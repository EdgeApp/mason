package cmds

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

const poolsUsage = `mason pools vnc <pool> <machine> [--port <n>] [--target <name>]`

// poolsContext is how long mason pools vnc serves: until interrupted. Tests
// replace it.
var poolsContext = func() (context.Context, context.CancelFunc) {
	return signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
}

func poolsCommand(version string) *cli.Command {
	return command("pools", "Share the screen of a pool machine on a VM host", poolsUsage+`

vnc shares the screen of a machine (its ID, or its VM's name) of a pool
on a VM host: it listens on 127.0.0.1, at --port or a free port, prints
the vnc:// address that opens Screen Sharing, and carries each connection
over a WebSocket to the master, which reaches the VM's VNC server through
its host. Neither this computer nor the master needs the host's or the
VM's address. It serves until interrupted. Over HTTPS only (--target,
else MASON_TARGET, else the builds default), with a manager's API key.`, func(c *cli.Context, argv []string) error {
		ctx, stop := poolsContext()
		defer stop()
		return pools(ctx, envOf(c, version), argv)
	})
}

func poolsUsageError() error { return usagef("usage: %s", poolsUsage) }

func pools(ctx context.Context, env Env, argv []string) error {
	if len(argv) == 0 || argv[0] != "vnc" {
		return poolsUsageError()
	}
	a, err := parseArgs(argv[1:], valued("--port"), nil)
	if err != nil {
		return err
	}
	if len(a.positional) != 2 {
		return poolsUsageError()
	}
	pool, machine := a.positional[0], a.positional[1]
	port := 0
	p, err := a.single("--port")
	if err != nil {
		return err
	}
	if p != "" {
		port, err = strconv.Atoi(p)
		if err != nil || port < 1 || port > 65535 {
			return usagef("--port is a port from 1 to 65535")
		}
	}
	ep, err := resolve(env, a)
	if err != nil {
		return err
	}
	if !ep.HTTPS() {
		return usagef("mason pools vnc needs an HTTPS target: pools are the master's. Use --target, or sign in with mason login.")
	}
	r, err := open(env, ep)
	if err != nil {
		return err
	}
	path := "/api/v2/vnc/" + url.PathEscape(pool) + "/" + url.PathEscape(machine)
	var view struct {
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	if err := r.json("GET", path, nil, &view); err != nil {
		return err
	}
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return fmt.Errorf("mason pools vnc: %w", err)
	}
	defer ln.Close()
	at := ln.Addr().(*net.TCPAddr).Port
	share := url.URL{Scheme: "vnc", User: url.UserPassword("", view.Password), Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(at))}
	fmt.Fprintf(env.Stdout, "Screen sharing %s (%s) at %s\nOpen it with: open '%s'\nInterrupt to stop.\n", machine, view.Name, share.String(), share.String())
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	var wg sync.WaitGroup
	defer wg.Wait()
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("mason pools vnc: %w", err)
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			carryVnc(ctx, env, r, path, conn)
		}()
	}
}

// carryVnc copies one Screen Sharing connection to the master's VNC
// WebSocket and back, until either side closes.
func carryVnc(ctx context.Context, env Env, r *remote, path string, conn net.Conn) {
	defer conn.Close()
	dial, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	ws, err := client.DialWebSocket(dial, r.https.Origin(), r.ep.Pin, r.ep.Key, env.Version, path)
	if err != nil {
		var refused *client.UpgradeRefused
		if errors.As(err, &refused) {
			fmt.Fprintf(env.Stderr, "mason: the master refused screen sharing: %s\n", refused)
		} else {
			fmt.Fprintf(env.Stderr, "mason: screen sharing: %v\n", err)
		}
		return
	}
	defer ws.Close()
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(ws, conn)
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(conn, ws)
		done <- struct{}{}
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}
