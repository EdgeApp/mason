package cdp

// downloads.go (maestro-d): where waitForDownload saves, and what a
// web-only browser (Config.WebOnly) may save at all.
//
// A web-only browser denies downloads from launch, so a page's download
// never lands in the host user's Downloads folder; waitForDownload allows
// them into its directory only while it waits, and denies them again
// after. With no saveTo it saves into the profile's own downloads/ (the
// lease's, removed at its end), never the shared temporary directory; a
// remote caller's saveTo is confined to its outputs by the caller policy
// before the step reaches the driver.
//
// Whatever the browser, the server's suggested name only names a file in
// that directory: its directory parts are dropped, and an absolute name,
// "..", or a name that is already a symlink or a directory there is
// refused (the download stays under its GUID).
//
// A lease's browser downloads at most DownloadCapBytes in all, counted
// across every download of every waitForDownload on its profile (the
// lease's own; a driver with no profile counts its own): a download that
// would take the total past the cap is canceled and fails its step, and
// every download still in progress when a wait ends is canceled, so no
// download outlives the step that let it start.

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/go-rod/rod/lib/proto"
)

// DownloadCapBytes is how much a lease's browser may download in all:
// 5 GB.
const DownloadCapBytes int64 = 5 << 30

// downloadCap is the cap waitForDownload applies; tests lower it.
var downloadCap = DownloadCapBytes

// downloadBudget counts the bytes one profile's downloads received.
type downloadBudget struct {
	mu   sync.Mutex
	used int64
}

func (b *downloadBudget) add(n int64) int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.used += n
	return b.used
}

func (b *downloadBudget) total() int64 { return b.add(0) }

// downloadBudgets are the budgets of the profiles drivers downloaded
// into, by profile directory: a lease's re-attach keeps its count.
var downloadBudgets = struct {
	sync.Mutex
	m map[string]*downloadBudget
}{m: map[string]*downloadBudget{}}

// downloads is the budget of d's profile, or d's own when it names none.
func (d *Driver) downloads() *downloadBudget {
	downloadBudgets.Lock()
	defer downloadBudgets.Unlock()
	if d.config.UserDataDir == "" {
		if d.ownDownloads == nil {
			d.ownDownloads = &downloadBudget{}
		}
		return d.ownDownloads
	}
	key := filepath.Clean(d.config.UserDataDir)
	b := downloadBudgets.m[key]
	if b == nil {
		b = &downloadBudget{}
		downloadBudgets.m[key] = b
	}
	return b
}

// ForgetDownloads drops the download count of the profile userDataDir,
// once its lease has ended and the profile is gone.
func ForgetDownloads(userDataDir string) {
	downloadBudgets.Lock()
	delete(downloadBudgets.m, filepath.Clean(userDataDir))
	downloadBudgets.Unlock()
}

// capText names a cap: in GB when it is whole GB, else in bytes.
func capText(n int64) string {
	if n >= 1<<30 && n%(1<<30) == 0 {
		return fmt.Sprintf("%d GB", n>>30)
	}
	return fmt.Sprintf("%d bytes", n)
}

// capError is the error of a waitForDownload the cap stopped.
func capError(limit int64) error {
	return fmt.Errorf("waitForDownload: this browser's lease may download %s in all (DownloadCapBytes), and this download would pass it: it was canceled", capText(limit))
}

// downloadsSubdir is the directory, in a web-only browser's profile, that
// waitForDownload saves to when the step names none.
const downloadsSubdir = "downloads"

// downloadDir is where waitForDownload saves: saveTo when set, else the
// profile's downloads/ for a web-only browser, else the temporary
// directory (upstream's default).
func (d *Driver) downloadDir(saveTo string) (string, error) {
	switch {
	case saveTo != "":
		return saveTo, nil
	case !d.config.WebOnly:
		return os.TempDir(), nil
	case d.config.UserDataDir != "":
		return filepath.Join(d.config.UserDataDir, downloadsSubdir), nil
	}
	return "", fmt.Errorf("waitForDownload: this browser has no profile directory to save into; name saveTo")
}

// denyDownloads stops a web-only browser from saving any download: at
// launch, and again after each waitForDownload. Other browsers keep
// Chrome's own behaviour.
func (d *Driver) denyDownloads() error {
	if !d.config.WebOnly || d.browser == nil {
		return nil
	}
	return proto.BrowserSetDownloadBehavior{Behavior: proto.BrowserSetDownloadBehaviorBehaviorDeny}.Call(d.browser)
}

// downloadName is the file name a download's suggested name gives in its
// directory: the last path element, with "\" read as a separator too. An
// absolute name, one with a ".." element, or one with no file name is
// refused.
func downloadName(suggested string) (string, error) {
	slashed := strings.ReplaceAll(suggested, `\`, "/")
	if suggested == "" || strings.ContainsRune(suggested, 0) {
		return "", fmt.Errorf("the download's suggested name %q is not a file name", suggested)
	}
	if strings.HasPrefix(slashed, "/") || filepath.IsAbs(suggested) || filepath.VolumeName(suggested) != "" {
		return "", fmt.Errorf("the download's suggested name %q is an absolute path", suggested)
	}
	parts := strings.Split(slashed, "/")
	for _, p := range parts {
		if p == ".." {
			return "", fmt.Errorf("the download's suggested name %q leaves its directory", suggested)
		}
	}
	name := parts[len(parts)-1]
	if name == "" || name == "." {
		return "", fmt.Errorf("the download's suggested name %q is not a file name", suggested)
	}
	return name, nil
}

// placeDownload moves the finished download guid in dir to its suggested
// name there, and returns that name. Nothing outside dir is written: the
// name is downloadName's, and a name that is already a symlink or a
// directory in dir is refused, the download left under its GUID.
func placeDownload(dir, guid, suggested string) (string, error) {
	name, err := downloadName(suggested)
	if err != nil {
		return "", err
	}
	dst := filepath.Join(dir, name)
	if filepath.Dir(dst) != filepath.Clean(dir) {
		return "", fmt.Errorf("the download's suggested name %q leaves its directory", suggested)
	}
	if fi, err := os.Lstat(dst); err == nil && (fi.Mode()&os.ModeSymlink != 0 || fi.IsDir()) {
		return "", fmt.Errorf("the download's name %q is a symlink or a directory in %s; it is left as %s", name, dir, guid)
	}
	if err := os.Rename(filepath.Join(dir, guid), dst); err != nil {
		return "", fmt.Errorf("save the download as %s: %w", name, err)
	}
	return name, nil
}

// partialSettle bounds how long removePartialDownloads waits for Chrome to
// stop writing a canceled download.
var partialSettle = 2 * time.Second

// removePartialDownloads removes the files canceled downloads leave in dir
// under their GUIDs. Chrome does not always remove a canceled download's
// partial file, and may write it once more after the cancel, so the
// removal is repeated until a pass finds none of them, for up to
// partialSettle.
func removePartialDownloads(dir string, guids []string) {
	if len(guids) == 0 {
		return
	}
	deadline := time.Now().Add(partialSettle)
	for first := true; ; first = false {
		found := false
		for _, guid := range guids {
			if err := os.Remove(filepath.Join(dir, guid)); err == nil {
				found = true
			} else if !os.IsNotExist(err) {
				log.Printf("[browser] waitForDownload: remove canceled download %s: %v", guid, err)
			}
		}
		if (!found && !first) || time.Now().After(deadline) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
}
