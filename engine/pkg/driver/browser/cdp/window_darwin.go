//go:build darwin

package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The macOS side of a stall's capture (stall.go): the window list from the
// MaestroDWindows helper, built with xcrun swiftc on first use and cached
// exactly as the computer device's MaestroDText is, the whole screen from
// screencapture, and the browser's process tree from ps.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/config"
)

const (
	windowsHelperName   = "MaestroDWindows"
	windowsHelperSource = "main.swift"
	windowsBuildTimeout = 5 * time.Minute
)

// Seams: tests replace them.
var (
	windowsHelperSourceDir = func() string { return filepath.Join(config.GetDriversDir("macos"), windowsHelperName) }
	windowsHelperCacheDir  = func() string { return filepath.Join(config.GetCacheDir(), "windows-helper") }

	// listHostWindows runs MaestroDWindows.
	// A build still in progress is waited for up to windowsBuildWait.
	listHostWindows = func(ctx context.Context) (*hostWindows, error) {
		wait, cancel := context.WithTimeout(ctx, windowsBuildWait)
		bin, err := ensureWindowsHelper(wait)
		cancel()
		if err != nil {
			return nil, err
		}
		var stderr bytes.Buffer
		cmd := exec.CommandContext(ctx, bin)
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("%s: %w: %s", windowsHelperName, err, strings.TrimSpace(stderr.String()))
		}
		return parseHostWindows(out)
	}

	// captureScreens runs screencapture with one file per display.
	captureScreens = func(ctx context.Context, displays int) ([][]byte, error) {
		dir, err := os.MkdirTemp("", "maestro-d-stall-")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(dir)
		args := []string{"-x", "-t", "png"}
		files := make([]string, max(1, displays))
		for i := range files {
			files[i] = filepath.Join(dir, fmt.Sprintf("screen-%d.png", i+1))
		}
		if out, err := exec.CommandContext(ctx, "/usr/sbin/screencapture", append(args, files...)...).CombinedOutput(); err != nil {
			return nil, fmt.Errorf("screencapture: %w: %s", err, strings.TrimSpace(string(out)))
		}
		return readScreens(files)
	}

	// processTree is root's process and its descendants.
	processTree = func(ctx context.Context, root int) map[int]bool {
		out, _ := exec.CommandContext(ctx, "/bin/ps", "-A", "-o", "pid=,ppid=").Output()
		return descendants(root, string(out))
	}
)

// windowsBuildRetry is how long a failed build of the helper is
// remembered: every stall in that time answers its error at once instead of
// compiling again inside the capture's bound.
var windowsBuildRetry = 10 * time.Minute

// windowsBuildWait bounds how long a stall's window list waits for a build
// still in progress, so the screen capture keeps the rest of the capture's
// bound.
var windowsBuildWait = 2 * time.Second

// buildWindows is buildWindowsHelper; tests replace it.
var buildWindows = buildWindowsHelper

// windowsBuild is one build of the helper; done closes when bin or err is
// set.
type windowsBuild struct {
	done  chan struct{}
	bin   string
	err   error
	ended time.Time
}

var (
	windowsBuildMu sync.Mutex
	windowsBuilt   *windowsBuild // the latest build, nil before the first
)

// ensureWindowsHelper builds MaestroDWindows once per process and answers
// its path. The build runs on its own, bounded by windowsBuildTimeout and
// shared by every caller; a caller waits for it only until its ctx ends. A
// failed build is answered at once for windowsBuildRetry, then tried again.
func ensureWindowsHelper(ctx context.Context) (string, error) {
	windowsBuildMu.Lock()
	b := windowsBuilt
	if b == nil || b.failedBefore(time.Now().Add(-windowsBuildRetry)) {
		b = &windowsBuild{done: make(chan struct{})}
		windowsBuilt = b
		go b.run()
	}
	windowsBuildMu.Unlock()
	select {
	case <-b.done:
		return b.bin, b.err
	case <-ctx.Done():
		return "", fmt.Errorf("%s is still building: %w", windowsHelperName, ctx.Err())
	}
}

// failedBefore reports whether b ended in an error before t.
func (b *windowsBuild) failedBefore(t time.Time) bool {
	select {
	case <-b.done:
		return b.err != nil && b.ended.Before(t)
	default:
		return false
	}
}

func (b *windowsBuild) run() {
	ctx, cancel := context.WithTimeout(context.Background(), windowsBuildTimeout)
	defer cancel()
	bin, err := buildWindows(ctx, windowsHelperSourceDir(), windowsHelperCacheDir())
	if err != nil {
		err = fmt.Errorf("build %s: %w", windowsHelperName, err)
	}
	b.bin, b.err, b.ended = bin, err, time.Now()
	close(b.done)
}

// prepareStallCapture builds the helper in the background when a headed
// browser starts, so a stall's capture does not wait for the compiler.
func prepareStallCapture(headless bool) {
	if headless {
		return
	}
	go func() {
		if _, err := ensureWindowsHelper(context.Background()); err != nil {
			fmt.Fprintf(os.Stderr, "[browser] %v\n", err)
		}
	}()
}

// buildWindowsHelper compiles the helper into cacheDir, keyed by its source
// and the compiler, and reuses an earlier build of the same key.
func buildWindowsHelper(ctx context.Context, srcDir, cacheDir string) (string, error) {
	source, err := os.ReadFile(filepath.Join(srcDir, windowsHelperSource))
	if err != nil {
		return "", err
	}
	version, err := exec.CommandContext(ctx, "xcrun", "swiftc", "--version").CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("xcrun swiftc --version: %w: %s", err, strings.TrimSpace(string(version)))
	}
	h := sha256.New()
	h.Write(source)
	h.Write([]byte{0})
	h.Write(version)
	key := hex.EncodeToString(h.Sum(nil))[:12]
	bin := filepath.Join(cacheDir, key, windowsHelperName)
	if _, err := os.Stat(bin); err == nil {
		return bin, nil
	}
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return "", err
	}
	tmp, err := os.MkdirTemp(cacheDir, ".build-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmp)
	out := filepath.Join(tmp, windowsHelperName)
	if msg, err := exec.CommandContext(ctx, "xcrun", "swiftc", "-O", "-o", out, filepath.Join(srcDir, windowsHelperSource)).CombinedOutput(); err != nil {
		return "", fmt.Errorf("xcrun swiftc: %w: %s", err, strings.TrimSpace(string(msg)))
	}
	if err := os.Rename(tmp, filepath.Join(cacheDir, key)); err != nil {
		// Another process built the same key first; use its binary.
		if _, statErr := os.Stat(bin); statErr != nil {
			return "", err
		}
	}
	return bin, nil
}

// parseHostWindows reads the helper's JSON.
func parseHostWindows(out []byte) (*hostWindows, error) {
	var h hostWindows
	if err := json.Unmarshal(out, &h); err != nil {
		return nil, fmt.Errorf("%s output: %w", windowsHelperName, err)
	}
	return &h, nil
}

// readScreens reads the captures that exist, in display order.
func readScreens(files []string) ([][]byte, error) {
	var screens [][]byte
	for _, f := range files {
		data, err := os.ReadFile(f)
		if os.IsNotExist(err) {
			continue // fewer displays than files
		}
		if err != nil {
			return screens, err
		}
		screens = append(screens, data)
	}
	if len(screens) == 0 {
		return nil, fmt.Errorf("screencapture wrote no image")
	}
	return screens, nil
}
