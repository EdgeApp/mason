package uiautomator2

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

// uiDumpPath is where the uiautomator dump fallback writes the hierarchy on
// the device; it is read back and removed in the same read.
const uiDumpPath = "/data/local/tmp/mason-uidump.xml"

// uiDumpCommand dumps the hierarchy without --compressed, so views that are
// not important for accessibility stay in it, as in the server's /source
// (whose ignoreUnimportantViews stays false). Its output and the shell's own
// report go to stdout, so a dump the shell killed shows "Killed".
const uiDumpCommand = "uiautomator dump " + uiDumpPath + " 2>&1; echo \"uiautomator dump exit $?\""

// uiAutomator2Packages are the UiAutomator2 server's two packages, stopped
// so that a refused dump can take UiAutomation (as checkUiAutomationConflict
// in pkg/device does for the devicelab driver).
var uiAutomator2Packages = []string{"io.appium.uiautomator2.server", "io.appium.uiautomator2.server.test"}

// errUIDumpRefused is a dump refused because another UiAutomation
// connection, the UiAutomator2 server's, is registered.
var errUIDumpRefused = errors.New("uiautomator dump refused: UiAutomation is held by another connection")

// sealedDumpWindow is how long after UiAutomator2 gave up on mSealed
// pageSource goes straight to uiautomator dump, without the server's retries
// (about 12 s each): a polling caller on a screen that stays sealed gets a
// read per poll. sealedForceStopInterval is the least time between two
// stops of the server for a refused dump; a refusal inside it is returned.
// Variables so tests can shorten them.
var (
	sealedDumpWindow        = 10 * time.Second
	sealedForceStopInterval = 30 * time.Second
)

// SetSessionRecovery sets the hook the page-source fallback runs after a
// uiautomator dump, which can leave the UiAutomator2 server without its
// UiAutomation, its session or its process. The hook brings back a server
// and a session like the first; without one the fallback does not stop the
// server to make room for a dump.
func (d *Driver) SetSessionRecovery(recover func() error) {
	d.recoverSession = recover
}

// pageSource reads the page source. It is the only way the driver reads it.
//
// When UiAutomator2 gives up on its mSealed retries (a
// *uiautomator2.SealedSourceError), and only then, the hierarchy is read
// with `uiautomator dump` through the device's adb shell instead, converted
// to the shape the server's /source has. The dump reads the active window
// only: a dialog's window replaces the screen under it, and the keyboard,
// status and navigation bars and other apps' popups that the server's
// multi-window /source holds are missing from a fallback read.
//
// On Android 16 the dump is refused while the UiAutomator2 server holds
// UiAutomation. With a session-recovery hook set, the server is then
// stopped for one dump and the hook brings it back; the hook runs once after
// a dump that ran or a stop, either of which can leave the server without
// its UiAutomation, and not after a refused dump, which took nothing. A hook
// error is logged and the dump's hierarchy is still returned.
//
// For sealedDumpWindow after a give-up, pageSource reads with the dump
// straight away, and the server is stopped for a refused dump at most once
// per sealedForceStopInterval, so a polling caller on a screen that stays
// sealed neither waits out the server's retries on every poll nor restarts
// the server over and over. A refused dump inside the window whose stop is
// throttled asks the server's /source again: the server restarted since the
// give-up holds UiAutomation, and it may answer.
func (d *Driver) pageSource() (string, error) {
	var err error
	inWindow := d.device != nil && d.sealedErr != nil && time.Since(d.sealedAt) < sealedDumpWindow
	if inWindow {
		err = d.sealedErr
		logger.Info("source: mSealed gave up %.1fs ago; read the hierarchy with uiautomator dump without retrying",
			time.Since(d.sealedAt).Seconds())
	} else {
		var source string
		source, err = d.client.Source()
		var sealed *uiautomator2.SealedSourceError
		if err == nil || !errors.As(err, &sealed) || d.device == nil {
			return source, err
		}
		d.sealedAt, d.sealedErr = time.Now(), err
		logger.Warn("source: mSealed gave up after %d retries in %.1fs; read the hierarchy with uiautomator dump",
			sealed.Retries, sealed.Elapsed.Seconds())
	}

	dump, dumpErr := d.uiDump()
	// needRecovery is whether the server may have lost UiAutomation, its session
	// or its process: a dump ran, or the server was stopped. A refused dump
	// took nothing from it.
	needRecovery := !errors.Is(dumpErr, errUIDumpRefused)
	if !needRecovery && d.recoverSession != nil {
		if since := time.Since(d.forceStoppedAt); since < sealedForceStopInterval {
			logger.Warn("source: uiautomator dump refused; UiAutomator2 was stopped for a dump %.1fs ago, not stopping it again within %s",
				since.Seconds(), sealedForceStopInterval)
		} else {
			logger.Warn("source: uiautomator dump refused, UiAutomation held by UiAutomator2; stopping it for one dump")
			for _, pkg := range uiAutomator2Packages {
				if _, err := d.device.Shell("am force-stop " + pkg); err != nil {
					logger.Warn("source: am force-stop %s: %v", pkg, err)
				}
			}
			d.forceStoppedAt = time.Now()
			needRecovery = true
			dump, dumpErr = d.uiDump()
		}
	}
	if needRecovery && d.recoverSession != nil {
		if err := d.recoverSession(); err != nil {
			logger.Warn("uiautomator2: session recovery after uiautomator dump failed: %v", err)
		}
	}
	if dumpErr != nil && !needRecovery && inWindow {
		// The server holds UiAutomation again (it was restarted since the
		// give-up), so its /source may answer where the dump cannot.
		logger.Info("source: uiautomator dump refused inside the mSealed window; asking UiAutomator2 again")
		source, srcErr := d.client.Source()
		var sealed *uiautomator2.SealedSourceError
		if srcErr == nil {
			d.sealedErr = nil
			return source, nil
		}
		if errors.As(srcErr, &sealed) {
			d.sealedAt, d.sealedErr = time.Now(), srcErr
		}
		return "", fmt.Errorf("%w; uiautomator dump also failed: %v", srcErr, dumpErr)
	}
	if dumpErr != nil {
		return "", fmt.Errorf("%w; uiautomator dump also failed: %v", err, dumpErr)
	}
	return dump, nil
}

// uiDump runs `uiautomator dump`, reads the file back and removes it, and
// returns the hierarchy in the server's /source shape.
func (d *Driver) uiDump() (string, error) {
	out, err := d.device.Shell(uiDumpCommand)
	if err != nil {
		return "", fmt.Errorf("uiautomator dump: %w", err)
	}
	if uiDumpRefused(out) {
		return "", fmt.Errorf("%w: %s", errUIDumpRefused, strings.TrimSpace(out))
	}
	if !strings.Contains(out, "dumped to") {
		return "", fmt.Errorf("uiautomator dump: %s", strings.TrimSpace(out))
	}
	raw, err := d.device.Shell("cat " + uiDumpPath)
	if _, rmErr := d.device.Shell("rm -f " + uiDumpPath); rmErr != nil {
		logger.Warn("source: rm %s: %v", uiDumpPath, rmErr)
	}
	if err != nil {
		return "", fmt.Errorf("read %s: %w", uiDumpPath, err)
	}
	return convertUIDump(raw)
}

// uiDumpRefused reports whether the dump's output is a refusal because
// UiAutomation is already registered. On Android 16 the dump's process dies
// on that IllegalStateException and the shell reports it as "Killed" (the
// "already registered" text goes to logcat only); other versions print it.
func uiDumpRefused(out string) bool {
	if strings.Contains(out, "already registered") {
		return true
	}
	for _, line := range strings.Split(out, "\n") {
		if strings.TrimSpace(line) == "Killed" {
			return true
		}
	}
	return false
}

// invalidTagChars are the characters a class name may hold that an XML tag
// may not.
var invalidTagChars = regexp.MustCompile(`[^A-Za-z0-9_.\-]`)

// convertUIDump rewrites a `uiautomator dump` (<hierarchy><node class="X"
// …>) into the element shape UiAutomator2's /source returns: each node's tag
// becomes its class, every attribute is kept, and displayed="true" is added
// where it is missing (the dump holds only nodes visible to the user, while
// ParsePageSource takes a node without it as not displayed).
func convertUIDump(raw string) (string, error) {
	dec := xml.NewDecoder(strings.NewReader(raw))
	var out bytes.Buffer
	enc := xml.NewEncoder(&out)
	var open []xml.Name
	sawHierarchy := false
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", fmt.Errorf("parse uiautomator dump: %w", err)
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if t.Name.Local == "hierarchy" {
				sawHierarchy = true
			}
			if t.Name.Local == "node" {
				t = nodeElement(t)
			}
			open = append(open, t.Name)
			tok = t
		case xml.EndElement:
			if len(open) == 0 {
				return "", fmt.Errorf("parse uiautomator dump: unbalanced </%s>", t.Name.Local)
			}
			tok = xml.EndElement{Name: open[len(open)-1]}
			open = open[:len(open)-1]
		case xml.ProcInst, xml.CharData, xml.Comment, xml.Directive:
			continue
		}
		if err := enc.EncodeToken(tok); err != nil {
			return "", fmt.Errorf("convert uiautomator dump: %w", err)
		}
	}
	if err := enc.Flush(); err != nil {
		return "", err
	}
	if !sawHierarchy {
		return "", fmt.Errorf("parse uiautomator dump: no <hierarchy> in %q", truncate(raw, 200))
	}
	return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>` + out.String(), nil
}

// nodeElement renames a dump's <node> to its class and marks it displayed.
func nodeElement(t xml.StartElement) xml.StartElement {
	name := "node"
	displayed := false
	for _, a := range t.Attr {
		switch a.Name.Local {
		case "class":
			if tag := invalidTagChars.ReplaceAllString(a.Value, "_"); tag != "" {
				name = tag
			}
		case "displayed":
			displayed = true
		}
	}
	attrs := append([]xml.Attr(nil), t.Attr...)
	if !displayed {
		attrs = append(attrs, xml.Attr{Name: xml.Name{Local: "displayed"}, Value: "true"})
	}
	return xml.StartElement{Name: xml.Name{Local: name}, Attr: attrs}
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
