package hubd

import (
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
)

// TCP callers on a hub, including loopback, must follow its remote policy.
func (s *Server) TCPCaller(addr string, clientOutputs bool) daemon.Caller {
	return daemon.Caller{Remote: true, Addr: addr, ClientOutputs: clientOutputs, AllowShell: s.cfg.AllowRemoteShell}
}

// checkRemoteAttach refuses the attach settings that would give a remote
// caller the hub's host: a web session, a report or flow directory, a
// browser profile, an app or init script file that is not a blob ref, or
// Appium (its driver, server URL or capabilities file).
func checkRemoteAttach(cfg *daemon.AttachConfig) *daemon.Error {
	return checkRemoteAttachTo(cfg, false, false)
}

// checkRemoteAttachTo is checkRemoteAttach for an attach that may name the
// computer or a browser device: computerShared when the device is the
// computer and configured sharing shares it (Mason's engine, config.json
// lists mac); browserShared when it is a browser the hub's pool lists, which
// the caller may attach as web with the cdp driver, and which the hub then
// launches as its pool says (Server.Attach).
func checkRemoteAttachTo(cfg *daemon.AttachConfig, computerShared, browserShared bool) *daemon.Error {
	if strings.EqualFold(cfg.Platform, daemon.ComputerPlatform) && !computerShared {
		return daemon.Forbidden("a remote caller cannot attach this computer: the computer device is local only").
			WithDetails("field", "platform")
	}
	if !browserShared && (strings.EqualFold(cfg.Platform, "web") || isWebDriver(cfg.Driver)) {
		return daemon.Forbidden("a remote caller cannot attach a web session: hubs share simulators, emulators, phones and their browser devices, not the host's browser").
			WithDetails("field", "platform")
	}
	if cfg.OutputDir != "" {
		return daemon.Forbidden("a remote caller cannot set outputDir (a directory on the daemon's host)").WithDetails("field", "outputDir")
	}
	if cfg.FlowDir != "" {
		return daemon.Forbidden("a remote caller cannot set flowDir (a directory on the daemon's host)").WithDetails("field", "flowDir")
	}
	if cfg.AppFile != "" && !strings.HasPrefix(cfg.AppFile, "blob:") {
		return daemon.Forbidden("appFile %s is a path on the daemon's host; a remote caller must upload it (a blob: ref)", cfg.AppFile).
			WithDetails("field", "appFile")
	}
	if v, ok := cfg.Extra["browser"]; ok && v != "" && v != nil {
		return daemon.Forbidden("a remote caller cannot set extra.browser (a program on the daemon's host)").
			WithDetails("field", "extra.browser")
	}
	if v, ok := cfg.Extra["userDataDir"]; ok && v != "" && v != nil {
		return daemon.Forbidden("a remote caller cannot set extra.userDataDir (a browser profile on the daemon's host)").
			WithDetails("field", "extra.userDataDir")
	}
	scripts, e := daemon.ParseInitScripts(cfg.Extra)
	if e != nil {
		return e
	}
	for _, s := range scripts {
		if s.File != "" && !daemon.IsBlobFile(s.File) {
			return daemon.Forbidden("%s is a path on the daemon's host; a remote caller must upload it (a blob: ref)", s.Field).
				WithDetails("field", s.Field)
		}
	}
	// A browser device's window and GPU are its set's: the hub sets them.
	for _, f := range []string{"headed", "gpu", "gpuBackend"} {
		if _, ok := cfg.Extra[f]; ok {
			return daemon.Forbidden("a remote caller cannot set extra.%s: the hub launches its browser devices headless, with their set's GPU mode", f).
				WithDetails("field", "extra."+f)
		}
	}
	// A launch flag can run a program on the host or read its files.
	if _, ok := cfg.Extra["browserArgs"]; ok {
		return daemon.Forbidden("a remote caller cannot set extra.browserArgs (flags of a program on the daemon's host)").
			WithDetails("field", "extra.browserArgs")
	}
	// Appium capabilities name host files and programs (appium:app,
	// appium:chromedriverExecutable, …) and appiumUrl points the hub at
	// any address it can reach, so a remote caller gets no Appium at all.
	if isAppiumDriver(cfg.Driver) {
		return daemon.Forbidden("a remote caller cannot attach with the Appium driver (its capabilities reach the daemon's host)").
			WithDetails("field", "driver")
	}
	if cfg.AppiumURL != "" {
		return daemon.Forbidden("a remote caller cannot set appiumUrl (an Appium server the daemon would connect to)").
			WithDetails("field", "appiumUrl")
	}
	if v, ok := cfg.Extra["capsFile"]; ok && v != "" && v != nil {
		return daemon.Forbidden("a remote caller cannot set extra.capsFile (Appium capabilities reach the daemon's host)").
			WithDetails("field", "extra.capsFile")
	}
	return nil
}

// checkBrowserAttach refuses a remote attach to a browser device that
// asks for anything but platform web and the cdp driver (or leaves them
// out), or whose start URL is not a web address: the hub launches the
// browser as its pool says, web-only (daemon.BrowserAttach.WebOnly), so
// a remote flow never opens the host's files (file:) or the browser's own
// pages (chrome:). It checks each URL as the browser will get it, expanded
// by expandStartURL with no JavaScript, and returns a copy of cfg whose
// StartURL is appId's expansion: it holds no `${`, so the driver opens
// what was checked and evaluates nothing. The copy's appId and url stay
// the caller's templates (sec-data.1): the device record, its persisted
// copy, the device listing and the log never hold an expanded ${NAME},
// which may be a credential. A session expands a template again with the
// same env and --pass-env names, to the URL checked here, and its driver
// checks every navigation (cdp.WebOnlyURL). A `${…}` that is not a plain
// name is refused (8.harness-review.1): before a lease is granted the hub
// runs none of a remote caller's code.
func checkBrowserAttach(cfg *daemon.AttachConfig, passEnv []string) (*daemon.AttachConfig, *daemon.Error) {
	out := *cfg
	var start string
	for _, f := range []struct {
		name, url string
		start     bool
	}{{"appId", cfg.AppID, true}, {"url", cfg.URL, false}} {
		u, err := expandStartURL(f.url, cfg.Env, passEnv)
		if err != nil {
			return nil, daemon.Forbidden("a remote caller's browser start URL takes ${NAME} references only: %v", err).WithDetails("field", f.name)
		}
		if u != "" {
			if err := cdp.WebOnlyURL(u); err != nil {
				return nil, daemon.Forbidden("a remote caller's browser device opens web addresses only: %v", err).WithDetails("field", f.name)
			}
		}
		if f.start {
			start = u
		}
	}
	out.StartURL = &start
	if cfg.Platform != "" && !strings.EqualFold(cfg.Platform, "web") {
		return nil, daemon.Forbidden("a browser device attaches as platform web, not %s", cfg.Platform).WithDetails("field", "platform")
	}
	if cfg.Driver != "" && !strings.EqualFold(cfg.Driver, "cdp") {
		return nil, daemon.Forbidden("a browser device attaches with the cdp driver, not %s", cfg.Driver).WithDetails("field", "driver")
	}
	return &out, nil
}

// startURLName is a plain `${NAME}` reference's name.
var startURLName = regexp.MustCompile(`^\s*([A-Za-z_][A-Za-z0-9_]*)\s*$`)

// expandStartURL replaces each `${NAME}` in value with env's NAME, else
// the hub's own NAME when passEnv lists it, else nothing, as a session
// would expand it but without the JS engine: anything else inside `${…}`,
// or a `${` with no `}`, is an error naming it, and so is a value or a
// finished URL that would bring a new `${` in. It reads none of the hub's environment but
// the passEnv names, and the error holds no value.
func expandStartURL(value string, env map[string]string, passEnv []string) (string, error) {
	if !strings.Contains(value, "${") {
		return value, nil
	}
	var b strings.Builder
	rest := value
	for {
		i := strings.Index(rest, "${")
		if i < 0 {
			b.WriteString(rest)
			break
		}
		b.WriteString(rest[:i])
		j := strings.IndexByte(rest[i:], '}')
		if j < 0 {
			return "", fmt.Errorf("a ${ with no closing }")
		}
		expr := rest[i+2 : i+j]
		m := startURLName.FindStringSubmatch(expr)
		if m == nil {
			return "", fmt.Errorf("${%s} is not a plain name", clip(expr))
		}
		v, ok := env[m[1]]
		if !ok && slices.Contains(passEnv, m[1]) {
			v = os.Getenv(m[1])
		}
		if strings.Contains(v, "${") {
			return "", fmt.Errorf("${%s} holds a ${", m[1])
		}
		b.WriteString(v)
		rest = rest[i+j+1:]
	}
	// A value and the text after it may build a new `${` between them
	// (9.harness-review.1): the driver would evaluate it, so the finished
	// URL is refused too.
	if strings.Contains(b.String(), "${") {
		return "", fmt.Errorf("the expanded URL holds a ${")
	}
	return b.String(), nil
}

// clip shortens a caller's expression for an error message.
func clip(s string) string {
	if r := []rune(s); len(r) > 40 {
		return string(r[:40]) + "…"
	}
	return s
}

// computerShared reports whether a remote attach to device id is an attach
// to the computer that configured sharing shares.
func (s *Server) computerShared(id string) bool {
	return s.cfg.ConfiguredSharing && id == daemon.ComputerID && s.shared(id)
}

// isAppiumDriver matches the driver names upstream's CreateDriver routes to
// Appium: it lower-cases the name, so any case of "appium" counts.
func isAppiumDriver(driver string) bool {
	return strings.EqualFold(strings.TrimSpace(driver), "appium")
}

func isWebDriver(driver string) bool {
	switch strings.ToLower(driver) {
	case "cdp", "playwright", "browser", "chrome", "chromium":
		return true
	}
	return false
}

// selectsBrowser reports whether sel may land on a browser device: it
// names platform web, kind browser or features, or neither a platform
// nor a kind (a name may be a browser's) and boots nothing. A selector
// for phones, simulators, the computer or a cloud device never does, nor
// one that only a device to boot would answer, so a remote web attach
// with it is refused before any device is leased or booted.
func selectsBrowser(sel *daemon.LeaseSelector) bool {
	if sel == nil || sel.Location != "" {
		return false
	}
	if len(sel.Features) > 0 || strings.EqualFold(sel.Platform, "web") || strings.EqualFold(sel.Kind, daemon.BrowserKind) {
		return true
	}
	return sel.Platform == "" && sel.Kind == "" && !sel.Boot
}

// selectsOnlyBrowsers reports whether sel can land on a browser device
// and nothing else: it names features, platform web or kind browser, and
// no other platform or kind (with one, it matches nothing).
func selectsOnlyBrowsers(sel *daemon.LeaseSelector) bool {
	if sel == nil || sel.Location != "" {
		return false
	}
	web, browser := strings.EqualFold(sel.Platform, "web"), strings.EqualFold(sel.Kind, daemon.BrowserKind)
	if (sel.Platform != "" && !web) || (sel.Kind != "" && !browser) {
		return false
	}
	return len(sel.Features) > 0 || web || browser
}
