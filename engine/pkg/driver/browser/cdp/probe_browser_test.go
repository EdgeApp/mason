package cdp

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The probe against a real browser: the one a lease would get (Chrome
// stable when installed, else the downloaded Chromium). Whatever it
// detects, it answers ok with the browser's version and a fingerprint,
// and leaves no profile behind.
func TestProbe_RealBrowser(t *testing.T) {
	// Chromium puts a socket under TMPDIR, whose path Linux limits to 107
	// bytes: t.TempDir's own name takes too many of them.
	tmp, err := os.MkdirTemp("", "p")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmp) })
	t.Setenv("TMPDIR", tmp)
	r := Probe(context.Background(), ProbeOptions{})
	if r.State != ProbeOK || r.Binary == "" || !strings.Contains(r.Browser, "/") || !strings.HasPrefix(r.Fingerprint, r.Browser) || r.CheckedAt.IsZero() {
		t.Fatalf("probe = %+v", r)
	}
	if r.VideoDecode && !r.GPU || r.HEVC && !r.VideoDecode {
		t.Fatalf("capabilities out of order: %+v", r)
	}
	left, _ := filepath.Glob(filepath.Join(tmp, "mason-browser-probe-*"))
	if len(left) != 0 {
		t.Fatalf("profiles left: %v", left)
	}
}

// Driver.Fingerprint reads the running browser's version and GPU drivers.
func TestDriverFingerprint_RealBrowser(t *testing.T) {
	d, err := New(Config{Headless: true})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	fp, err := d.Fingerprint()
	if err != nil || !strings.Contains(fp, "/") {
		t.Fatalf("fingerprint %q, %v", fp, err)
	}
}
