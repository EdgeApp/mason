package daemon

import (
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
)

// Brand names the binary that runs the local daemon: the command its hints
// print, the variables it reads, its home and how it serves a daemon.
// maestro-d-hub never sets one and keeps maestro-d's; mason-engine sets only
// the home, mason's, and keeps maestro-d's names.
type Brand struct {
	// Name is the binary's name in hints ("maestro-d", "mason").
	Name string
	// Path spells a maestro-d command path as this binary does ("tapOn" →
	// "device <id> tapOn"); nil leaves it unchanged.
	Path func(path string) string
	// HomeEnv names the daemon home; DefaultHome is relative to the user's
	// home directory.
	HomeEnv     string
	DefaultHome string
	// SocketTmp prefixes the socket fallback in the temp directory.
	SocketTmp string
	// NameEnv, DeviceEnv and BinEnv stand in for MAESTRO_D, MAESTRO_DEVICE
	// and MAESTRO_D_BIN.
	NameEnv   string
	DeviceEnv string
	BinEnv    string
	// ServeArgs is how the binary serves a daemon (["serve"]).
	ServeArgs []string
}

// DefaultBrand is maestro-d's.
var DefaultBrand = Brand{
	Name:        "maestro-d",
	HomeEnv:     EnvHome,
	DefaultHome: ".maestro-d",
	SocketTmp:   "maestro-d",
	NameEnv:     EnvName,
	DeviceEnv:   EnvDevice,
	BinEnv:      EnvBin,
	ServeArgs:   []string{"serve"},
}

var brand atomic.Pointer[Brand]

// SetBrand sets the process's brand. An empty field keeps maestro-d's.
func SetBrand(b Brand) {
	d := DefaultBrand
	fill := func(dst *string, def string) {
		if *dst == "" {
			*dst = def
		}
	}
	fill(&b.Name, d.Name)
	fill(&b.HomeEnv, d.HomeEnv)
	fill(&b.DefaultHome, d.DefaultHome)
	fill(&b.SocketTmp, d.SocketTmp)
	fill(&b.NameEnv, d.NameEnv)
	fill(&b.DeviceEnv, d.DeviceEnv)
	fill(&b.BinEnv, d.BinEnv)
	if len(b.ServeArgs) == 0 {
		b.ServeArgs = d.ServeArgs
	}
	b.ServeArgs = slices.Clone(b.ServeArgs)
	brand.Store(&b)
}

func currentBrand() *Brand {
	if b := brand.Load(); b != nil {
		return b
	}
	return &DefaultBrand
}

// Name is the binary's name for hints.
func Name() string { return currentBrand().Name }

// Cmd is a maestro-d command path as this binary's command line spells it:
// "maestro-d tapOn" under maestro-d, "mason device <id> tapOn" under mason.
func Cmd(path string) string {
	b := currentBrand()
	if b.Path != nil {
		path = b.Path(path)
	}
	return b.Name + " " + path
}

// Env maps one of maestro-d's four daemon variables (MAESTRO_D,
// MAESTRO_DEVICE, MAESTRO_D_HOME, MAESTRO_D_BIN) to the brand's; any other
// name is returned unchanged.
func Env(name string) string {
	b := currentBrand()
	switch name {
	case EnvName:
		return b.NameEnv
	case EnvDevice:
		return b.DeviceEnv
	case EnvHome:
		return b.HomeEnv
	case EnvBin:
		return b.BinEnv
	}
	return name
}

// homeFallback is the home when the user has none.
func homeFallback() string { return filepath.Join(os.TempDir(), currentBrand().SocketTmp) }
