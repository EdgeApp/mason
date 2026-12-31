package cmds

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

const apiUsage = "mason api <GET|POST|PUT|DELETE> <path> [--file <json>] [--key-file <file>] [--url <origin>] [--pin <pin>] [--target <name>] [--data <dir>]"

// hostname is this computer's name, for localOrigin; tests swap it.
var hostname = os.Hostname

// localOrigin is the origin to reach a node on this computer at: one
// listening on every interface reports the computer's host name, which DNS
// may not resolve, so loopback is used instead (src/node/main.ts).
func localOrigin(web, host string) (string, error) {
	u, err := url.Parse(web)
	if err != nil {
		return "", err
	}
	if strings.EqualFold(u.Hostname(), host) {
		port := u.Port()
		u.Host = "127.0.0.1"
		if port != "" {
			u.Host += ":" + port
		}
	}
	return client.Origin(u.String())
}

// status is the part of a node's control `status` mason api reads.
type status struct {
	Web string `json:"web"`
	Pin string `json:"pin"`
}

func apiCommand(version string) *cli.Command {
	return command("api", "Send one request to a master's or host's API with an API key", apiUsage+`

Without --url or --target, the request goes to the local node's web
address and pin, read from its control socket (--data, else ~/.mason);
MASON_TARGET, MASON_URL and the builds default do not apply. --url wins
over --data.
The key is the target's, else --key-file's, else MASON_API_KEY. It prints
the answer's body, or HTTP <status> for an empty one, and exits 1 on an
error status.`, func(c *cli.Context, argv []string) error {
		return api(envOf(c, version), argv)
	})
}

func api(env Env, argv []string) error {
	a, err := parseArgs(argv, []string{"--data", "--file", "--key-file", "--url", "--pin", "--target"}, nil)
	if err != nil {
		return err
	}
	if len(a.positional) != 2 || !slices.Contains([]string{"GET", "POST", "PUT", "DELETE"}, strings.ToUpper(a.positional[0])) ||
		!strings.HasPrefix(a.positional[1], "/api/") {
		return usagef("usage: %s", apiUsage)
	}
	method, path := strings.ToUpper(a.positional[0]), a.positional[1]
	v, err := a.singles("--data", "--url", "--key-file", "--pin", "--target", "--file")
	if err != nil {
		return err
	}
	var ep client.Endpoint
	if v[1] != "" || v[4] != "" {
		// --url, else --target, over HTTPS; --url wins over --data, as in
		// lib/cli.js's api.
		ep, err = client.Resolve(client.Options{URL: v[1], KeyFile: v[2], Pin: v[3], Target: v[4], Getenv: env.Getenv, Home: env.Home})
	} else {
		// Otherwise the local node, never MASON_TARGET, MASON_URL or the
		// builds default: a MASON_API_KEY script on the master's computer
		// keeps reaching that master after a mason login.
		ep.Data, err = client.DataDir(v[0], env.Home)
	}
	if err != nil {
		return err
	}
	if !ep.HTTPS() {
		// The local node: its web address and pin, as lib/cli.js reads them.
		if ep.Key, err = client.KeyFrom(v[2], env.Getenv); err != nil {
			return err
		}
		if ep.Key == "" {
			return client.ErrNoKey
		}
		ctl, err := client.NewControl(ep.Data, env.Version)
		if err != nil {
			return err
		}
		var st status
		if err := ctl.Request("status", nil, &st); err != nil {
			return err
		}
		if st.Web == "" {
			return errors.New("This node has no web listener") //nolint:staticcheck // lib/cli.js's words
		}
		host, _ := hostname()
		if ep.URL, err = localOrigin(st.Web, host); err != nil {
			return err
		}
		if ep.Pin = v[3]; ep.Pin == "" {
			ep.Pin = st.Pin
		}
	}
	if ep.Key == "" {
		return client.ErrNoKey
	}
	var body []byte
	contentType := ""
	if v[5] != "" {
		if body, err = os.ReadFile(v[5]); err != nil {
			return err
		}
		contentType = "application/json"
	}
	cl, err := client.New(ep.URL, ep.Pin, ep.Key, env.Version)
	if err != nil {
		return err
	}
	res, err := cl.Do(context.Background(), method, path, body, contentType)
	if err != nil {
		var refused *client.VersionRefused
		if errors.As(err, &refused) {
			return cli.Exit(refused.Error(), 1)
		}
		return err
	}
	text := string(res.Body)
	if text == "" {
		text = fmt.Sprintf("HTTP %d", res.Status)
	}
	fmt.Fprintln(env.Stdout, text)
	if !res.OK() {
		return cli.Exit("", 1)
	}
	return nil
}
