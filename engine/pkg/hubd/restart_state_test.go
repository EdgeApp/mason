package hubd

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

// The phones as they are while they work, and as they are listed when not.
var (
	factsIPhone = daemon.DeviceInfo{ID: "IPHONE-1", Platform: "ios", Kind: "device", Name: "Lab iPhone", Model: "iPhone15,5", OSVersion: "26.6", State: "connected", Ready: true}
	factsPixel  = daemon.DeviceInfo{ID: "PIXEL-1", Platform: "android", Kind: "device", Name: "Lab Pixel", Model: "Pixel 8", OSVersion: "17", State: "device", Ready: true}
)

func faulty(d daemon.DeviceInfo, state string, fault phonestate.Fault) daemon.DeviceInfo {
	return daemon.DeviceInfo{ID: d.ID, Platform: d.Platform, Kind: d.Kind, State: state, Fault: fault}
}

// listsPhones makes phones all the hub's phones, and lists them.
func (e *prepEnv) listsPhones(phones ...daemon.DeviceInfo) {
	e.t.Helper()
	e.mu.Lock()
	e.phones = phones
	e.mu.Unlock()
	e.listAll()
}

// rereadFacts has the hub read restarts.json, as an engine that starts does.
func (e *prepEnv) rereadFacts() {
	e.s.restarts = newRestartFacts(restartsPath(e.s.cfg.Name))
}

// savedFacts reads the hub's restarts.json.
func (e *prepEnv) savedFacts() map[string]phoneFacts {
	e.t.Helper()
	data, err := os.ReadFile(restartsPath(e.s.cfg.Name))
	if err != nil {
		e.t.Fatal(err)
	}
	var file restartsFile
	if err := json.Unmarshal(data, &file); err != nil || file.Version != 1 {
		e.t.Fatalf("restarts.json: %v: %s", err, data)
	}
	return file.Phones
}

func wantIdentity(t *testing.T, when string, got, want daemon.DeviceInfo) {
	t.Helper()
	if got.Name != want.Name || got.Model != want.Model || got.OSVersion != want.OSVersion {
		t.Errorf("%s: %s listed as %q %q %q, want %q %q %q", when, got.ID, got.Name, got.Model, got.OSVersion, want.Name, want.Model, want.OSVersion)
	}
}

// A phone that stops answering keeps its name, model and OS version, also over
// an engine restart, and its state and fault say why it is not ready. A good
// read replaces them.
func TestRestartFacts_NameOutlivesAFault(t *testing.T) {
	env := newPrepEnv(t)
	env.listsPhones(factsIPhone, factsPixel)
	if info, err := os.Stat(restartsPath(env.s.cfg.Name)); err != nil || info.Mode().Perm() != 0o600 || filepath.Dir(restartsPath(env.s.cfg.Name)) != filepath.Dir(env.s.prep.preparedPath()) {
		t.Fatalf("restarts.json %v %v", info, err)
	}
	for _, listed := range [][2]daemon.DeviceInfo{
		{faulty(factsIPhone, "connected (not answering: error code:3)", phonestate.FaultUnreachable), faulty(factsPixel, "offline", phonestate.FaultUnreachable)},
		{faulty(factsIPhone, "connected (not paired)", phonestate.FaultUntrusted), faulty(factsPixel, "unauthorized", phonestate.FaultUntrusted)},
		{faulty(factsIPhone, "connected (EOF)", phonestate.FaultOther), faulty(factsPixel, "recovery", phonestate.FaultOther)},
	} {
		for _, when := range []string{"listed", "after an engine restart"} {
			if when != "listed" {
				env.rereadFacts()
			}
			env.listsPhones(listed[0], listed[1])
			for i, was := range []daemon.DeviceInfo{factsIPhone, factsPixel} {
				d := env.device(was.ID)
				wantIdentity(t, when, d, was)
				if d.Ready || d.Available || d.State != listed[i].State || d.Fault != listed[i].Fault {
					t.Errorf("%s: %+v, want the state and fault of %+v", when, d, listed[i])
				}
			}
		}
	}
	renamed := factsPixel
	renamed.Name, renamed.OSVersion = "Bench Pixel", "18"
	env.listsPhones(factsIPhone, renamed)
	if d := env.device(renamed.ID); d.Fault != "" || !d.Ready {
		t.Errorf("working again: %+v", d)
	}
	env.listsPhones(factsIPhone, faulty(factsPixel, "offline", phonestate.FaultUnreachable))
	wantIdentity(t, "after a good read", env.device(renamed.ID), renamed)
}

// A phone never seen working has no name to show, and one that is ready with
// no properties read does not lose those it had.
func TestRestartFacts_OnlyWhatWasSeen(t *testing.T) {
	env := newPrepEnv(t)
	off := faulty(factsPixel, "offline", phonestate.FaultUnreachable)
	env.listsPhones(off)
	wantIdentity(t, "never seen", env.device(off.ID), daemon.DeviceInfo{})
	if _, err := os.Stat(restartsPath(env.s.cfg.Name)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("nothing is known, and restarts.json is there: %v", err)
	}
	env.listsPhones(factsPixel)
	blank := factsPixel
	blank.Name, blank.Model, blank.OSVersion = "", "", ""
	env.listsPhones(blank)
	env.listsPhones(off)
	wantIdentity(t, "after a failed read", env.device(off.ID), factsPixel)
	if got := env.savedFacts(); len(got) != 1 {
		t.Errorf("saved %+v, want the phone alone: no simulator, emulator, TV or mock", got)
	}
}

// Listings that say the same again write nothing.
func TestRestartFacts_WritesOnlyAChange(t *testing.T) {
	env := newPrepEnv(t)
	var writes atomic.Int32
	env.s.restarts.write = func(path string, data []byte) error {
		writes.Add(1)
		return writePrepared(path, data)
	}
	for range 100 {
		env.s.prep.observe([]daemon.DeviceInfo{factsIPhone, factsPixel}, true)
		env.settled()
	}
	if n := writes.Load(); n != 1 {
		t.Errorf("a hundred identical listings: %d writes, want 1", n)
	}
	for range 100 {
		env.s.prep.observe([]daemon.DeviceInfo{factsPixel}, true)
		env.settled()
	}
	if n := writes.Load(); n != 2 {
		t.Errorf("then a hundred without the iPhone: %d writes, want 2", n)
	}
	env.rereadFacts()
	env.s.restarts.write = func(string, []byte) error { writes.Add(1); return nil }
	env.s.prep.observe([]daemon.DeviceInfo{factsPixel}, true)
	env.settled()
	if n := writes.Load(); n != 2 {
		t.Errorf("the same after an engine restart: %d writes, want 2", n)
	}
}

// A write that fails is tried again at the next listing.
func TestRestartFacts_FailedWriteIsTriedAgain(t *testing.T) {
	env := newPrepEnv(t)
	tries := 0
	env.s.restarts.write = func(path string, data []byte) error {
		if tries++; tries < 3 {
			return errors.New("no space left on device")
		}
		return writePrepared(path, data)
	}
	for range 5 {
		env.s.prep.observe([]daemon.DeviceInfo{factsPixel}, true)
		env.settled()
	}
	if tries != 3 || env.savedFacts()[factsPixel.ID].Name != factsPixel.Name {
		t.Errorf("%d tries, saved %+v", tries, env.savedFacts())
	}
}

// A phone is forgotten 90 days after it left the listings, and not while
// config.json lists it. A listing of one platform tells nothing of the others.
func TestRestartFacts_ForgottenAfter90Days(t *testing.T) {
	env := newPrepEnv(t)
	guest := factsPixel
	guest.ID, guest.Name = "GUEST-1", "Guest Pixel"
	known := func() string {
		var ids []string
		for id := range env.savedFacts() {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		return strings.Join(ids, ",")
	}
	all := []daemon.DeviceInfo{factsIPhone, factsPixel, guest}
	env.s.prep.observe(all, true)
	env.s.prep.observe([]daemon.DeviceInfo{factsIPhone}, false)
	env.settled()
	if got := env.savedFacts()[guest.ID]; !got.GoneSince.IsZero() {
		t.Errorf("a partial listing: %+v", got)
	}
	left := env.clock.now()
	env.s.prep.observe([]daemon.DeviceInfo{factsIPhone}, true)
	env.settled()
	env.clock.advance(restartsKeepFor - time.Second)
	env.rereadFacts()
	env.s.prep.observe([]daemon.DeviceInfo{factsIPhone}, true)
	env.settled()
	if got := env.savedFacts()[guest.ID]; known() != "GUEST-1,IPHONE-1,PIXEL-1" || !got.GoneSince.Equal(left) {
		t.Errorf("a second before 90 days: %s, %+v, want gone since %v", known(), got, left)
	}
	env.clock.advance(time.Second)
	env.s.prep.observe([]daemon.DeviceInfo{factsIPhone}, true)
	env.settled()
	if got := known(); got != "IPHONE-1,PIXEL-1" {
		t.Errorf("after 90 days: %s, want the listed and the configured phone", got)
	}
	// Listed again in time, a phone starts over.
	env.s.prep.observe([]daemon.DeviceInfo{factsIPhone, faulty(factsPixel, "offline", phonestate.FaultUnreachable)}, true)
	env.settled()
	if got := env.savedFacts()[factsPixel.ID]; !got.GoneSince.IsZero() || got.Name != factsPixel.Name {
		t.Errorf("back: %+v", got)
	}
}

// A file that cannot be read is set aside, and the phones are learnt again.
func TestRestartFacts_UnreadableFile(t *testing.T) {
	env := newPrepEnv(t)
	path := restartsPath(env.s.cfg.Name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{"", "{", `{"phones": []}`, `{"version": 1, "phones": null}`} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(path + ".unreadable")
		env.rereadFacts()
		aside, err := os.ReadFile(path + ".unreadable")
		if valid := strings.Contains(body, "null"); valid != (err != nil) || !valid && string(aside) != body {
			t.Errorf("%q: set aside %q %v", body, aside, err)
		}
		env.listsPhones(factsPixel)
		env.listsPhones(faulty(factsPixel, "offline", phonestate.FaultUnreachable))
		wantIdentity(t, fmt.Sprintf("after %q", body), env.device(factsPixel.ID), factsPixel)
	}
	// One that cannot be set aside either is no reason not to start.
	blocked := filepath.Join(t.TempDir(), "restarts.json")
	for _, dir := range []string{blocked, filepath.Join(blocked+".unreadable", "full")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if f := newRestartFacts(blocked); len(f.phones) != 0 {
		t.Errorf("read %+v from a directory", f.phones)
	}
}

// The file is whole whenever it is read, and listings and annotations go on
// while it is written.
func TestRestartFacts_WrittenWhileRead(t *testing.T) {
	path := filepath.Join(t.TempDir(), "restarts.json")
	f := newRestartFacts(path)
	note := func(i int) {
		d := factsPixel
		d.Name = fmt.Sprintf("Pixel %d", i)
		if f.note([]daemon.DeviceInfo{d}, true, nil, time.Now()) {
			f.save()
		}
	}
	note(0)
	var wg sync.WaitGroup
	for w := range 4 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for i := range 25 {
				note(w*100 + i)
			}
		}()
		go func() {
			defer wg.Done()
			for range 50 {
				if read := newRestartFacts(path); !strings.HasPrefix(read.phones[factsPixel.ID].Name, "Pixel ") {
					t.Errorf("read %+v", read.phones)
				}
				d := faulty(factsPixel, "offline", phonestate.FaultUnreachable)
				if f.of(d.ID).fill(&d); !strings.HasPrefix(d.Name, "Pixel ") {
					t.Errorf("listed as %+v", d)
				}
			}
		}()
	}
	wg.Wait()
	if saved := newRestartFacts(path); saved.phones[factsPixel.ID] != f.phones[factsPixel.ID] {
		t.Errorf("saved %+v, known %+v", saved.phones, f.phones)
	}
}
