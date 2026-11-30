package mason

import (
	"fmt"

	"github.com/devicelab-dev/maestro-runner/pkg/version"
)

// Version is Mason's version, stamped at build time from the root
// package.json (-X github.com/devicelab-dev/maestro-runner/pkg/mason.Version=…).
var Version = ""

// devVersion is what an unstamped build reports.
const devVersion = "0.0.0-dev"

// masonVersion is Version, or 0.0.0-dev when the build was not stamped.
func masonVersion() string {
	if Version == "" {
		return devVersion
	}
	return Version
}

// VersionLine is the first line `mason --version` prints: Mason's version,
// then the engine's and the maestro-runner release it is built on.
func VersionLine() string {
	return fmt.Sprintf("mason %s (engine %s, maestro-runner %s)", masonVersion(), version.Version, version.UpstreamVersion)
}
