package mason

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// The service lifecycle stays in masond (lib/cli.js). mason hands those
// command lines to it unchanged, replacing its own process, so a service
// unit that runs `mason master …` keeps one process and its PID.

// execve replaces the process; tests swap it for a recorder.
var execve = syscall.Exec

// executable is this binary's path; tests swap it.
var executable = os.Executable

// roleOptions are src/node/args.ts's role options. A command line that
// starts with one runs a node: it is masond's.
var roleOptions = []string{
	"data", "port", "link-port", "listen", "link-listen", "web-cert", "web-key", "user", "slots",
	"pairing-file", "web-plain", "new-key", "test-endpoints", "install", "uninstall", "worker",
}

// masondWords are the first words masond runs: the roles, the service
// commands, and the legacy maintenance commands (src/cli.ts's run list).
var masondWords = []string{
	"master", "worker", "host", "helper", "update", "setup", "import", "status",
	"migrate", "prune", "accounts", "admin-grant", "admin-revoke", "rewrite-teamstation-subjects",
	// Retired: masond prints what replaced it (src/cli.ts retiredCommand).
	"builder",
}

// isMasond reports whether masond runs this command line. A first word
// that is one of mason's own flags (a global flag, --help, --version)
// stays with mason, and so does `host trust-root`. --config sends only keys and serve (both retired) to
// masond: test and daemon start take a --config of their own.
func isMasond(argv []string) bool {
	if len(argv) < 2 {
		return true // a bare `mason` runs the node, as masond does, when there is one
	}
	first := argv[1]
	if strings.HasPrefix(first, "-") {
		name, _, _ := strings.Cut(strings.TrimLeft(first, "-"), "=")
		return strings.HasPrefix(first, "--") && slices.Contains(roleOptions, name)
	}
	switch {
	case first == "host" && len(argv) > 2 && argv[2] == "trust-root":
		return false // host is matched by its first two words: trust-root is mason's
	case slices.Contains(masondWords, first), strings.HasPrefix(first, "devices-"):
		return true
	case first == "keys":
		return (len(argv) > 2 && argv[2] == "import") || hasConfig(argv)
	case first == "serve":
		return hasConfig(argv)
	}
	return false
}

func hasConfig(argv []string) bool {
	return slices.ContainsFunc(argv[1:], func(a string) bool { return a == "--config" || strings.HasPrefix(a, "--config=") })
}

// commandName is the command as the needs-the-service error names it.
func commandName(argv []string) string {
	if len(argv) < 2 || strings.HasPrefix(argv[1], "-") {
		return "mason"
	}
	if argv[1] == "keys" && len(argv) > 2 && argv[2] == "import" {
		return "mason keys import"
	}
	return "mason " + argv[1]
}

// getenv reads one variable from an environment list.
func getenv(env []string, key string) string {
	v := ""
	for _, kv := range env {
		if k, val, ok := strings.Cut(kv, "="); ok && k == key {
			v = val
		}
	}
	return v
}

// findMasond finds masond: MASOND_BIN, then masond beside this binary's
// resolved path (a release's bin/), then PATH when onPath is set.
func findMasond(env []string, onPath bool) string {
	if bin := getenv(env, "MASOND_BIN"); bin != "" {
		return bin
	}
	if exe, err := executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			if p := filepath.Join(filepath.Dir(real), "masond"); isExecutable(p) {
				return p
			}
		}
	}
	if !onPath {
		return ""
	}
	for _, dir := range filepath.SplitList(getenv(env, "PATH")) {
		if dir == "" {
			dir = "."
		}
		if p := filepath.Join(dir, "masond"); isExecutable(p) {
			return p
		}
	}
	return ""
}

func isExecutable(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0o111 != 0
}

// runMasond execs masond with the unchanged arguments. It returns only on
// failure, with the exit code. update with no masond of its own install is
// a CLI-only install's: mason updates itself (runUpdate).
func runMasond(argv, env []string, stderr io.Writer) int {
	// update updates the install this binary belongs to: a masond found
	// only on PATH is another install's.
	update := len(argv) > 1 && argv[1] == "update"
	bin := findMasond(env, !update)
	if bin == "" && update {
		// A CLI-only install updates itself.
		return runUpdate(argv, env, os.Stdout, stderr)
	}
	if bin == "" {
		fmt.Fprintf(stderr, "%s needs the Mason service (masond). Install it with install.sh, or run it where Mason is installed.\n", commandName(argv))
		return 1
	}
	err := execve(bin, append([]string{bin}, argv[1:]...), env)
	fmt.Fprintf(stderr, "Error: run %s: %v\n", bin, err)
	return 1
}
