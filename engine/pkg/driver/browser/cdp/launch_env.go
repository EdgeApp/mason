package cdp

import (
	"os"
	"runtime"
	"strings"
)

// browserEnvNames and browserEnvPrefixes are the variables a browser the
// engine starts for the probe or for a remote caller inherits: what Chrome
// needs to find its files, locale, time zone, display and fonts. Every
// other variable of the engine's (a hub's tokens, cloud keys, MAESTRO_*)
// stays out of the processes that render a remote caller's pages.
var browserEnvNames = map[string]bool{
	"PATH": true, "HOME": true, "USER": true, "LOGNAME": true,
	"TMPDIR": true, "TMP": true, "TEMP": true,
	"LANG": true, "TZ": true,
	"DISPLAY": true, "WAYLAND_DISPLAY": true, "DBUS_SESSION_BUS_ADDRESS": true,
}

var browserEnvPrefixes = []string{"LC_", "XDG_", "FONTCONFIG_"}

// browserEnv is the engine's environment cut to the allowlist. It is never
// empty, since an empty launcher Env would let the browser inherit the
// whole environment.
func browserEnv() []string {
	var out []string
	hasPath := false
	for _, kv := range os.Environ() {
		name, _, ok := strings.Cut(kv, "=")
		if !ok || name == "" {
			continue
		}
		if runtime.GOOS == "windows" {
			name = strings.ToUpper(name)
		}
		if !allowedBrowserEnv(name) {
			continue
		}
		hasPath = hasPath || name == "PATH"
		out = append(out, kv)
	}
	if !hasPath && runtime.GOOS != "windows" {
		out = append(out, "PATH=/usr/bin:/bin")
	}
	return out
}

func allowedBrowserEnv(name string) bool {
	if browserEnvNames[name] {
		return true
	}
	for _, p := range browserEnvPrefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}
