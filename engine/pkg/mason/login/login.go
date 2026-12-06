// Package login is `mason login`: a device-code sign-in against a master or
// a host (src/master/cliLogin.ts). A person approves the code in a browser,
// the master mints a personal key, and the CLI stores it as a named target
// in ~/.mason/config.json.
package login

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/config"
)

// The routes, as src/shared/api/cliLogin.ts names them.
const (
	nodePath  = "/api/v2/node"
	startPath = "/api/v2/cli/login"
	tokenPath = "/api/v2/cli/login/token"
)

// clientMax is the longest client label a sign-in takes.
const clientMax = 109

// slowDown is what a slow_down adds to the polling interval.
const slowDown = 5 * time.Second

// Options are one sign-in's.
type Options struct {
	Origin string
	// Name is the target's name; "" is the origin's host name.
	Name string
	Pin  string
	// Defaults are the uses ("test", "builds") this target becomes the
	// default for. The first target becomes both.
	Defaults []string
	// NoBrowser prints the address and opens nothing.
	NoBrowser bool
	// Version is this CLI's version, sent on every request.
	Version string
	// ConfigPath is config.json's path.
	ConfigPath string
	Out        io.Writer
	// Client labels the sign-in: <user>@<hostname> when "".
	Client string
	// Open opens a URL in the browser; nil uses the desktop's opener.
	Open func(string) error
	// Desktop reports a desktop that can open a browser; nil asks the OS.
	Desktop func() bool
	// Sleep waits between polls; nil is time.Sleep.
	Sleep func(time.Duration)
	// Now is the clock the sign-in's expiry is measured on; nil is time.Now.
	Now func() time.Time
}

// node is GET /api/v2/node's part the sign-in reads.
type node struct {
	Role    string `json:"role"`
	Version string `json:"version"`
	CLI     *struct {
		Oldest string `json:"oldest"`
	} `json:"cli"`
}

type start struct {
	DeviceCode              string `json:"deviceCode"`
	UserCode                string `json:"userCode"`
	VerificationURIComplete string `json:"verificationUriComplete"`
	ExpiresIn               int    `json:"expiresIn"`
	Interval                int    `json:"interval"`
}

type token struct {
	Token string `json:"token"`
	Key   struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Role string `json:"role"`
	} `json:"key"`
	Account string `json:"account"`
}

// ErrDenied is a sign-in the person denied.
var ErrDenied = errors.New("The sign-in was denied") //nolint:staticcheck // printed as is

// ErrExpired is a sign-in that ended unapproved.
var ErrExpired = errors.New("The sign-in expired or ended (a master restart ends it); run mason login again") //nolint:staticcheck // printed as is

// major is a semver version's major number, or -1.
func major(v string) int {
	n, err := strconv.Atoi(strings.SplitN(v, ".", 2)[0])
	if err != nil {
		return -1
	}
	return n
}

// Label is the sign-in's client label: <user>@<hostname>, at most 109
// characters.
func Label() string {
	name := "mason"
	if u, err := user.Current(); err == nil && u.Username != "" {
		name = u.Username
	}
	host, err := os.Hostname()
	if err != nil || host == "" {
		host = "localhost"
	}
	return fitLabel(name + "@" + host)
}

// fitLabel cuts label to clientMax characters as the master counts them,
// UTF-16 code units, and only between characters, so a multi-byte one is
// never split into invalid UTF-8.
func fitLabel(label string) string {
	n := 0
	for i, r := range label {
		w := utf16.RuneLen(r)
		if w < 0 {
			w = 1
		}
		if n+w > clientMax {
			return label[:i]
		}
		n += w
	}
	return label
}

// Desktop reports a computer that can open a browser: a Mac, or a Linux
// session with a display.
func Desktop() bool {
	switch runtime.GOOS {
	case "darwin":
		return true
	case "linux":
		return os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != ""
	}
	return false
}

// Open opens url in the desktop's browser.
func Open(url string) error {
	name := "xdg-open"
	if runtime.GOOS == "darwin" {
		name = "open"
	}
	cmd := exec.Command(name, url)
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	return cmd.Start()
}

// Run signs in and stores the target. It prints where to approve, then
// `Signed in to <name> as <person> (<role> key <id>)`.
func Run(ctx context.Context, o Options) error {
	for _, k := range o.Defaults {
		if !slices.Contains(config.Kinds, k) {
			return fmt.Errorf("--default is test or builds, not %q", k)
		}
	}
	origin, err := client.Origin(o.Origin)
	if err != nil {
		return err
	}
	name := o.Name
	if name == "" {
		u, _ := url.Parse(origin)
		name = u.Hostname()
	}
	if name == "" || strings.ContainsAny(name, "/ \t\n") {
		return fmt.Errorf("a target name has no slash or space: %q", name)
	}
	// A config.json mason refuses, or a host-named target of another
	// origin, is refused before anyone approves.
	f, err := config.Load(o.ConfigPath)
	if err != nil {
		return err
	}
	if err := taken(f, o, name, origin); err != nil {
		return err
	}
	c, err := client.New(origin, o.Pin, "", o.Version)
	if err != nil {
		return err
	}
	var n node
	if err := c.JSON(ctx, "GET", nodePath, nil, &n); err != nil {
		return err
	}
	if major(n.Version) != major(o.Version) {
		return fmt.Errorf("%s runs Mason %s, and this mason CLI is %s, of another major version: use a mason %d.x CLI", origin, n.Version, o.Version, major(n.Version))
	}
	// A node from before CLI sign-in names no cli; its start route is
	// behind the API key gate and would answer only a bare 401.
	if n.CLI == nil {
		return fmt.Errorf("%s runs Mason %s, which predates mason login: update it, or use --key-file / MASON_API_KEY", origin, n.Version)
	}
	label := o.Client
	if label == "" {
		label = Label()
	}
	var s start
	if err := c.JSON(ctx, "POST", startPath, map[string]string{"client": label}, &s); err != nil {
		return err
	}
	fmt.Fprintf(o.Out, "Open %s and approve code %s\n", s.VerificationURIComplete, s.UserCode)
	desktop, open := o.Desktop, o.Open
	if desktop == nil {
		desktop = Desktop
	}
	if open == nil {
		open = Open
	}
	if !o.NoBrowser && desktop() {
		_ = open(s.VerificationURIComplete)
	}
	t, err := poll(ctx, c, s, o)
	if err != nil {
		return err
	}
	return store(o, name, origin, n.Role, t)
}

// poll asks for the key every interval, five seconds more after each
// slow_down, until it is approved, denied or expired.
func poll(ctx context.Context, c *client.Client, s start, o Options) (*token, error) {
	sleep, now := o.Sleep, o.Now
	if sleep == nil {
		sleep = time.Sleep
	}
	if now == nil {
		now = time.Now
	}
	interval := time.Duration(s.Interval) * time.Second
	if interval <= 0 {
		interval = 5 * time.Second
	}
	deadline := now().Add(time.Duration(s.ExpiresIn) * time.Second)
	body, err := json.Marshal(map[string]string{"deviceCode": s.DeviceCode})
	if err != nil {
		return nil, err
	}
	for {
		if now().After(deadline) {
			return nil, ErrExpired
		}
		sleep(interval)
		res, err := c.Do(ctx, "POST", tokenPath, body, "application/json")
		if err != nil {
			return nil, err
		}
		if res.OK() {
			var t token
			if err := json.Unmarshal(res.Body, &t); err != nil || t.Token == "" {
				return nil, fmt.Errorf("%s answered the sign-in without a key", c.Origin())
			}
			return &t, nil
		}
		e := client.AsStatusError(res)
		switch {
		case res.Status != 400:
			return nil, e
		case e.Message == "authorization_pending":
		case e.Message == "slow_down":
			interval += slowDown
		case e.Message == "access_denied":
			return nil, ErrDenied
		case e.Message == "expired_token":
			return nil, ErrExpired
		default:
			return nil, e
		}
	}
}

// taken refuses a name the origin's host gave when the target already of
// that name is another origin, such as the same host on another port. A
// --name, or the same origin again, replaces the target.
func taken(f *config.File, o Options, name, origin string) error {
	old, ok := f.Targets[name]
	if o.Name != "" || !ok || old.URL == origin {
		return nil
	}
	return fmt.Errorf("the target %s is %s, not %s: pass --name to sign in to %s under another name", name, old.URL, origin, origin)
}

// store saves the target, then names it the default for the uses asked,
// and for both when it is the first. The master has made the key by now,
// so a failure names it, for the person to revoke.
func store(o Options, name, origin, role string, t *token) error {
	var old config.Target
	var replaced bool
	err := config.Update(o.ConfigPath, func(f *config.File) error {
		if err := taken(f, o, name, origin); err != nil {
			return err
		}
		old, replaced = f.Targets[name]
		first := len(f.Targets) == 0
		f.Targets[name] = config.Target{URL: origin, Pin: o.Pin, Key: t.Token, KeyID: t.Key.ID, Node: role}
		kinds := o.Defaults
		if first {
			kinds = config.Kinds
		}
		for _, k := range kinds {
			f.SetDefault(k, name)
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("%w; the key %s was made on %s but not saved: revoke it with mason keys revoke %s --target <a target signed in there>", err, t.Key.ID, origin, t.Key.ID)
	}
	who := ""
	if t.Account != "" {
		who = " as " + t.Account
	}
	fmt.Fprintf(o.Out, "Signed in to %s%s (%s key %s)\n", name, who, t.Key.Role, t.Key.ID)
	if replaced && old.KeyID != "" && old.KeyID != t.Key.ID {
		fmt.Fprintf(o.Out, "This replaced the target's key %s, which still works until it is revoked on %s.\n", old.KeyID, old.URL)
	}
	return nil
}
