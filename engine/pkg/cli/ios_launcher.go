package cli

import (
	"fmt"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
)

var newInstalledIOSWDARunner = func(udid, bundle string) iosWDARunner {
	return wda.NewInstalledRunner(udid, bundle)
}

// selectWDALauncher selects before starting either backend. Never retry arbitrary
// Xcode failures as an installed launch: signing, trust and build errors matter.
// Mac auto preserves Xcode; older phones can explicitly use installed WDA.
func selectWDALauncher(setting, host string, simulator bool) (string, error) {
	mode := strings.ToLower(strings.TrimSpace(setting))
	switch mode {
	case "", "auto":
		if simulator || host == "darwin" {
			return "xcode", nil
		}
		if host == "linux" {
			return "installed", nil
		}
		return "", fmt.Errorf("automatic WDA launch is supported on macOS and Linux only")
	case "xcode":
		if host != "darwin" {
			return "", fmt.Errorf("WDA launcher xcode requires macOS")
		}
		return mode, nil
	case "installed":
		if simulator {
			return "", fmt.Errorf("WDA launcher installed requires a physical iPhone or iPad")
		}
		if host != "darwin" && host != "linux" {
			return "", fmt.Errorf("installed WDA is supported on macOS and Linux only")
		}
		return mode, nil
	default:
		return "", fmt.Errorf("invalid WDA launcher %q: use auto, xcode, or installed", setting)
	}
}
