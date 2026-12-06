// Package version identifies the build of the maestro-d binaries.
package version

// Build info — set at build time via -ldflags.
var (
	Version   = "4.0.0"
	Commit    = "unknown"
	BuildDate = "unknown"
)

// UpstreamVersion is the maestro-runner release this fork is based on.
const UpstreamVersion = "1.1.26"
