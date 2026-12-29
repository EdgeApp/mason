package mason

// target.go: --target for the testing commands. A config.json target names
// a node; its engine answers at /api/v2/test-devices, behind the node's own
// authentication, with the target's key and pin.

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync/atomic"

	engine "github.com/devicelab-dev/maestro-runner/pkg/cli"
	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/tlspin"
)

// TestDevicesPrefix is where a node serves its engine's /v1 routes.
const TestDevicesPrefix = client.TestDevicesPrefix

// runEnv is the environment run was given (nil: the process's): --target
// reads HOME and MASON_CONFIG from it, as the remote commands do.
var runEnv atomic.Pointer[[]string]

// remoteTarget is mason's --target hook for the testing commands.
func remoteTarget() *engine.RemoteTarget {
	return &engine.RemoteTarget{Resolve: resolveTarget}
}

// resolveTarget is the node a config.json target names, with keyFile's key
// and pin in place of the target's when given. <target>/<node> is the
// target's node as the entry, confined to <node> of its cluster mesh
// (common.Target.Node): the node's devices, its ids qualified with
// @<node>. An unknown target and a / with no node after it are usage
// errors.
func resolveTarget(spelled, keyFile, pin string) (*common.Target, error) {
	name, node, hasNode := strings.Cut(spelled, "/")
	if hasNode && node == "" {
		return nil, daemon.Errorf(daemon.CodeUsage, "--target <name>/<node> needs a node after the /")
	}
	getenv := os.Getenv
	if env := runEnv.Load(); env != nil {
		getenv = lookupIn(*env)
	}
	home := getenv("HOME")
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	ep, err := client.Resolve(client.Options{Target: name, KeyFile: keyFile, Pin: pin, Getenv: getenv, Home: home})
	if err != nil {
		var pe *os.PathError
		if errors.As(err, &pe) && keyFile != "" && pe.Path == keyFile {
			return nil, daemon.Errorf(daemon.CodeUsage, "--key-file: %v", err)
		}
		return nil, daemon.Errorf(daemon.CodeUsage, "%v", err)
	}
	if ep.Pin != "" {
		if err := client.CheckPin(ep.Pin); err != nil {
			return nil, daemon.Errorf(daemon.CodeUsage, "--pin: %v", err)
		}
		// Over http:// no handshake checks the pin, and the key and the
		// flows would go out in the clear: P2's client.New refuses it too.
		if _, err := tlspin.Config(ep.URL, ep.Pin); err != nil {
			return nil, daemon.Errorf(daemon.CodeUsage, "target %q: %v", name, err)
		}
	}
	version := masonVersion()
	return &common.Target{
		Name:   spelled,
		Node:   node,
		URL:    ep.URL,
		Prefix: TestDevicesPrefix,
		Token:  ep.Key,
		Pin:    ep.Pin,
		Headers: map[string]string{
			client.VersionHeader: version,
			"User-Agent":         fmt.Sprintf("mason-cli/%s (%s/%s)", version, runtime.GOOS, runtime.GOARCH),
		},
		Wrap: client.NameVersions(ep.URL, version),
	}, nil
}

// lookupIn reads a variable from env, the last setting winning.
func lookupIn(env []string) func(string) string {
	return func(key string) string {
		v := ""
		for _, kv := range env {
			if k, val, ok := strings.Cut(kv, "="); ok && k == key {
				v = val
			}
		}
		return v
	}
}
