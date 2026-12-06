package cli

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestBinaryImports(t *testing.T) {
	// The hub apps may import the hub; the client binaries may not. Mason's
	// engine has no hub commands: maestro-d-hub alone imports hubcmd.
	//
	// LAN discovery (pkg/hub/mdns) is maestro-d-hub's alone: Mason's engine
	// gets its peers from its master, so neither it nor mason links mesh
	// discovery or advertising. (github.com/grandcat/zeroconf itself is in
	// every binary's graph through the iOS driver, go-ios/ios, which
	// resolves device addresses with it; that is not mesh discovery.)
	const hub, hubd, hubcmd, mdns = "hub", "hubd", "cli/hubcmd", "hub/mdns"
	want := map[string][]string{
		"maestro-d-hub": {hub, hubd, hubcmd, mdns},
		"mason-engine":  {hub, hubd},
		"maestro-d":     nil,
		"mason":         nil,
	}
	for _, name := range []string{"maestro-d", "maestro-d-hub", "mason-engine", "mason"} {
		cmd := exec.Command("go", "list", "-deps", "./cmd/"+name)
		cmd.Dir = "../.."
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("go list %s: %s (%v)", name, out, err)
		}
		deps := strings.Fields(string(out))
		for _, pkg := range []string{hub, hubd, hubcmd, mdns} {
			wanted := slices.Contains(want[name], pkg)
			if got := slices.Contains(deps, "github.com/devicelab-dev/maestro-runner/pkg/"+pkg); got != wanted {
				t.Errorf("%s imports %s: %t, want %t", name, pkg, got, wanted)
			}
		}
	}
}

// Only pkg/hub/mdns imports zeroconf directly: no other package of this
// module advertises or browses the LAN.
func TestBinaryImports_ZeroconfOnlyInMDNS(t *testing.T) {
	cmd := exec.Command("go", "list", "-f", "{{.ImportPath}} {{.Imports}}", "./...")
	cmd.Dir = "../.."
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list: %s (%v)", out, err)
	}
	var importers []string
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		pkg, imports, _ := strings.Cut(line, " ")
		if slices.Contains(strings.Fields(strings.Trim(imports, "[]")), "github.com/grandcat/zeroconf") {
			importers = append(importers, pkg)
		}
	}
	if len(importers) != 1 || importers[0] != "github.com/devicelab-dev/maestro-runner/pkg/hub/mdns" {
		t.Fatalf("zeroconf importers: %v", importers)
	}
}

// maestro-d 4.0's dashboard is gone from the repository: no file but the
// engine's changelog names its package, flag, variable, field, poller or
// make target (the hub's ignored flag and variable aside, in their shim), and the coverage lists name no dashboard package while
// keeping the audit and logger packages. The names are spelled in halves so
// this test does not match itself.
func TestDashboardRemoved(t *testing.T) {
	removed := []string{"hub" + "web", "Web" + "Addr", "web" + "Addr", "web" + "-port",
		"MAESTRO_D_HUB_" + "WEB_PORT", "PollPublic" + "Devices", "engine-" + "dashboard"}
	pattern := regexp.MustCompile(`(^|[^A-Za-z0-9_])(` + strings.Join(removed, "|") + `)($|[^A-Za-z0-9_])`)
	// The hub still accepts the dashboard's flag and variable and ignores
	// them, so start commands and service files written for maestro-d 4.0
	// keep working: only that shim and its tests may name those two.
	shim := regexp.MustCompile(`(^|[^A-Za-z0-9_])(` + removed[3] + "|" + removed[4] + `)($|[^A-Za-z0-9_])`)
	shimFiles := map[string]bool{
		"engine/pkg/cli/hubcmd/hub.go":            true,
		"engine/pkg/cli/hubcmd/hub_flags_test.go": true,
		"engine/pkg/cli/hubcmd/options.go":        true,
		"engine/pkg/cli/hubcmd/service.go":        true,
		"engine/pkg/cli/hubcmd/service_test.go":   true,
	}
	cmd := exec.Command("git", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	cmd.Dir = "../../.."
	out, err := cmd.Output()
	if err != nil {
		t.Skipf("not a git checkout: %v", err)
	}
	for _, name := range strings.Split(strings.TrimRight(string(out), "\x00"), "\x00") {
		if name == "" || name == "engine/CHANGELOG.md" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(cmd.Dir, name))
		if err != nil || bytes.IndexByte(raw, 0) >= 0 {
			continue // deleted in the working tree, or binary
		}
		for i, line := range strings.Split(string(raw), "\n") {
			if shimFiles[name] {
				line = shim.ReplaceAllString(line, "$1$3")
			}
			if pattern.MatchString(line) {
				t.Errorf("%s:%d names the removed dashboard: %s", name, i+1, strings.TrimSpace(line))
			}
		}
	}
	makefile, err := os.ReadFile("../../Makefile")
	if err != nil {
		t.Fatal(err)
	}
	lists := map[string]string{}
	for _, line := range strings.Split(string(makefile), "\n") {
		if name, value, ok := strings.Cut(line, "="); ok && (name == "COVER_SHARED_PKGS" || name == "COVER_PKGS") {
			lists[name] = value
		}
	}
	shared := strings.Fields(lists["COVER_SHARED_PKGS"])
	if slices.Contains(shared, "./pkg/"+removed[0]+"/...") || !slices.Contains(shared, "./pkg/audit/...") {
		t.Errorf("COVER_SHARED_PKGS = %q", lists["COVER_SHARED_PKGS"])
	}
	if !slices.Contains(strings.Fields(lists["COVER_PKGS"]), "./pkg/logger/...") {
		t.Errorf("COVER_PKGS = %q", lists["COVER_PKGS"])
	}
}
