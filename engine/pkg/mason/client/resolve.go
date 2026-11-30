package client

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/config"
)

// Options are a remote command's choices of where it runs.
type Options struct {
	Data    string // --data
	URL     string // --url
	KeyFile string // --key-file
	Pin     string // --pin
	Target  string // --target
	// Getenv reads MASON_TARGET, MASON_URL, MASON_API_KEY, MASON_PIN and
	// MASON_CONFIG.
	Getenv func(string) string
	// Home is the user's home: ~/.mason is the default data directory and
	// holds config.json.
	Home string
}

// Endpoint is where a remote command runs: a node's control socket
// (Data) or an HTTPS origin (URL).
type Endpoint struct {
	// Data is a data directory, absolute, when the endpoint is a control socket.
	Data string
	URL  string
	Pin  string
	Key  string
	// Target is the config.json target's name, when one was used.
	Target string
	// Rule is the resolution rule that chose it, 1 to 6.
	Rule int
}

// HTTPS reports an HTTPS endpoint.
func (e Endpoint) HTTPS() bool { return e.Data == "" }

// KeyFrom is the key --key-file names, else MASON_API_KEY, else "".
func KeyFrom(keyFile string, getenv func(string) string) (string, error) {
	if keyFile == "" {
		return getenv("MASON_API_KEY"), nil
	}
	data, err := os.ReadFile(keyFile)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(data)), nil
}

// ErrNoKey is a command that needs a key and was given none.
var ErrNoKey = errors.New("Give an API key with --key-file or MASON_API_KEY") //nolint:staticcheck // lib/cli.js's words

// DataDir is --data resolved, else <home>/.mason.
func DataDir(flag, home string) (string, error) {
	if flag == "" {
		flag = filepath.Join(home, ".mason")
	}
	return filepath.Abs(flag)
}

// Resolve picks a remote command's endpoint, first rule that applies:
//
//  1. --data <dir>: that node's control socket.
//  2. --url, with --key-file or MASON_API_KEY, and --pin: that origin.
//  3. --target, then MASON_TARGET: that config.json target.
//  4. MASON_URL with --key-file or MASON_API_KEY, and --pin or MASON_PIN:
//     that origin.
//  5. config.json's defaults.builds: that target.
//  6. The control socket of ~/.mason.
func Resolve(o Options) (Endpoint, error) {
	getenv := o.Getenv
	if getenv == nil {
		getenv = func(string) string { return "" }
	}
	if o.Data != "" {
		dir, err := DataDir(o.Data, o.Home)
		return Endpoint{Data: dir, Rule: 1}, err
	}
	if o.URL != "" {
		key, err := KeyFrom(o.KeyFile, getenv)
		if err != nil {
			return Endpoint{}, err
		}
		if key == "" {
			return Endpoint{}, ErrNoKey
		}
		return Endpoint{URL: o.URL, Pin: o.Pin, Key: key, Rule: 2}, nil
	}
	name := o.Target
	if name == "" {
		name = getenv("MASON_TARGET")
	}
	var file *config.File
	load := func() (*config.File, error) {
		if file != nil {
			return file, nil
		}
		f, err := config.Load(config.Path(getenv, o.Home))
		file = f
		return f, err
	}
	if name != "" {
		f, err := load()
		if err != nil {
			return Endpoint{}, err
		}
		return target(f, name, o, getenv, 3)
	}
	if u := getenv("MASON_URL"); u != "" {
		// --key-file and --pin replace MASON_API_KEY and MASON_PIN, as they
		// replace a target's.
		key, err := KeyFrom(o.KeyFile, getenv)
		if err != nil {
			return Endpoint{}, err
		}
		if key == "" {
			return Endpoint{}, errors.New("MASON_URL needs --key-file or MASON_API_KEY")
		}
		pin := o.Pin
		if pin == "" {
			pin = getenv("MASON_PIN")
		}
		return Endpoint{URL: u, Pin: pin, Key: key, Rule: 4}, nil
	}
	f, err := load()
	if err != nil {
		return Endpoint{}, err
	}
	if d := f.Defaults.Builds; d != "" {
		return target(f, d, o, getenv, 5)
	}
	dir, err := DataDir("", o.Home)
	return Endpoint{Data: dir, Rule: 6}, err
}

// target is the endpoint of the config.json target name. --key-file and
// --pin, when given, replace the target's own.
func target(f *config.File, name string, o Options, getenv func(string) string, rule int) (Endpoint, error) {
	if strings.Contains(name, "/") {
		return Endpoint{}, fmt.Errorf("target %q: a node is only for test-device commands", name)
	}
	t, ok := f.Targets[name]
	if !ok {
		if len(f.Targets) == 0 {
			return Endpoint{}, fmt.Errorf("no target %q: there are no targets; sign in with mason login <origin>", name)
		}
		return Endpoint{}, fmt.Errorf("no target %q; the targets are %s", name, strings.Join(f.Names(), ", "))
	}
	e := Endpoint{URL: t.URL, Pin: t.Pin, Key: t.Key, Target: name, Rule: rule}
	if o.KeyFile != "" {
		key, err := KeyFrom(o.KeyFile, getenv)
		if err != nil {
			return Endpoint{}, err
		}
		e.Key = key
	}
	if o.Pin != "" {
		e.Pin = o.Pin
	}
	return e, nil
}
