package cmds

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// remoteOptions are the options every ported command takes to choose where
// it runs (client.Resolve's rules).
var remoteOptions = []string{"--data", "--url", "--key-file", "--pin", "--target"}

// valued is a command's own valued options plus the remote ones.
func valued(own ...string) []string { return append(slices.Clone(remoteOptions), own...) }

// remote is where a ported command runs: a node's control socket or a
// master's or host's /api/v2.
type remote struct {
	ep    client.Endpoint
	https *client.Client
	ctl   *client.Control
}

// connect resolves a's remote options to an endpoint. It opens nothing.
func connect(env Env, a *args) (*remote, error) {
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	return open(env, ep)
}

// resolve is client.Resolve of a's remote options.
func resolve(env Env, a *args) (client.Endpoint, error) {
	v, err := a.singles(remoteOptions...)
	if err != nil {
		return client.Endpoint{}, err
	}
	return client.Resolve(client.Options{Data: v[0], URL: v[1], KeyFile: v[2], Pin: v[3], Target: v[4], Getenv: env.Getenv, Home: env.Home})
}

// open is the client of an endpoint. It connects to nothing yet.
func open(env Env, ep client.Endpoint) (*remote, error) {
	r := &remote{ep: ep}
	var err error
	if !ep.HTTPS() {
		r.ctl, err = client.NewControl(ep.Data, env.Version)
		return r, err
	}
	if ep.Key == "" {
		return nil, client.ErrNoKey
	}
	r.https, err = client.New(ep.URL, ep.Pin, ep.Key, env.Version)
	return r, err
}

// openHTTPS is the client of an HTTPS-only command's endpoint: a control
// socket (--data, or nothing configured) is refused before connecting.
func openHTTPS(env Env, ep client.Endpoint, command string) (*remote, error) {
	if !ep.HTTPS() {
		return nil, httpsOnly(command)
	}
	return open(env, ep)
}

// HTTPSOnly is httpsOnly, for mason test --build.
func HTTPSOnly(command string) error { return httpsOnly(command) }

// httpsOnly is the refusal of a command that only a master's or host's
// HTTPS API serves, given a control socket: exit 2, before connecting.
func httpsOnly(command string) error {
	return usagef("%s needs an HTTPS target: builds are served by the host. Use --target, or sign in with mason login.", command)
}

// controlOnly resolves a command that only the master's control socket
// serves: --data, else ~/.mason. A target or an origin is refused (exit 2),
// and so are MASON_TARGET and MASON_URL without --data: the command runs on
// the master.
func controlOnly(env Env, a *args, command string) (*client.Control, error) {
	return controlOn(env, a, command, "master")
}

// controlOn is controlOnly for a command that a node of another role
// serves on its control socket: a worker's recover, a host's trust-root.
func controlOn(env Env, a *args, command, role string) (*client.Control, error) {
	v, err := a.singles(remoteOptions...)
	if err != nil {
		return nil, err
	}
	// --data is rule 1: it wins over MASON_TARGET and MASON_URL.
	if v[1] != "" || v[4] != "" || (v[0] == "" && (env.Getenv("MASON_TARGET") != "" || env.Getenv("MASON_URL") != "")) {
		return nil, usagef("%s runs on the %s, over its control socket: run it where the %s runs, with --data <dir> when its data is not in ~/.mason", command, role, role)
	}
	dir, err := client.DataDir(v[0], env.Home)
	if err != nil {
		return nil, err
	}
	return client.NewControl(dir, env.Version)
}

// call runs one request: the control command over the socket, else the
// HTTPS method and path with body as JSON. The answer, raw, is read into
// out when out is not nil.
func (r *remote) call(command string, args any, method, path string, body any, out any) error {
	if r.ctl != nil {
		return r.ctl.Request(command, args, out)
	}
	return r.json(method, path, body, out)
}

// json is one HTTPS request. A 426 exits 1 with the node's message.
func (r *remote) json(method, path string, body any, out any) error {
	return refusedExit(r.https.JSON(context.Background(), method, path, body, out))
}

// refusedExit prints a 426's message as it is, exit 1.
func refusedExit(err error) error {
	var refused *client.VersionRefused
	if errors.As(err, &refused) {
		return cli.Exit(refused.Error(), 1)
	}
	return err
}

// raw is a JSON answer kept as its bytes, so --json prints it as the node
// wrote it, as lib/cli.js's JSON.stringify of the parsed answer does.
type raw = json.RawMessage
