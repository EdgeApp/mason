package cli

// lease.go: `maestro-d lease`, `renew` and `release`, and
// <home>/leases.json.
//
// On a hub every route that drives a device needs that device's lease
// (X-Maestro-Lease). The CLI keeps the leases it holds in leases.json under
// its own daemon.Home(), keyed by the hub's address and the device id as
// the hub returns it, and sends the matching one with every request. It
// never takes a lease on its own: a command that names a device with no
// lease on file goes without one, and the hub answers LEASE_REQUIRED,
// naming `maestro-d lease`. A lease is a fixed window; only `renew` moves
// its end. An entry the hub reports expired is dropped. Against a daemon
// that is not a hub none of this happens, and `release` does nothing and
// succeeds.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
	"github.com/devicelab-dev/maestro-runner/pkg/holder"
)

// leaseRecord is one entry of leases.json.
type leaseRecord struct {
	// Hub is the hub's address (its base URL, or unix:<daemon> for a hub
	// reached over its unix socket).
	Hub    string `json:"hub"`
	Device string `json:"device"`
	ID     string `json:"id"`
	Holder string `json:"holder,omitempty"`
	// HolderID is the holder session the lease was taken under, "" for
	// none (every reservation, and the lease it starts). Homes are shared:
	// a record of another session is that agent's.
	HolderID        string               `json:"holderId,omitempty"`
	RequestedDevice string               `json:"requestedDevice,omitempty"`
	OriginalDevice  string               `json:"originalDevice,omitempty"`
	Attach          *daemon.AttachConfig `json:"attach,omitempty"`
	// StartsAt is the start of the window: later than now for a
	// reservation (maestro-d reserve). A record without it has started.
	StartsAt string `json:"startsAt,omitempty"`
	// ExpiresAt is the end of the window as the hub last reported it
	// (moved only by an explicit renew).
	ExpiresAt string `json:"expiresAt,omitempty"`
	TTLSec    int    `json:"ttlSec,omitempty"`
	// listed is whether the hub has just listed it as the caller's own.
	listed bool
}

// startedAt reports whether r's window has started by now, and its start
// (zero when none is recorded: such a record has started, and ranks
// earliest).
func (r leaseRecord) startedAt(now time.Time) (bool, time.Time) {
	t, err := time.Parse(time.RFC3339, r.StartsAt)
	if r.StartsAt == "" || err != nil {
		return true, time.Time{}
	}
	return !t.After(now), t
}

// currentLease picks the record to use for device among recs: of the
// ones that have started, the one that started last; with none started,
// the reservation that starts first. The recorded expiresAt is not
// weighed: an ended lease is still sent, the hub answers LEASE_EXPIRED
// and the record is dropped (wireLeases), and a lease renewed from
// another home is still sent. An empty device selects among prefiltered records.
func currentLease(recs []leaseRecord, device string, now time.Time) *leaseRecord {
	var best *leaseRecord
	var bestStart time.Time
	bestStarted := false
	for i := range recs {
		r := recs[i]
		if device != "" && r.Device != device {
			continue
		}
		started, start := r.startedAt(now)
		take := false
		switch {
		case best == nil:
			take = true
		case started != bestStarted:
			take = started
		case started:
			take = start.After(bestStart)
		default:
			take = start.Before(bestStart)
		}
		if take {
			best, bestStart, bestStarted = &r, start, started
		}
	}
	return best
}

type leaseFile struct {
	Leases []leaseRecord `json:"leases"`
}

// leaseStaleAfter drops entries whose recorded expiry is this far past: a
// lease nobody used for that long is gone on any hub.
const leaseStaleAfter = 7 * 24 * time.Hour

// leasesMu serialises this process's read-modify-write of leases.json;
// an advisory lock on leases.json.lock serialises it with the other
// processes that share the home (parallel shards leasing devices of one
// hub), so no process saves over a lease another just recorded.
var leasesMu sync.Mutex

func leasesPath() string { return filepath.Join(daemon.Home(), "leases.json") }

func loadLeases() []leaseRecord {
	data, err := os.ReadFile(leasesPath())
	if err != nil {
		return nil
	}
	var f leaseFile
	if err := json.Unmarshal(data, &f); err != nil {
		common.Progress("warning: ignoring unreadable %s: %v", leasesPath(), err)
		return nil
	}
	cutoff := time.Now().Add(-leaseStaleAfter)
	kept := f.Leases[:0]
	for _, r := range f.Leases {
		if t, err := time.Parse(time.RFC3339, r.ExpiresAt); err == nil && t.Before(cutoff) {
			continue
		}
		kept = append(kept, r)
	}
	return kept
}

func saveLeases(recs []leaseRecord) error {
	if err := os.MkdirAll(daemon.Home(), 0o700); err != nil {
		return err
	}
	sort.Slice(recs, func(i, j int) bool {
		if recs[i].Hub != recs[j].Hub {
			return recs[i].Hub < recs[j].Hub
		}
		return recs[i].Device < recs[j].Device
	})
	if recs == nil {
		recs = []leaseRecord{}
	}
	data, err := json.MarshalIndent(leaseFile{Leases: recs}, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", leasesPath(), os.Getpid())
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, leasesPath())
}

// updateLeases applies fn to the file's entries and writes them back,
// holding leases.json.lock from the read to the rename.
func updateLeases(fn func([]leaseRecord) []leaseRecord) {
	if err := writeLockedLeases(fn); err != nil {
		common.Progress("warning: %s: %v", leasesPath(), err)
	}
}

func writeLockedLeases(fn func([]leaseRecord) []leaseRecord) error {
	leasesMu.Lock()
	defer leasesMu.Unlock()
	if err := os.MkdirAll(daemon.Home(), 0o700); err != nil {
		return err
	}
	// A filesystem without file locks (NFS or SMB answering ENOLCK or
	// ENOTSUP) must not lose the lease: the record is written unlocked.
	if lock, err := fsage.LockFile(leasesPath() + ".lock"); err != nil {
		common.Progress("warning: lock %s: %v (updating it unlocked)", leasesPath(), err)
	} else {
		defer fsage.UnlockFile(lock)
	}
	return saveLeases(fn(loadLeases()))
}

// leasesFor returns the entries for one hub.
func leasesFor(hub string) []leaseRecord {
	leasesMu.Lock()
	defer leasesMu.Unlock()
	var out []leaseRecord
	for _, r := range loadLeases() {
		if r.Hub == hub {
			out = append(out, r)
		}
	}
	return out
}

// holderID is the holder session this command's requests carry, "" for
// none: only a --target's do.
func (o *daemonOpts) holderID() string {
	if o.Remote == nil {
		return ""
	}
	return o.Remote.Headers[holder.Header]
}

// usable is recs without the ones another holder session took, which the
// hub refuses this one. A command under no session keeps every record, so
// that the hub's refusal names the session.
func (o *daemonOpts) usable(recs []leaseRecord) []leaseRecord {
	if o.holderID() == "" {
		return recs
	}
	return o.own(recs)
}

// own is recs without the ones another holder session took, also for a
// command under none: what `lease` may answer with in place of a new lease.
func (o *daemonOpts) own(recs []leaseRecord) []leaseRecord {
	return slices.DeleteFunc(recs, func(r leaseRecord) bool { return r.HolderID != "" && r.HolderID != o.holderID() })
}

// heldLeases is every lease this client holds on the hub, on device when
// it is given: its records on file and the leases the hub lists as the
// caller's own, whichever process or home took them. A lease in both keeps
// the file's record, which has the attach settings. Under a holder session
// the hub's listing is the authority on that session's leases, so one on
// file that it lacks has ended; a record with no session is never in that
// listing and stays. An answer that is not marked as filtered comes from a
// hub that predates the filter and holds every client's leases: the file
// alone is used. The peers are the hubs that did not answer the listing,
// whose leases it lacks. A key that may take leases and not list them has the
// file alone too.
func heldLeases(ctx context.Context, c *daemon.Client, o *daemonOpts, device string) ([]leaseRecord, silentHubs, error) {
	key := leaseKey(c, o)
	recs := o.usable(leasesFor(key))
	res, err := o.ownLeases(ctx, c, device)
	if err != nil {
		return nil, nil, err
	}
	if res == nil || !res.Mine {
		return recs, nil, nil
	}
	listed := map[string]bool{}
	for _, l := range res.Leases {
		listed[l.ID] = true
	}
	// A hub that is away lists nothing: its leases on file may be live.
	if len(res.Unreachable) == 0 {
		recs = slices.DeleteFunc(recs, func(r leaseRecord) bool { return r.HolderID != "" && r.HolderID == o.holderID() && !listed[r.ID] })
	}
	onFile := map[string]bool{}
	for i, r := range recs {
		onFile[r.ID] = true
		recs[i].listed = listed[r.ID]
	}
	for _, l := range res.Leases {
		if !onFile[l.ID] {
			recs = append(recs, leaseRecord{Hub: key, Device: l.Device, ID: l.ID, Holder: l.Holder, HolderID: l.HolderID, StartsAt: l.StartsAt, ExpiresAt: l.ExpiresAt, TTLSec: l.TTLSec, listed: true})
		}
	}
	return recs, res.Unreachable, nil
}

// ownLeases is the hub's listing of the caller's own leases, as OwnLeases
// asks for it, or nil for a key that may not list leases
// (testDevices.lease without testDevices.read). The command warns of that
// once, and does not ask again.
func (o *daemonOpts) ownLeases(ctx context.Context, c *daemon.Client, device string, without ...string) (*daemon.LeasesResult, error) {
	if o.noList {
		return nil, nil
	}
	res, err := c.OwnLeases(ctx, device, o.holder(), without...)
	if isCode(err, daemon.CodeForbidden) {
		o.noList = true
		common.Progress("warning: this key may not list leases: only the ones in %s are known, and another key's there cannot be told from its own", leasesPath())
		return nil, nil
	}
	return res, err
}

// silentHubs are the hubs that did not answer a listing of the caller's
// leases: it may hold more there.
type silentHubs []daemon.UnreachablePeer

// err is nil when every hub answered. Else it names the silent ones on
// stderr, as `device list` does, and is the command's error once the leases
// that were listed are done.
func (s silentHubs) err(did string, done []string) error {
	if len(s) == 0 {
		return nil
	}
	hubs := make([]string, len(s))
	for i, u := range s {
		fmt.Fprintf(os.Stderr, "unreachable: hub %s (%s)\n", u.Hub, u.Error)
		hubs[i] = u.Hub
	}
	return daemon.Errorf(daemon.CodePeerUnavailable, "hub %s did not answer: leases held there are not %s; retry", strings.Join(hubs, ", "), did).
		WithDetails(did, done, "unreachable", hubs)
}

// holds is whether the lease id is one of a silent hub's. The id names its hub
// when the lease's device does not: an emulator that is not running has none.
func (s silentHubs) holds(id string) bool {
	_, hub, _ := strings.Cut(id, "@")
	return slices.ContainsFunc(s, func(u daemon.UnreachablePeer) bool { return strings.EqualFold(u.Hub, hub) })
}

// passOver is recs without the ones of another holder session, or of another
// API key that shares this home, which `release --device` and `release --all`
// leave alone and add to refused. The hub is not left to refuse them: it lets
// a key with testDevices.manage end any lease, and `release --lease` is the way
// to ask for that. Another session's that the hub says has ended leaves the
// file. When the listing that tells whose a lease is fails, the leases it was
// to tell of are refused, and its error is the command's.
func (o *daemonOpts) passOver(ctx context.Context, c *daemon.Client, recs []leaseRecord, refused *leaseRefusals) []leaseRecord {
	unlisted, silent, err := o.unlisted(ctx, c, recs)
	var failed *daemon.Error
	if err != nil {
		failed = daemon.WrapErr(daemon.CodeInternal, err)
		refused.first = failed
	}
	var kept []leaseRecord
	for _, r := range recs {
		session := len(o.own([]leaseRecord{r})) == 0
		if !session && !unlisted[r.ID] {
			kept = append(kept, r)
			continue
		}
		if !session && failed != nil {
			refused.add(r, daemon.Errorf(failed.Code, "whose lease %s is cannot be told: %s", r.ID, failed.Message))
			continue
		}
		res, err := c.Lease(ctx, r.ID)
		ended := isCode(err, daemon.CodeLeaseExpired)
		switch {
		case session && ended:
			dropLease(r.Hub, r.ID)
		case session:
			refused.add(r, daemon.Forbidden("lease %s is held under holder %s", r.ID, r.HolderID).
				WithDetails("lease", r.ID, "holder", r.Holder, "holderId", r.HolderID))
		case ended:
			// Released already: whose it was no longer matters.
			kept = append(kept, r)
		case err != nil:
			refused.add(r, daemon.WrapErr(daemon.CodeInternal, err))
		case !daemon.PrincipalHolder(res.Lease.Holder):
			// Not a Mason node's: there the id is all it takes.
			kept = append(kept, r)
		case silent.holds(res.Lease.ID):
			refused.add(r, daemon.Errorf(daemon.CodePeerUnavailable, "whose lease %s is cannot be told: its hub did not answer; retry", r.ID).WithDetails("lease", r.ID))
		default:
			refused.add(r, daemon.Forbidden("lease %s is held by %s", r.ID, res.Lease.Holder).
				WithDetails("lease", r.ID, "holder", res.Lease.Holder))
		}
	}
	return kept
}

// unlisted are those of recs, by id, that a Mason node may hold for another
// API key: taken under no session, and not among the leases that the node
// lists as this key's under none. leases.json is every key's that uses this
// home. The hubs are those whose leases that listing lacks. Where no listing
// tells, every lease counts as this key's, as it did before there was one.
// With an error they are all the ones the listing was to tell of.
func (o *daemonOpts) unlisted(ctx context.Context, c *daemon.Client, recs []leaseRecord) (map[string]bool, silentHubs, error) {
	ids := map[string]bool{}
	for _, r := range recs {
		if !r.listed && r.HolderID == "" && (r.Holder == "" || daemon.PrincipalHolder(r.Holder)) {
			ids[r.ID] = true
		}
	}
	if len(ids) == 0 {
		return nil, nil, nil
	}
	res, err := o.ownLeases(ctx, c, "", holder.Header)
	switch {
	case err != nil:
		return ids, nil, err
	case res == nil:
		return nil, nil, nil
	case !res.Mine:
		common.Progress("warning: %s does not say whose a lease is, so another key's in %s cannot be told from this one's", targetLabel(o), leasesPath())
		return nil, nil, nil
	}
	for _, l := range res.Leases {
		delete(ids, l.ID)
	}
	return ids, res.Unreachable, nil
}

// allLeases is what `release --all` and `renew` with no flag act on: every
// lease of the holder session, or, under none, the file's alone, since
// other clients of the same key may hold the rest.
func allLeases(ctx context.Context, c *daemon.Client, o *daemonOpts) ([]leaseRecord, silentHubs, error) {
	if o.holderID() == "" {
		return leasesFor(leaseKey(c, o)), nil, nil
	}
	return heldLeases(ctx, c, o, "")
}

// recordLease records l for one hub, replacing the record of the same
// lease id; the device's reservations stay (a lease now and a reservation
// later). On a stable device, a new started grant supersedes the previous
// one. Emulator serials can move between AVDs while both grants are live.
func recordLease(hub string, l daemon.Lease) { recordLeaseTarget(hub, l, "") }

func recordLeaseTarget(hub string, l daemon.Lease, requested string) {
	writeLeaseRecord(hub, l, requested, true)
}

// A refresh addresses an existing grant by ID. A stale serial on another
// record is not evidence that its lease ended.
func refreshLease(hub string, l daemon.Lease) { writeLeaseRecord(hub, l, "", false) }

func writeLeaseRecord(hub string, l daemon.Lease, requested string, acquired bool) {
	update := leaseFileUpdate{Hub: hub, Lease: l, RequestedDevice: requested, ReplaceStarted: acquired}
	updateLeases(update.apply)
}

// The JavaScript library sends its mutation through the bundled client so
// both languages take the same platform lock before reading leases.json.
type leaseFileUpdate struct {
	Hub             string               `json:"hub"`
	Lease           daemon.Lease         `json:"lease"`
	Attach          *daemon.AttachConfig `json:"attach,omitempty"`
	RequestedDevice string               `json:"requestedDevice,omitempty"`
	ReplaceStarted  bool                 `json:"replaceStarted,omitempty"`
	// KeepAttach leaves an attach that is on file, and records Attach only
	// when there is none.
	KeepAttach bool   `json:"keepAttach,omitempty"`
	Drop       string `json:"drop,omitempty"`
}

// apply is recs after the update. It leaves in u.Attach the command's answer:
// the attach that was on file before and was kept, else none. Attach itself is
// never the answer: what is recorded of it has lost its init scripts' text,
// which the caller still has.
func (u *leaseFileUpdate) apply(recs []leaseRecord) []leaseRecord {
	attach := withoutScriptText(u.Attach)
	u.Attach = nil
	if u.Drop != "" {
		return slices.DeleteFunc(recs, func(r leaseRecord) bool { return r.Hub == u.Hub && r.ID == u.Drop })
	}
	l := u.Lease
	now := time.Now()
	started, _ := leaseRecord{StartsAt: l.StartsAt}.startedAt(now)
	rec := leaseRecord{Hub: u.Hub, Device: l.Device, ID: l.ID}
	out := recs[:0]
	found := false
	for _, r := range recs {
		if r.Hub == u.Hub && r.ID == l.ID {
			found = true
			rec = r
			// A restored emulator renewed while absent has no device. Its
			// window still updates; the saved target and aliases stay.
			if l.Device == "" {
				continue
			}
			if rec.OriginalDevice == "" && r.Device != l.Device {
				rec.OriginalDevice = r.Device
			}
			rec.Device = l.Device
			continue
		}
		if rs, _ := r.startedAt(now); u.ReplaceStarted && started && rs && r.Hub == u.Hub && r.Device == l.Device && !emulatorTarget(l.Device) {
			continue
		}
		out = append(out, r)
	}
	if !u.ReplaceStarted && !found {
		return out
	}
	if emulatorTarget(u.RequestedDevice) && u.RequestedDevice != l.Device && rec.RequestedDevice == "" {
		rec.RequestedDevice = u.RequestedDevice
	}
	if u.KeepAttach && rec.Attach != nil {
		u.Attach = rec.Attach
	} else if attach != nil {
		rec.Attach = attach
	}
	if l.Holder != "" {
		rec.Holder = l.Holder
	}
	if l.HolderID != "" {
		rec.HolderID = l.HolderID
	}
	if l.StartsAt != "" {
		rec.StartsAt = l.StartsAt
	}
	if l.ExpiresAt != "" {
		rec.ExpiresAt = l.ExpiresAt
	}
	if l.TTLSec != 0 {
		rec.TTLSec = l.TTLSec
	}
	return append(out, rec)
}

var leaseFileCommand = &cli.Command{
	Name:   "lease-file-update",
	Hidden: true,
	Action: func(c *cli.Context) error {
		var u leaseFileUpdate
		if err := json.NewDecoder(c.App.Reader).Decode(&u); err != nil {
			return err
		}
		// A refresh of an existing grant may omit the device; a new record may not.
		if u.Hub == "" || (u.Drop == "" && (u.Lease.ID == "" || (u.Lease.Device == "" && u.ReplaceStarted))) {
			return daemon.Errorf(daemon.CodeUsage, "a lease file update needs a hub and a lease")
		}
		if err := writeLockedLeases(u.apply); err != nil {
			return err
		}
		return json.NewEncoder(c.App.Writer).Encode(u.Attach)
	},
}

// dropLease removes the entry for lease id on one hub.
func dropLease(hub, id string) {
	update := leaseFileUpdate{Hub: hub, Drop: id}
	updateLeases(update.apply)
}

// leaseKey is the hub's address in leases.json.
func leaseKey(c *daemon.Client, o *daemonOpts) string {
	if o.remote() {
		return c.BaseURL()
	}
	return "unix:" + o.Name
}

// wireLeases makes c send the leases on file for its hub, and drop the
// ones the hub reports expired.
func wireLeases(c *daemon.Client, o *daemonOpts) {
	key := leaseKey(c, o)
	c.StoredLeases = func() []string {
		var ids []string
		for _, r := range o.usable(leasesFor(key)) {
			ids = append(ids, r.ID)
		}
		return ids
	}
	recs := o.usable(leasesFor(key))
	now := time.Now()
	for _, r := range recs {
		if cur := currentLease(recs, r.Device, now); cur != nil {
			c.SetLease(cur.Device, cur.ID)
		}
	}
	// Which of a device's leases has started is judged by this machine's
	// clock, which may be up to a minute off the hub's: at a lease's end
	// and the next one's start, a refused request goes once more with the
	// other.
	c.OtherLease = func(device, failed string) string {
		if alt := otherLeaseRecord(o, key, device, failed); alt != nil {
			return alt.ID
		}
		return ""
	}
	c.OnLeaseExpired = func(device, lease, hint string) {
		dropLease(key, lease)
		switch {
		case o.JSON:
		case hint != "":
			common.Progress("Lease %s on %s has ended, and the device is gone with it; take a new one with `%s`", lease, device, hint)
		default:
			common.Progress("Lease %s on %s has expired; take a new one with `%s --device %s`", lease, device, daemon.Cmd("lease"), device)
		}
	}
}

// Other windows are safe to try only when the device ID cannot be recycled.
func otherLeaseRecord(o *daemonOpts, hub, device, failed string) *leaseRecord {
	if emulatorTarget(device) {
		return nil
	}
	var rest []leaseRecord
	for _, r := range o.usable(leasesFor(hub)) {
		if r.ID != failed {
			rest = append(rest, r)
		}
	}
	return currentLease(rest, device, time.Now())
}

// isHub reports whether c talks to a hub, asking it (once) when neither
// its daemon.json nor a lease on file tells.
func isHub(ctx context.Context, c *daemon.Client, o *daemonOpts) (bool, error) {
	if c.Info == nil && len(leasesFor(leaseKey(c, o))) > 0 {
		return true, nil
	}
	if c.Info == nil {
		st, err := c.Status(ctx)
		if err != nil {
			return false, err
		}
		c.Info = &st.Daemon
	}
	return c.Info.Hub != "", nil
}

// defaultHolder names this client in a lease: user@host.
func defaultHolder() string {
	name := os.Getenv("USER")
	if u, err := user.Current(); err == nil && u.Username != "" {
		name = u.Username
	}
	host, _ := os.Hostname()
	host, _, _ = strings.Cut(host, ".")
	switch {
	case name != "" && host != "":
		return name + "@" + host
	case host != "":
		return host
	}
	return "maestro-d"
}

func (o *daemonOpts) holder() string {
	if o.lease.holder != "" {
		return o.lease.holder
	}
	return defaultHolder()
}

// lookupDevice normalizes a device id through GET /v1/devices/{id}: the id
// the daemon returns, with its record; an unlisted id (DEVICE_NOT_FOUND)
// is kept as given, with no record.
func lookupDevice(ctx context.Context, c *daemon.Client, id string) (string, *daemon.DeviceInfo, error) {
	info, err := c.Device(ctx, id)
	if err != nil {
		if de, ok := err.(*daemon.Error); ok && de.Code == daemon.CodeDeviceNotFound {
			return id, nil, nil
		}
		return id, nil, err
	}
	if info.ID != "" {
		id = info.ID
	}
	return id, info, nil
}

// resolveEmulatorTarget uses the grant taken for an explicit target even if
// its old serial now belongs to a different AVD.
func resolveEmulatorTarget(ctx context.Context, c *daemon.Client, o *daemonOpts, target string) (string, error) {
	if !o.remote() || !emulatorTarget(target) {
		return target, nil
	}
	rec, err := targetLeaseRecord(o, leaseKey(c, o), target)
	if err != nil || rec == nil {
		return target, err
	}
	held, err := resolveGrant(ctx, c, o, *rec)
	return held.Device, err
}

// heldLease makes c send the lease on file for device id, if this client
// holds one; it never takes a lease (with none, the hub answers
// LEASE_REQUIRED). A lease on file that has ended is still sent, so the
// hub answers LEASE_EXPIRED and the entry is dropped (wireLeases). It
// returns the normalized id and the device's record (nil when the daemon
// does not list it).
func heldLease(ctx context.Context, c *daemon.Client, o *daemonOpts, id string) (string, *daemon.DeviceInfo, error) {
	id, err := resolveEmulatorTarget(ctx, c, o, id)
	if err != nil {
		return id, nil, err
	}
	id, info, err := lookupDevice(ctx, c, id)
	if err != nil {
		return id, nil, err
	}
	if c.LeaseOf(id) == "" {
		if rec := currentLease(o.usable(leasesFor(leaseKey(c, o))), id, time.Now()); rec != nil {
			c.SetLease(id, rec.ID)
		}
	}
	return id, info, nil
}

func isCode(err error, code daemon.Code) bool {
	de, ok := err.(*daemon.Error)
	return ok && de.Code == code
}

// ---------------------------------------------------------------------------
// lease / release

// featureFlag is lease's and reserve's --feature: a browser that offers
// it (gpu, videoDecode, hevc); repeatable.
var featureFlag = dflag{Name: "feature", Kind: common.Slice,
	Usage: "Select a browser that offers this feature: gpu, videoDecode or hevc (repeatable); the least capable match is taken",
	Apply: func(o *daemonOpts, v string) error {
		if e := daemon.CheckFeatures("--feature", []string{v}); e != nil {
			return e
		}
		o.lease.sel.Features = append(o.lease.sel.Features, v)
		return nil
	}}

// maxLeaseWait is --wait's longest: a Mason master's own limit on
// select.waitSec.
const maxLeaseWait = 30 * time.Minute

// leaseWaitFlag is lease's --wait: how long a selector lease waits on a Mason
// master for a browser pool machine to offer a matching browser.
var leaseWaitFlag = dflag{Name: "wait", Kind: common.String,
	Usage: "Mason master: how long a browser lease waits for a pool machine to offer a matching browser, from 0 (do not wait) to 30m (the master's default 10m); a hub ignores it",
	Apply: func(o *daemonOpts, v string) error {
		sec, err := leaseWaitSeconds(v)
		if err != nil {
			return err
		}
		o.lease.wait = &sec
		return nil
	}}

// leaseWaitSeconds reads --wait: a duration (90s, 10m) or seconds, from 0
// to 30m, rounded to the second.
func leaseWaitSeconds(v string) (int, error) {
	v = strings.TrimSpace(v)
	var d time.Duration
	if n, err := strconv.Atoi(v); err == nil {
		// Checked before it is a duration, which a huge count would wrap.
		if n < 0 || n > int(maxLeaseWait/time.Second) {
			return 0, daemon.Errorf(daemon.CodeUsage, "--wait %q: from 0 to 30m", v)
		}
		d = time.Duration(n) * time.Second
	} else if d, err = time.ParseDuration(v); err != nil {
		return 0, daemon.Errorf(daemon.CodeUsage, "--wait %q: want a duration (90s, 10m) or seconds", v)
	}
	d = d.Round(time.Second)
	if d < 0 || d > maxLeaseWait {
		return 0, daemon.Errorf(daemon.CodeUsage, "--wait %q: from 0 to 30m", v)
	}
	return int(d / time.Second), nil
}

// holderFlag is lease's, renew's and release's --holder.
var holderFlag = common.StringFlag("holder", "Who holds the lease, as listings show it (default user@host)", nil,
	func(o *daemonOpts, v string) { o.lease.holder = v })

var leaseDescriptionFlag = common.StringFlag("description", "What the lease is for (up to 200 characters in listings)", nil,
	func(o *daemonOpts, v string) { o.lease.description = v })

var leaseFlags = common.FlagSet(daemonSelectFlags, daemonSpawnFlags[:1], common.One(deviceFlag), attachFlags, targetFlags, []dflag{
	common.StringFlag("kind", "Select a device of this kind: simulator, emulator, device", nil,
		func(o *daemonOpts, v string) { o.lease.sel.Kind = v }),
	common.StringFlag("name", "Select the device with this name (or id)", nil,
		func(o *daemonOpts, v string) { o.lease.sel.Name = v }),
	common.StringFlag("os", "Select an OS version, or a prefix of one (26 matches 26.5)", nil,
		func(o *daemonOpts, v string) { o.lease.sel.OSVersion = v }),
	common.StringFlag("hub", "Select a device on this hub", nil,
		func(o *daemonOpts, v string) { o.lease.sel.Hub = v }),
	featureFlag,
	common.BoolFlag("boot", "Let the selector pick a shut-down simulator or AVD, which the hub boots for the lease", nil,
		func(o *daemonOpts, v bool) { o.lease.sel.Boot = v }),
	common.StringFlag("location", "cloud: launch a cloud device for the lease, on the hub that holds the provider's credentials (--name is then the model)", nil,
		func(o *daemonOpts, v string) { o.lease.sel.Location = v }),
	common.StringFlag("provider", "Cloud: the provider (default devicefarm)", nil, func(o *daemonOpts, v string) { o.lease.sel.Provider = v }),
	common.StringFlag("os-min", "Select an OS version at least this", nil, func(o *daemonOpts, v string) { o.lease.sel.OSVersionMin = v }),
	common.StringFlag("os-max", "Select an OS version at most this, at its own precision (17 admits 17.5)", nil, func(o *daemonOpts, v string) { o.lease.sel.OSVersionMax = v }),
	common.StringFlag("idle-release", "Cloud: release the device (and end the lease) after this long without a request (default 10m, 60s–150m)", nil,
		func(o *daemonOpts, v string) { o.lease.idleRelease = v }),
	common.StringFlag("appium-version", "Cloud: Appium 2 or 3 (default 3 on iOS 27 and later, else 2)", nil,
		func(o *daemonOpts, v string) { o.lease.appiumVersion = v }),
	ttlFlag("The lease's window: a duration (8h, 90m) or seconds (default the hub's, 8h or the device's maximum); using the lease never extends it"),
	leaseWaitFlag,
	leaseDescriptionFlag,
	holderFlag,
	common.BoolFlag("forward", "Lease a device whose node can forward ports (require portForward), so the lease may carry `mason forward add`", nil,
		func(o *daemonOpts, v bool) { o.lease.forward = v }),
	{Name: "attach", Kind: common.Bool, Value: "true", Usage: "Attach the device once leased (default true; --no-attach only reserves it)",
		Apply: func(o *daemonOpts, v string) error {
			o.lease.noAttach = v == "false"
			return nil
		}},
})

var leaseCommand = &cli.Command{
	Name:      "lease",
	Usage:     "Lease a device on a hub, by id or by selector, and attach it",
	ArgsUsage: " ",
	Description: common.FlagHelp(`A hub lends each device to one client at a time, for a fixed window: --ttl
(default 8 hours, or the device's maximum when that is shorter; the hub
refuses a window over the maximum). The lease is recorded in leases.json
and sent with every later command; using it never extends it. Only
`+"`maestro-d renew`"+` does. At the end of the window the hub ends the lease and
detaches the device (a running step is interrupted). No command takes a
lease on its own: without one, the hub answers LEASE_REQUIRED. Given
--device while this client already holds a live lease on it, lease prints
that one; --json prints the lease id for REST.

Through a Mason master, a browser lease (--feature, or --platform web)
that finds no free matching browser waits while the master starts a
machine of a browser pool that offers one: up to --wait (default 10m;
--wait 0 answers at once), printing "Waiting: <reason>" on stderr as the
reason changes. --wait applies only to a selector lease.

  maestro-d lease --device <udid> --target-hub=hub.lan
  maestro-d lease --platform ios --kind simulator --ttl 2h --target-hub=hub.lan --json
  maestro-d lease --feature gpu --wait 15m --target-hub=hub.lan`, leaseFlags),
	SkipFlagParsing: true,
	Action:          withArgs(leaseFlags, runLease),
}

func runLease(ctx context.Context, o *daemonOpts, args []string) error {
	o.lease.sel.Platform = o.Attach.Platform
	if o.Device != "" && !o.lease.sel.WithoutPlatform().IsZero() {
		return daemon.Errorf(daemon.CodeUsage, "lease: give --device or a selector (--kind, --name, --os, --hub, --feature, --boot), not both")
	}
	if o.Device != "" && o.lease.wait != nil {
		return daemon.Errorf(daemon.CodeUsage, "--wait applies to a selector lease")
	}
	if o.Device == "" && o.lease.sel.IsZero() {
		return daemon.Errorf(daemon.CodeUsage, "lease: give --device ID, or a selector: --platform, --kind, --name, --os, --hub, --feature")
	}
	if o.Device == "" {
		if err := nodeSelector(o, &o.lease.sel); err != nil {
			return err
		}
		featuresAreWeb(&o.lease.sel)
	}
	c, err := connectDaemon(ctx, o, false)
	if err != nil {
		return err
	}
	if hub, err := isHub(ctx, c, o); err != nil {
		return err
	} else if !hub {
		return daemon.Errorf(daemon.CodeUsage, "%s is not a hub and has no leases (start one with `maestro-d hub start`)", targetLabel(o))
	}
	key := leaseKey(c, o)
	req := daemon.LeaseRequest{TTLSec: o.lease.ttl, Holder: o.holder(), Description: o.lease.description}
	if o.lease.forward {
		req.Require = []string{daemon.RequirePortForward}
	}
	if o.Device != "" {
		if emulatorTarget(o.Device) {
			held, err := targetLeaseRecord(o, key, o.Device)
			if err != nil {
				return err
			}
			if held != nil && startedRecord(*held) && len(o.own([]leaseRecord{*held})) != 0 {
				live, err := resolveGrant(ctx, c, o, *held)
				if err == nil {
					return printHeldLease(ctx, c, o, live)
				}
				if !isCode(err, daemon.CodeLeaseExpired) {
					return err
				}
			}
		}
		id, _, err := lookupDevice(ctx, c, o.Device)
		if err != nil {
			return err
		}
		// A reservation on file does not stand in for a lease: the hub
		// is asked, and refuses a window that reaches it.
		if rec := currentLease(o.own(leasesFor(key)), id, time.Now()); rec != nil && startedRecord(*rec) {
			if res, err := c.Lease(ctx, rec.ID); err == nil {
				refreshLease(key, res.Lease)
				return printHeldLease(ctx, c, o, res.Lease)
			} else if !isCode(err, daemon.CodeLeaseExpired) {
				return err
			}
			dropLease(key, rec.ID)
		}
		req.Device = id
	} else {
		sel := o.lease.sel
		sel.WaitSec = o.lease.wait
		req.Select = &sel
		if strings.EqualFold(sel.Location, daemon.LocationCloud) {
			spec, err := leaseCloudSpec(o)
			if err != nil {
				return err
			}
			req.Cloud = spec
		} else if o.lease.idleRelease != "" || o.lease.appiumVersion != "" {
			return daemon.Errorf(daemon.CodeUsage, "--idle-release and --appium-version apply only to a cloud lease (--location cloud)")
		}
	}
	// Without an app to upload first, the hub attaches in the lease request
	// itself, under the lease: no gap in which a short TTL can run out.
	if !o.lease.noAttach && o.Attach.AppFile == "" {
		cfg := o.Attach
		req.Attach = &cfg
	}
	res, err := acquireLease(ctx, c, req)
	if err != nil {
		return err
	}
	l := res.Lease
	recordLeaseTarget(key, l, o.Device)
	c.SetLease(l.Device, l.ID)
	if o.holderID() != "" && l.HolderID == "" {
		common.Progress("warning: lease %s was taken under no holder session: a Mason node on its way is from before them. It lasts its whole window, also when this agent dies", l.ID)
	}
	info := res.Device
	if !o.lease.noAttach && (info == nil || !info.Attached) {
		if info, err = ensureAttached(ctx, c, o, l.Device); err != nil {
			if _, rerr := c.ReleaseLease(ctx, l.ID); rerr == nil {
				dropLease(key, l.ID)
			}
			return err
		}
	}
	if !o.lease.noAttach && req.Attach != nil {
		rememberAttach(key, l.ID, o.Attach)
	}
	return printLease(o, l, info)
}

// leaseWaitNotFound is the code a Mason master's waits route answers for a
// request id with no waiter (src/node/testDevices.ts).
const leaseWaitNotFound daemon.Code = "NOT_FOUND"

// leaseWaitPoll is how often a selector lease asks the master what it
// waits on.
var leaseWaitPoll = 5 * time.Second

// acquireLease sends req under a request id of its own, kept across the
// client's retries, so a retry after a dropped connection joins the lease
// a Mason master already holds. For a selector lease, while the request
// is open, it asks the master every leaseWaitPoll what the lease waits on
// (GET /v1/leases/waits/{id}) and prints "Waiting: <reason>" on stderr
// when the reason changes. It stops asking at the answer, and at any
// refusal but NOT_FOUND or an unreachable daemon: a target that is not a
// master has no such route. A NOT_FOUND never stops it while the request
// is open: before any reason the master's first try is still running, and
// after one a retry under the same id may not have reached its new wait
// yet.
func acquireLease(ctx context.Context, c *daemon.Client, req daemon.LeaseRequest) (*daemon.LeaseResult, error) {
	id := uuid.New().String()
	if req.Select == nil {
		return c.AcquireLeaseKeyed(ctx, req, id)
	}
	pollCtx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		pollLeaseWait(pollCtx, c, id)
	}()
	res, err := c.AcquireLeaseKeyed(ctx, req, id)
	stop()
	<-done
	return res, err
}

// pollLeaseWait prints what the lease under request id waits on, as the
// reason changes, until ctx ends or the master no longer answers it.
func pollLeaseWait(ctx context.Context, c *daemon.Client, id string) {
	t := time.NewTicker(leaseWaitPoll)
	defer t.Stop()
	last := ""
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		w, err := c.LeaseWait(ctx, id)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			if isCode(err, daemon.CodeDaemonUnavailable) || isCode(err, daemon.CodePeerUnavailable) {
				continue
			}
			// NOT_FOUND: the lease has no waiter at this moment (the
			// master's first try is still running, or a retry under the
			// same id has not reached its wait yet). The request is still
			// open, so keep asking; acquireLease stops the polls when it
			// answers.
			if isCode(err, leaseWaitNotFound) {
				continue
			}
			return
		}
		if w.Reason != "" && w.Reason != last {
			last = w.Reason
			common.Progress("Waiting: %s", w.Reason)
		}
	}
}

// featuresAreWeb gives a --feature selector with no --platform platform
// web: only browsers carry features, and a hub from before them, which
// drops features, then answers not found rather than lease a phone.
func featuresAreWeb(sel *daemon.LeaseSelector) {
	if len(sel.Features) > 0 && sel.Platform == "" {
		sel.Platform = "web"
	}
}

// nodeSelector confines a lease's or reservation's selector to the node
// of --target <name>/<node>: sel.Hub becomes the node, so the entry's
// router picks only there. A --hub naming the same node is accepted; one
// naming another is a usage error, before any request.
func nodeSelector(o *daemonOpts, sel *daemon.LeaseSelector) error {
	if o.Remote == nil || o.Remote.Node == "" {
		return nil
	}
	if sel.Hub != "" && sel.Hub != o.Remote.Node {
		return daemon.Errorf(daemon.CodeUsage, "--hub %s and --target %s name different nodes", sel.Hub, o.Remote.Name)
	}
	sel.Hub = o.Remote.Node
	return nil
}

// leaseCloudSpec is a cloud lease's launch settings from the flags.
func leaseCloudSpec(o *daemonOpts) (*cloudprov.CloudSpec, error) {
	spec := &cloudprov.CloudSpec{AppiumVersion: o.lease.appiumVersion, AppID: o.Attach.AppID}
	if o.lease.idleRelease != "" {
		sec, err := durationSeconds(o.lease.idleRelease)
		if err != nil {
			return nil, daemon.Errorf(daemon.CodeUsage, "--idle-release %q: %v", o.lease.idleRelease, err)
		}
		spec.IdleReleaseSec = sec
	}
	return spec, nil
}

// startedRecord reports whether r's window has started.
func startedRecord(r leaseRecord) bool {
	started, _ := r.startedAt(time.Now())
	return started
}

// printHeldLease prints l, a lease this client already held, as the lease
// asked for. With --forward it must have been granted with it, which its
// node's forward routes tell: another cannot forward, and leasing again
// while it stands would change nothing.
func printHeldLease(ctx context.Context, c *daemon.Client, o *daemonOpts, l daemon.Lease) error {
	if o.lease.forward {
		_, err := c.Forwards(ctx, l.Device, l.ID)
		if isCode(err, daemon.CodeCapabilityUnavailable) {
			return daemon.Errorf(daemon.CodeCapabilityUnavailable, "you already hold lease %s on %s, taken without --forward: release it first, then lease again", l.ID, l.Device).
				WithDetails("device", l.Device, "lease", l.ID)
		}
		if err != nil {
			return err
		}
	}
	return printLease(o, l, nil)
}

func printLease(o *daemonOpts, l daemon.Lease, info *daemon.DeviceInfo) error {
	if o.JSON {
		common.PrintJSON(os.Stdout, daemon.LeaseResult{Envelope: daemon.Envelope{OK: true}, Lease: l, Device: info})
		return nil
	}
	if l.State == daemon.LeaseScheduled {
		fmt.Printf("%s reserved: lease %s, holder %s, from %s (in %s) until %s (window %s, max %s)\n", l.Device, l.ID, l.Holder,
			l.StartsAt, untilExpiry(l.StartsAt), l.ExpiresAt, secs(l.TTLSec), secs(l.MaxSec))
		return nil
	}
	fmt.Printf("%s leased: lease %s, holder %s, expires %s (%s; window %s, max %s)\n", l.Device, l.ID, l.Holder, l.ExpiresAt,
		untilExpiry(l.ExpiresAt), secs(l.TTLSec), secs(l.MaxSec))
	return nil
}

// secs renders a number of seconds as a duration: 8h0m0s.
func secs(n int) string {
	if n <= 0 {
		return "?"
	}
	return (time.Duration(n) * time.Second).String()
}

// ttlFlag is --ttl: a lease window as a duration or seconds.
func ttlFlag(usage string) dflag {
	return dflag{Name: "ttl", Kind: common.String, Usage: usage, Apply: func(o *daemonOpts, v string) error {
		d, err := common.ParseLeaseDuration("ttl", v)
		if err != nil {
			return err
		}
		o.lease.ttl = int(d / time.Second)
		return nil
	}}
}

var renewFlags = common.FlagSet(daemonSelectFlags, common.One(deviceFlag), targetFlags, []dflag{
	ttlFlag("The new window from now: a duration (8h, 90m) or seconds (default the lease's own)"),
	common.StringFlag("lease", "Renew this one lease, by id", nil, func(o *daemonOpts, v string) { o.lease.id = v }),
	holderFlag,
})

var renewCommand = &cli.Command{
	Name:      "renew",
	Usage:     "Renew this client's lease on a device (or every lease it holds on the hub): its window starts again now",
	ArgsUsage: " ",
	Description: common.FlagHelp(`A lease's window is fixed: using the device never extends it. renew sets
its end to now plus --ttl (default the lease's own window); a window over
the device's maximum is refused. --device renews this client's lease on
that device, whichever process or home took it: a hub is asked for the
leases of this --holder, a Mason node for the API key's under this holder
session, or under none when there is none, whatever --holder says.
--lease renews that one lease. With neither it renews every lease this
client holds on the hub: under a holder session (`+"`mason session start`"+`)
all of the session's and the ones in this home's leases.json that were
taken under none, else the ones in leases.json. There, a lease that has
ended or is another holder's is reported and passed over.

  maestro-d renew --device <udid> --target-hub=hub.lan
  maestro-d renew --lease <lease id> --target-hub=hub.lan
  maestro-d renew --device <udid> --ttl 30m --target-hub=hub.lan`, renewFlags),
	SkipFlagParsing: true,
	Action:          withArgs(renewFlags, runRenew),
}

func runRenew(ctx context.Context, o *daemonOpts, args []string) error {
	if o.Device != "" && o.lease.id != "" {
		return daemon.Errorf(daemon.CodeUsage, "renew: give one of --device ID or --lease ID")
	}
	var c *daemon.Client
	var err error
	if o.remote() {
		c, err = connectTarget(o)
	} else if c, err = daemon.Dial(o.Name); err == nil && c == nil {
		return daemon.Errorf(daemon.CodeDaemonUnavailable, "daemon %q is not running; it has no leases", o.Name)
	}
	if err != nil {
		return err
	}
	key := leaseKey(c, o)
	one := o.Device != "" || o.lease.id != ""
	var recs []leaseRecord
	var silent silentHubs
	switch {
	case o.lease.id != "":
		recs = []leaseRecord{{Hub: key, ID: o.lease.id}}
	case o.Device != "":
		matches, away, err := leaseRecordsForTarget(ctx, c, o, o.Device)
		if err != nil {
			return err
		}
		rec := currentLease(matches, "", time.Now())
		if rec == nil {
			if err := away.err("renewed", []string{}); err != nil {
				return err
			}
			return daemon.Errorf(daemon.CodeLeaseRequired, "%s holds no lease on %s on %s; take one with `%s --device %s`",
				o.holder(), o.Device, targetLabel(o), daemon.Cmd("lease"), o.Device).WithDetails("hint", daemon.Cmd("lease")+" --device "+o.Device)
		}
		recs = append(recs, *rec)
	default:
		held, away, err := allLeases(ctx, c, o)
		if err != nil {
			return err
		}
		silent = away
		// Reservations that have not started are not renewed.
		for _, r := range held {
			if startedRecord(r) {
				recs = append(recs, r)
			}
		}
		if len(recs) == 0 && len(silent) == 0 {
			return daemon.Errorf(daemon.CodeLeaseRequired, "no lease on file for %s; take one with `%s --device ID`", targetLabel(o), daemon.Cmd("lease"))
		}
	}
	renewed := []daemon.Lease{}
	var ended error
	var refused leaseRefusals
	for _, r := range recs {
		res, err := c.RenewLease(ctx, r.ID, o.lease.ttl)
		if err != nil {
			if isCode(err, daemon.CodeLeaseExpired) {
				dropLease(key, r.ID)
			}
			if one {
				return err
			}
			// Of several, one that has ended (a later lease on its device
			// followed it), one the hub says has not started (this machine's
			// clock may be ahead of the hub's) and one that is another
			// holder's are passed over, and the rest are renewed. Nothing
			// renewed, or another holder's among them, is the error.
			de, _ := err.(*daemon.Error)
			switch {
			case isCode(err, daemon.CodeForbidden):
				refused.add(r, de)
			case isCode(err, daemon.CodeLeaseExpired):
				common.Progress("%s not renewed: lease %s has ended", r.Device, r.ID)
				ended = err
			case de != nil && de.Code == daemon.CodeUsage && de.Details["startsAt"] != nil:
				ended = err
			default:
				return err
			}
			continue
		}
		refreshLease(key, res.Lease)
		renewed = append(renewed, res.Lease)
		if !o.JSON {
			l := res.Lease
			fmt.Printf("%s renewed: lease %s, expires %s (%s)\n", l.Device, l.ID, l.ExpiresAt, untilExpiry(l.ExpiresAt))
		}
	}
	unheard := silent.err("renewed", leaseIDs(renewed))
	if err := refused.err("renewed", leaseIDs(renewed)); err != nil {
		return err
	}
	if unheard != nil {
		return unheard
	}
	if len(renewed) == 0 && ended != nil {
		return ended
	}
	if o.JSON {
		if one {
			common.PrintJSON(os.Stdout, daemon.LeaseResult{Envelope: daemon.Envelope{OK: true}, Lease: renewed[0]})
		} else {
			common.PrintJSON(os.Stdout, daemon.LeasesResult{Envelope: daemon.Envelope{OK: true}, Leases: renewed})
		}
	}
	return nil
}

// leaseRefusals are the leases a command over several was refused as
// another holder's: each is reported on its own line and passed over, and
// the command ends with the first one's error once the rest are done.
type leaseRefusals struct {
	first *daemon.Error
	ids   []string
}

func (f *leaseRefusals) add(r leaseRecord, err *daemon.Error) {
	common.Progress("%s skipped: %s", r.Device, err.Message)
	f.ids = append(f.ids, r.ID)
	if f.first == nil {
		f.first = err
	}
}

// err is nil when nothing was refused, else the first refusal, its details
// naming the leases that were done and the ones that were not.
func (f *leaseRefusals) err(did string, done []string) error {
	if f.first == nil {
		return nil
	}
	return f.first.WithDetails(did, done, "skipped", f.ids)
}

func leaseIDs(leases []daemon.Lease) []string {
	ids := make([]string, len(leases))
	for i, l := range leases {
		ids[i] = l.ID
	}
	return ids
}

// untilExpiry is the time left on a lease, for listings: "9m58s", or
// "expired".
func untilExpiry(expiresAt string) string {
	t, err := time.Parse(time.RFC3339, expiresAt)
	if err != nil {
		return "?"
	}
	d := time.Until(t).Round(time.Second)
	if d <= 0 {
		return "expired"
	}
	return d.String()
}

var releaseFlags = common.FlagSet(daemonSelectFlags, common.One(deviceFlag), targetFlags, []dflag{
	common.BoolFlag("all", "Release every lease this client holds on the hub", nil, func(o *daemonOpts, v bool) { o.lease.all = v }),
	common.StringFlag("lease", "Release this one lease, by id (a reservation is cancelled)", nil, func(o *daemonOpts, v string) { o.lease.id = v }),
	holderFlag,
})

var releaseCommand = &cli.Command{
	Name:      "release",
	Usage:     "End this client's leases on a device (or one lease, or --all): the hub detaches it",
	ArgsUsage: " ",
	Description: common.FlagHelp(`--device releases every lease this client holds on that device, its
reservations included, whichever process or home took it: a hub is asked
for the leases of this --holder, a Mason node for the API key's under this
holder session, or under none when there is none, whatever --holder says.
So under no session it also ends one that another job of the key took under
none. --lease releases that one lease (a reservation is cancelled, and
nothing is detached). --all releases every lease this client holds on the
hub: under a holder session (`+"`mason session start`"+`) all of the
session's and the ones in this home's leases.json that were taken under
none, else the ones in leases.json. With --device or --all, a lease that is
another holder's, or another API key's that uses this home, is reported and
passed over, also with a key that may end it (testDevices.manage): --lease
does that. Against a daemon that has no leases (not a hub), release does
nothing and succeeds.

  maestro-d release --device <udid> --target-hub=hub.lan
  maestro-d release --lease <lease id> --target-hub=hub.lan
  maestro-d release --all --target-hub=hub.lan`, releaseFlags),
	SkipFlagParsing: true,
	Action:          withArgs(releaseFlags, runRelease),
}

func runRelease(ctx context.Context, o *daemonOpts, args []string) error {
	switch n := btoi(o.Device != "") + btoi(o.lease.all) + btoi(o.lease.id != ""); {
	case n == 0:
		return daemon.Errorf(daemon.CodeUsage, "release: give --device ID, --lease ID or --all")
	case n > 1:
		return daemon.Errorf(daemon.CodeUsage, "release: give one of --device ID, --lease ID or --all")
	}
	released := []string{}
	done := func(note string) error {
		if o.JSON {
			common.PrintJSON(os.Stdout, map[string]any{"ok": true, "exitCode": 0, "released": released})
		} else if note != "" {
			fmt.Println(note)
		}
		return nil
	}
	var c *daemon.Client
	var err error
	if o.remote() {
		c, err = connectTarget(o)
	} else if c, err = daemon.Dial(o.Name); err == nil && c == nil {
		return done(fmt.Sprintf("daemon %q is not running; nothing to release", o.Name))
	}
	if err != nil {
		return err
	}
	if hub, err := isHub(ctx, c, o); err != nil {
		return err
	} else if !hub {
		return done(fmt.Sprintf("%s has no leases; nothing to release", targetLabel(o)))
	}
	key := leaseKey(c, o)
	var recs []leaseRecord
	var silent silentHubs
	switch {
	case o.lease.all:
		if recs, silent, err = allLeases(ctx, c, o); err != nil {
			return err
		}
	case o.lease.id != "":
		for _, r := range leasesFor(key) {
			if r.ID == o.lease.id {
				recs = []leaseRecord{r}
			}
		}
		if len(recs) == 0 {
			// Not on file (another client's, or a typo): the hub says which
			// device it holds and whether it has started, or that it has no
			// such lease, which is then the error.
			res, err := c.Lease(ctx, o.lease.id)
			if isCode(err, daemon.CodeLeaseExpired) {
				return daemon.Errorf(daemon.CodeLeaseExpired, "no lease %s on %s", o.lease.id, targetLabel(o)).WithDetails("lease", o.lease.id)
			}
			if err != nil {
				return err
			}
			l := res.Lease
			recs = []leaseRecord{{Hub: key, ID: l.ID, Device: l.Device, StartsAt: l.StartsAt, ExpiresAt: l.ExpiresAt}}
		}
	default:
		recs, silent, err = leaseRecordsForTarget(ctx, c, o, o.Device)
		if err != nil {
			return err
		}
	}
	var refused leaseRefusals
	if o.lease.id == "" {
		recs = o.passOver(ctx, c, recs, &refused)
	}
	if len(recs) == 0 && len(silent) == 0 && refused.first == nil {
		return done("No lease on file to release.")
	}
	minutes := map[string]*cloudprov.DeviceMinutes{}
	for _, r := range recs {
		res, err := c.ReleaseLease(ctx, r.ID)
		if o.lease.id == "" && isCode(err, daemon.CodeForbidden) {
			refused.add(r, err.(*daemon.Error))
			continue
		}
		if err != nil && !isCode(err, daemon.CodeLeaseExpired) {
			return err
		}
		dropLease(key, r.ID)
		released = append(released, r.ID)
		note := ""
		if res != nil && res.DeviceMinutes != nil {
			minutes[r.ID] = res.DeviceMinutes
			note = minutesNote(res.DeviceMinutes)
		} else if err == nil && strings.HasPrefix(r.Device, "df-") {
			note = " (minutes in the device.released event)"
		}
		if !o.JSON {
			how := "released"
			if !startedRecord(r) {
				how = "reservation cancelled"
			}
			fmt.Printf("%s %s (lease %s)%s\n", r.Device, how, r.ID, note)
		}
	}
	unheard := silent.err("released", released)
	if err := refused.err("released", released); err != nil {
		return err
	}
	if unheard != nil {
		return unheard
	}
	if o.JSON && len(minutes) > 0 {
		common.PrintJSON(os.Stdout, map[string]any{"ok": true, "exitCode": 0, "released": released, "deviceMinutes": minutes})
		return nil
	}
	return done("")
}
