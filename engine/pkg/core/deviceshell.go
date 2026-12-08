package core

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"
)

// The leased device shell's allowlist (POST /v1/devices/{id}/shell).
//
// A caller never sends a command string: it names a query on this list and
// gives its arguments, each checked against its own pattern, and the query
// builds the command itself. Every query is read-only: it reads the device
// and changes nothing on it.

// ShellQuery is one named, read-only device query.
type ShellQuery struct {
	// Name is what a caller sends as "query".
	Name string
	// Platforms are the device platforms the query runs on.
	Platforms []string
	// Args are the query's arguments, each with the pattern its value must
	// match in full. Every argument is required.
	Args map[string]*regexp.Regexp
	// Command is the device shell command for valid args.
	Command func(args map[string]string) string
	// Parse turns the command's output into the answer's fields.
	Parse func(out string, args map[string]string) (map[string]any, error)
}

// PackageNamePattern is an Android package name: dot-separated Java
// identifiers, at least two of them. Nothing a shell would read as syntax
// (a space, ;, $, a quote, /, a leading -) can match it.
var PackageNamePattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$`)

// packageInfo reads an installed Android package's versions and install
// times from `dumpsys package`.
var packageInfo = ShellQuery{
	Name:      "packageInfo",
	Platforms: []string{"android"},
	Args:      map[string]*regexp.Regexp{"package": PackageNamePattern},
	Command: func(args map[string]string) string {
		return "dumpsys package " + ShellQuote(args["package"])
	},
	Parse: func(out string, args map[string]string) (map[string]any, error) {
		info, err := ParsePackageInfo(out, args["package"])
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"package":          info.Package,
			"versionName":      info.VersionName,
			"versionCode":      info.VersionCode,
			"firstInstallTime": info.FirstInstallTime,
			"lastUpdateTime":   info.LastUpdateTime,
		}, nil
	},
}

// ShellAllowlist is every query the device shell runs.
var ShellAllowlist = []ShellQuery{packageInfo}

// LookupShellQuery returns the allowlisted query named name.
func LookupShellQuery(name string) (ShellQuery, bool) {
	for _, q := range ShellAllowlist {
		if q.Name == name {
			return q, true
		}
	}
	return ShellQuery{}, false
}

// ShellQueryNames are the allowlist's names, comma-separated.
func ShellQueryNames() string {
	names := make([]string, 0, len(ShellAllowlist))
	for _, q := range ShellAllowlist {
		names = append(names, q.Name)
	}
	return strings.Join(names, ", ")
}

// ArgNames are the query's argument names, sorted.
func (q ShellQuery) ArgNames() []string {
	names := make([]string, 0, len(q.Args))
	for name := range q.Args {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// Supports reports whether the query runs on platform.
func (q ShellQuery) Supports(platform string) bool { return slices.Contains(q.Platforms, platform) }

// CheckArgs refuses an unknown argument, a missing one, and a value that
// does not match its pattern.
func (q ShellQuery) CheckArgs(args map[string]string) error {
	unknown := make([]string, 0, len(args))
	for name := range args {
		if _, ok := q.Args[name]; !ok {
			unknown = append(unknown, name)
		}
	}
	if len(unknown) > 0 {
		sort.Strings(unknown)
		return fmt.Errorf("shell %s: unknown argument %s (it takes %s)", q.Name, strings.Join(unknown, ", "), strings.Join(q.ArgNames(), ", "))
	}
	for _, name := range q.ArgNames() {
		v, ok := args[name]
		if !ok || v == "" {
			return fmt.Errorf("shell %s: %s is required", q.Name, name)
		}
		if !q.Args[name].MatchString(v) {
			return fmt.Errorf("shell %s: %s %q is not valid (it must match %s)", q.Name, name, v, q.Args[name])
		}
	}
	return nil
}

// PackageInfo is an Android package's versions and install times as
// dumpsys prints them; a field it does not print is empty.
type PackageInfo struct {
	Package          string `json:"package"`
	VersionName      string `json:"versionName"`
	VersionCode      string `json:"versionCode"`
	FirstInstallTime string `json:"firstInstallTime"`
	LastUpdateTime   string `json:"lastUpdateTime"`
}

// ErrPackageNotInstalled is ParsePackageInfo's answer for a package the
// output does not describe.
var ErrPackageNotInstalled = errors.New("not installed")

// ParsePackageInfo reads pkg's versions and install times from `dumpsys
// package <pkg>` output.
//
// The full output holds the package under `Packages:` as a `Package [<pkg>]`
// block; an updated system app prints a second block for its factory
// version under `Hidden system packages:`. Only the first block is read:
// from its header to the next `Package [` line or top-level section. Output
// with no such header (`dumpsys package <pkg> | grep version`) is read line
// by line instead. Each field is the first line carrying its key.
//
// A package that is not installed (the output says `Unable to find
// package`, or carries neither versionName nor versionCode) answers the
// fields found and an error wrapping ErrPackageNotInstalled.
func ParsePackageInfo(out, pkg string) (PackageInfo, error) {
	info := PackageInfo{Package: pkg}
	lines := packageBlock(strings.Split(out, "\n"), pkg)
	for _, line := range lines {
		line = strings.TrimSpace(line)
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch key {
		case "versionName":
			setOnce(&info.VersionName, strings.TrimSpace(value))
		case "versionCode":
			// The code shares its line: versionCode=10009107 minSdk=24 targetSdk=34.
			if fields := strings.Fields(value); len(fields) > 0 {
				setOnce(&info.VersionCode, fields[0])
			}
		case "firstInstallTime":
			setOnce(&info.FirstInstallTime, strings.TrimSpace(value))
		case "lastUpdateTime":
			setOnce(&info.LastUpdateTime, strings.TrimSpace(value))
		}
	}
	if strings.Contains(out, "Unable to find package") || (info.VersionName == "" && info.VersionCode == "") {
		return info, fmt.Errorf("package %s is %w", pkg, ErrPackageNotInstalled)
	}
	return info, nil
}

func setOnce(field *string, value string) {
	if *field == "" {
		*field = value
	}
}

// packageBlock is the lines of pkg's first `Package [<pkg>]` block, or
// every line when the output has no such header.
func packageBlock(lines []string, pkg string) []string {
	header := "Package [" + pkg + "]"
	start := -1
	for i, line := range lines {
		if strings.HasPrefix(strings.TrimSpace(line), header) {
			start = i + 1
			break
		}
	}
	if start < 0 {
		return lines
	}
	end := len(lines)
	for i := start; i < len(lines); i++ {
		line := lines[i]
		topLevel := line != "" && line[0] != ' ' && line[0] != '\t'
		if topLevel || strings.HasPrefix(strings.TrimSpace(line), "Package [") {
			end = i
			break
		}
	}
	return lines[start:end]
}
