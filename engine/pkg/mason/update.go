package mason

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// mason update of a CLI-only install (install.sh --cli): one with no masond
// beside the running binary and no MASOND_BIN. It runs the install's own
// copy of install.sh --cli, first with --print-version to learn the latest
// release (an older one is refused before anything is installed), then with
// --version, which installs that release beside the running one and
// repoints <prefix>/current; it keeps only the new release and the one that
// ran before it. Nothing is restarted: a CLI install runs no service.

// releaseVersion is a release directory's name: x.y.z, or a prerelease of it.
var releaseVersion = regexp.MustCompile(`^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$`)

// cliInstall is the CLI install the running binary belongs to.
type cliInstall struct {
	prefix  string // holds <version>/, current and release/ under each version
	version string // the running release, the directory the binary is in
	user    bool   // the prefix is under the home directory: install.sh --user
}

// findCLIInstall resolves the running binary, <prefix>/<version>/bin/mason,
// to its install. The binary must sit in a release install.sh made.
func findCLIInstall(env []string) (cliInstall, error) {
	exe, err := executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		return cliInstall{}, fmt.Errorf("mason update cannot find its own binary: %w", err)
	}
	release := filepath.Dir(filepath.Dir(exe))
	version := filepath.Base(release)
	if filepath.Base(filepath.Dir(exe)) != "bin" || !releaseVersion.MatchString(version) ||
		!isFile(filepath.Join(release, ".sha256")) {
		return cliInstall{}, fmt.Errorf("mason update updates an install made by install.sh, and %s is not in one; update it the way it was installed", exe)
	}
	prefix := filepath.Dir(release)
	return cliInstall{prefix: prefix, version: version, user: underHome(prefix, env)}, nil
}

// underHome is runningInstall's rule: the prefix is inside the home
// directory (HOME, as given or resolved).
func underHome(prefix string, env []string) bool {
	home := getenv(env, "HOME")
	if home == "" {
		return false
	}
	homes := []string{filepath.Clean(home)}
	if real, err := filepath.EvalSymlinks(home); err == nil {
		homes = append(homes, real)
	}
	for _, h := range homes {
		if strings.HasPrefix(prefix, h+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func isFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

// compareRelease compares x.y.z versions; a prerelease sorts below its
// release, and prereleases compare by dot-separated identifiers, numeric ones
// by value (dev.10 above dev.9), as src/node/update.ts does.
func compareRelease(a, b string) int {
	core := func(v string) ([3]int, string) {
		var n [3]int
		main, pre, _ := strings.Cut(v, "-")
		for i, part := range strings.SplitN(main, ".", 3) {
			n[i], _ = strconv.Atoi(part)
		}
		return n, pre
	}
	x, xp := core(a)
	y, yp := core(b)
	for i := range x {
		if x[i] != y[i] {
			return x[i] - y[i]
		}
	}
	switch {
	case xp == yp:
		return 0
	case xp == "":
		return 1
	case yp == "":
		return -1
	}
	return comparePrerelease(xp, yp)
}

// comparePrerelease compares prerelease tags identifier by identifier: numeric
// ones by value and below alphanumeric ones, the others as text, and a tag
// that is a prefix of the other sorts first.
func comparePrerelease(a, b string) int {
	xs, ys := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(xs) || i < len(ys); i++ {
		switch {
		case i >= len(xs):
			return -1
		case i >= len(ys):
			return 1
		case xs[i] == ys[i]:
			continue
		}
		p, q := xs[i], ys[i]
		m, merr := strconv.ParseUint(p, 10, 64)
		n, nerr := strconv.ParseUint(q, 10, 64)
		switch {
		case merr == nil && nerr == nil:
			if m < n {
				return -1
			}
			return 1
		case merr == nil:
			return -1
		case nerr == nil:
			return 1
		}
		return strings.Compare(p, q)
	}
	return 0
}

// updateUsage is what `mason update --help` prints on a CLI install.
const updateUsage = `Usage: mason update [--version <x.y.z>]
  Installs the latest release of this CLI install (or the version named)
  with the install.sh it came with, and keeps the previous release.
`

// updateArgs reads `update [--version v]`.
func updateArgs(args []string) (string, error) {
	version := ""
	for i := 0; i < len(args); i++ {
		switch a := args[i]; {
		case a == "--version" && i+1 < len(args):
			version = args[i+1]
			i++
		case strings.HasPrefix(a, "--version="):
			version = strings.TrimPrefix(a, "--version=")
		default:
			return "", usagef("mason update of a CLI install takes only --version <x.y.z>, not %s", a)
		}
	}
	if version != "" && !releaseVersion.MatchString(version) {
		return "", usagef("%s is not a release version", version)
	}
	return version, nil
}

// runUpdate updates the CLI install the running binary belongs to, and
// returns the exit code.
func runUpdate(argv, env []string, stdout, stderr io.Writer) int {
	if slices.Contains(argv[2:], "--help") || slices.Contains(argv[2:], "-h") {
		fmt.Fprint(stdout, updateUsage)
		return 0
	}
	version, err := updateArgs(argv[2:])
	if err != nil {
		return exitCode(err, stderr)
	}
	in, err := findCLIInstall(env)
	if err != nil {
		return exitCode(err, stderr)
	}
	if version != "" {
		if version == in.version {
			fmt.Fprintf(stdout, "Already on %s.\n", in.version)
			return 0
		}
		if compareRelease(version, in.version) < 0 {
			return exitCode(fmt.Errorf("%s is older than the running %s; mason update does not go back", version, in.version), stderr)
		}
	}
	script := filepath.Join(in.prefix, "current", "release", "install.sh")
	if !isFile(script) {
		return exitCode(fmt.Errorf("this install has no copy of install.sh (%s); run install.sh --cli again", script), stderr)
	}
	installSh := func(out io.Writer, more ...string) int {
		args := []string{script, "--cli"}
		if in.user {
			args = append(args, "--user")
		}
		cmd := exec.Command("bash", append(args, more...)...)
		cmd.Env = append(append([]string{}, env...), "MASON_PREFIX="+in.prefix)
		cmd.Stdout, cmd.Stderr = out, stderr
		if err := cmd.Run(); err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				return ee.ExitCode()
			}
			return exitCode(fmt.Errorf("run install.sh: %w", err), stderr)
		}
		return 0
	}
	if version == "" {
		// The latest release, refused before install.sh repoints current
		// when it is older than this one (a prerelease runs here).
		var printed bytes.Buffer
		if code := installSh(&printed, "--print-version"); code != 0 {
			return code
		}
		version = strings.TrimSpace(printed.String())
		if !releaseVersion.MatchString(version) {
			return exitCode(fmt.Errorf("install.sh --print-version printed %q, not a release version", version), stderr)
		}
		if compareRelease(version, in.version) < 0 {
			return exitCode(fmt.Errorf("the latest release, %s, is older than the running %s; mason update does not go back", version, in.version), stderr)
		}
	}
	if code := installSh(stdout, "--version", version); code != 0 {
		return code
	}
	current, err := os.Readlink(filepath.Join(in.prefix, "current"))
	if err != nil {
		return exitCode(fmt.Errorf("install.sh left no current release in %s: %w", in.prefix, err), stderr)
	}
	current = filepath.Base(current)
	if current == in.version {
		fmt.Fprintf(stdout, "Already on %s.\n", in.version)
	} else {
		fmt.Fprintf(stdout, "Updated mason from %s to %s.\n", in.version, current)
	}
	removed, failed := pruneCLIReleases(in.prefix, current, in.version)
	if len(removed) > 0 {
		fmt.Fprintf(stdout, "Removed older releases: %s.\n", strings.Join(removed, ", "))
	}
	if len(failed) > 0 {
		fmt.Fprintf(stdout, "Could not remove older releases: %s.\n", strings.Join(failed, ", "))
	}
	return 0
}

// pruneCLIReleases removes the installed releases under prefix but keep:
// directories named like a release that hold bin/mason and .sha256. It
// keeps two releases, as pruneReleases (src/release/install.ts) does: when
// keep names one (nothing was updated), the newest other release stays too,
// the one to go back to. Removed names are sorted.
func pruneCLIReleases(prefix string, keep ...string) (removed, failed []string) {
	entries, err := os.ReadDir(prefix)
	if err != nil {
		return nil, nil
	}
	var old []string
	for _, e := range entries {
		name := e.Name()
		dir := filepath.Join(prefix, name)
		if !e.IsDir() || slices.Contains(keep, name) {
			continue
		}
		if !releaseVersion.MatchString(name) || !isFile(filepath.Join(dir, ".sha256")) ||
			!isFile(filepath.Join(dir, "bin", "mason")) {
			continue
		}
		old = append(old, name)
	}
	kept := slices.Clone(keep)
	slices.Sort(kept)
	if len(slices.Compact(kept)) < 2 && len(old) > 0 {
		newest := slices.MaxFunc(old, compareRelease)
		old = slices.DeleteFunc(old, func(name string) bool { return name == newest })
	}
	for _, name := range old {
		dir := filepath.Join(prefix, name)
		if err := os.RemoveAll(dir); err != nil {
			failed = append(failed, name)
			continue
		}
		removed = append(removed, name)
	}
	return removed, failed
}
