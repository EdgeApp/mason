package browsers

// devices.go: the pool's browser devices. Each supported set with a count
// of n lists browser-<prefix>1…n, platform web, kind browser, with exactly
// its set's features. A device the pool no longer offers (its set lost a
// capability, or its count went down) stays listed, withdrawn, only while
// it is leased or attached. Each attach runs headless Chrome on a profile
// of its own, <profile root>/<lease id>, which the lease's end removes;
// the hub's start sweeps what an earlier run left.

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// Withdrawn is the state of a listed browser the pool no longer offers.
const Withdrawn = "withdrawn"

// Bind gives the pool what only its hub knows: held reports whether a
// device is leased or attached (a withdrawn browser stays listed while it
// is), and changed is called when a probe changed the supported sets, so
// the hub publishes its browsers again. Either may be nil.
func (p *Pool) Bind(held func(id string) bool, changed func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.held = held
	if changed != nil {
		p.o.Changed = changed
	}
}

// parseID splits a browser device id into its set and number.
func parseID(id string) (Set, int, bool) {
	for _, s := range Sets {
		if rest, ok := strings.CutPrefix(id, s.Prefix); ok {
			n, err := strconv.Atoi(rest)
			if err != nil || n < 1 || n > netshape.MaxBrowsers || strconv.Itoa(n) != rest {
				return Set{}, 0, false
			}
			return s, n, true
		}
	}
	return Set{}, 0, false
}

// view is what the listing needs, read under mu.
type view struct {
	last      *cdp.ProbeResult
	lastOK    *cdp.ProbeResult
	lastGPU   *cdp.ProbeResult
	supported []string
	counts    netshape.Browsers
	held      func(string) bool
}

// view reads the counts before it locks: reading config.json can publish
// its change, which lists the pool's devices.
func (p *Pool) view() view {
	counts := p.o.Counts()
	p.mu.Lock()
	defer p.mu.Unlock()
	return view{last: p.last, lastOK: p.lastOK, lastGPU: p.lastGPU, supported: Supported(p.last), counts: counts, held: p.held}
}

// offered reports whether v offers browser n of s.
func (v view) offered(s Set, n int) bool {
	return slices.Contains(v.supported, s.Name) && n <= s.Count(v.counts)
}

func (v view) isHeld(id string) bool { return v.held != nil && v.held(id) }

// device is browser n of s, offered or withdrawn.
func (v view) device(s Set, n int, offered bool) daemon.DeviceInfo {
	d := daemon.DeviceInfo{
		ID: fmt.Sprintf("%s%d", s.Prefix, n), Platform: "web", Kind: daemon.BrowserKind,
		Name: fmt.Sprintf("Chrome %s %d", s.Label, n), Ready: offered, State: "ready",
		Features: slices.Clone(s.Features),
	}
	if v.last != nil {
		d.Model = v.last.Browser
	}
	if !offered {
		d.State = Withdrawn
	}
	return d
}

// Devices lists the browsers the pool offers, by set and number, then the
// withdrawn ones still held.
func (p *Pool) Devices() []daemon.DeviceInfo {
	v := p.view()
	var out []daemon.DeviceInfo
	for _, s := range Sets {
		for n := 1; n <= netshape.MaxBrowsers; n++ {
			switch {
			case v.offered(s, n):
				out = append(out, v.device(s, n, true))
			case v.isHeld(fmt.Sprintf("%s%d", s.Prefix, n)):
				out = append(out, v.device(s, n, false))
			}
		}
	}
	return out
}

// Lookup reports whether id is a browser the pool lists: offered, or
// withdrawn and still held.
func (p *Pool) Lookup(id string) bool {
	s, n, ok := parseID(id)
	if !ok {
		return false
	}
	v := p.view()
	return v.offered(s, n) || v.isHeld(id)
}

// Unoffered says why the pool does not offer browser id now, or "" when
// it does. A browser still held stays listed (Lookup) but is not offered:
// a lease live at its withdrawal keeps it, and a reservation on it whose
// start comes after does not start.
func (p *Pool) Unoffered(id string) string {
	s, n, ok := parseID(id)
	if !ok {
		return "this hub offers no such browser"
	}
	v := p.view()
	switch {
	case v.offered(s, n):
		return ""
	case v.last == nil || v.last.State != cdp.ProbeOK:
		return "this hub's browser probe found no browser"
	case !slices.Contains(v.supported, s.Name):
		detected := map[string]bool{"gpu": v.last.GPU, "videoDecode": v.last.VideoDecode, "hevc": v.last.HEVC}
		var lost []string
		for _, f := range s.Features {
			if !detected[f] {
				lost = append(lost, f)
			}
		}
		return fmt.Sprintf("its set was withdrawn: %s is no longer detected", strings.Join(lost, ", "))
	}
	return fmt.Sprintf("its set was withdrawn: this hub now offers %d %s browsers", s.Count(v.counts), s.Label)
}

// ProfileRoot is the directory of this pool's per-lease profiles:
// mason-browsers-<the first 12 hex digits of sha256(home)> in the system's
// temporary directory, so two engines on one computer never share one.
// Its name is predictable, and on Linux that directory is the shared /tmp,
// so the pool uses it only once checkRoot has found it the engine's own.
func (p *Pool) ProfileRoot() string {
	sum := sha256.Sum256([]byte(p.o.Home))
	return filepath.Join(os.TempDir(), "mason-browsers-"+hex.EncodeToString(sum[:])[:12])
}

// engineUID is the uid the profile root must belong to (a test changes it
// to stand for another account).
var engineUID = os.Getuid

// errNoRoot is root's answer when the profile root is not there and was
// not to be made.
var errNoRoot = errors.New("browser profiles: no profile root yet")

// root is the profile root, made 0700 first when create is set, once
// checkRoot has found it the engine's own. A root that is not (another
// account made the path first, as a symlink or a directory of its own) is
// refused and logged, and nothing in it or through it is made or removed.
func (p *Pool) root(create bool) (string, error) {
	root := p.ProfileRoot()
	if create {
		if err := os.Mkdir(root, 0o700); err != nil && !os.IsExist(err) {
			return "", err
		}
	}
	fi, err := os.Lstat(root)
	if os.IsNotExist(err) && !create {
		return "", errNoRoot
	}
	if err == nil {
		err = checkRoot(fi, engineUID())
	}
	if err != nil {
		err = fmt.Errorf("browser profiles: refusing the profile root %s: %w", root, err)
		p.o.Logf("%v", err)
		return "", err
	}
	return root, nil
}

// checkRoot accepts a profile root that is a real directory (not a
// symlink), owned by uid, with mode 0700. Where the owner is not known
// (Windows), only the first two hold.
func checkRoot(fi os.FileInfo, uid int) error {
	switch {
	case fi.Mode()&os.ModeSymlink != 0:
		return errors.New("it is a symlink")
	case !fi.IsDir():
		return errors.New("it is not a directory")
	}
	if owner := ownerOf(fi); owner >= 0 && owner != uid {
		return fmt.Errorf("it belongs to uid %d, not the engine's %d", owner, uid)
	}
	if perm := fi.Mode().Perm(); perm != 0o700 && ownerOf(fi) >= 0 {
		return fmt.Errorf("its mode is %#o, not 0700", perm)
	}
	return nil
}

// profileDir is the profile of lease under root, refusing a name that is
// not one path element.
func profileDir(root, lease string) (string, error) {
	if lease == "" || lease == "." || lease == ".." || strings.ContainsAny(lease, `/\`) {
		return "", fmt.Errorf("browser profile: %q is not a lease id", lease)
	}
	return filepath.Join(root, lease), nil
}

// LocalLease is the profile name of an attach outside any lease: local-
// and a random suffix.
func LocalLease() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "local-" + hex.EncodeToString(b)
}

// Attach is what the hub applies to an attach to browser id under lease:
// the probed browser, headless, the set's GPU mode (off for Generic, else
// on with the probe's backend) and the lease's profile, created 0700 if it
// is not there yet. A browser the pool does not list is DEVICE_NOT_FOUND.
// After a probe that found no browser, a browser a live lease or attach
// holds still attaches with the last probe that did: a leased browser
// stays until its lease ends. Any other is refused. A held browser of a
// GPU set keeps the backend of the last probe that found the GPU, when
// the probe it attaches with did not (9.harness-review.4).
func (p *Pool) Attach(id, lease string) (daemon.BrowserAttach, *daemon.Error) {
	s, _, ok := parseID(id)
	if !ok || !p.Lookup(id) {
		return daemon.BrowserAttach{}, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found: this hub offers no such browser", id)
	}
	v := p.view()
	probe := v.last
	if (probe == nil || probe.State != cdp.ProbeOK) && v.isHeld(id) {
		probe = v.lastOK
	}
	if probe == nil || probe.State != cdp.ProbeOK {
		return daemon.BrowserAttach{}, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found: this hub's browser probe found no browser", id)
	}
	root, err := p.root(true)
	if err != nil {
		return daemon.BrowserAttach{}, daemon.WrapErr(daemon.CodeInternal, err)
	}
	dir, err := profileDir(root, lease)
	if err != nil {
		return daemon.BrowserAttach{}, daemon.WrapErr(daemon.CodeInternal, err)
	}
	if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
		return daemon.BrowserAttach{}, daemon.WrapErr(daemon.CodeInternal, err)
	}
	a := daemon.BrowserAttach{Binary: probe.Binary, GPU: "off", UserDataDir: dir}
	if len(s.Features) > 0 {
		a.GPU = "on"
		gpu := probe
		if !gpu.GPU && v.lastGPU != nil && v.isHeld(id) {
			gpu = v.lastGPU
		}
		a.GPUBackend = slices.Clone(gpu.GPUBackend)
	}
	return a, nil
}

// EndLease removes lease's profile, from a root that is the engine's own,
// and forgets its download count (cdp.ForgetDownloads).
func (p *Pool) EndLease(lease string) {
	root, err := p.root(false)
	if err != nil {
		return
	}
	dir, err := profileDir(root, lease)
	if err != nil {
		return
	}
	// Its download count (cdp's cap per lease) goes with it.
	cdp.ForgetDownloads(dir)
	if err := os.RemoveAll(dir); err != nil {
		p.o.Logf("browser profile: cannot remove %s: %v", dir, err)
	}
}

// Sweep removes every profile under the root that keep (when set) does
// not keep: what an earlier run left. The hub's start runs it, when no
// lease has a browser running, keeping the profiles of the durable leases
// it restored, which last as long as their leases. A root that is not the
// engine's own (root) is left alone: nothing in it is removed.
func (p *Pool) Sweep(keep func(lease string) bool) {
	root, err := p.root(false)
	if err != nil {
		return
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	swept := 0
	for _, e := range entries {
		if keep != nil && keep(e.Name()) {
			continue
		}
		swept++
		if err := os.RemoveAll(filepath.Join(root, e.Name())); err != nil {
			p.o.Logf("browser profile: cannot remove %s: %v", filepath.Join(root, e.Name()), err)
		}
	}
	if swept > 0 {
		p.o.Logf("browser profiles: swept %d left by an earlier run from %s", swept, root)
	}
}
