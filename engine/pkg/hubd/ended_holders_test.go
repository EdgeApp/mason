package hubd

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// endHolders is masond's POST /v1/holders/ended on h.
func endHolders(h http.Handler, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/v1/holders/ended", strings.NewReader(body)))
	return w
}

func ended(sub string, ids ...string) string {
	return fmt.Sprintf(`{"holder":%q,"holderIds":["%s"]}`, sub, strings.Join(ids, `","`))
}

// Nothing is leased under a session that has ended, by id or by a selector
// that would boot, even after the hub restarts. What the session holds, the
// key's other sessions and another key are as before.
func TestEndedHolders_LeaseNothing(t *testing.T) {
	env := frontHubEnv(t)
	ctx := t.Context()
	a := env.under("key:7", holderA)
	held := env.lease(a, daemon.LeaseRequest{Device: "mock-1"}).Lease
	if w := endHolders(env.s.Handler(), ended("key:7", holderA)); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	refused := func(req daemon.LeaseRequest) {
		t.Helper()
		_, err := env.under("key:7", holderA).AcquireLease(ctx, req)
		if de := wantErrCode(t, err, daemon.CodeHolderEnded); de.Details["holderId"] != holderA || !strings.Contains(de.Message, holderA+" has ended") {
			t.Fatalf("%q %v", de.Message, de.Details)
		}
	}
	refused(daemon.LeaseRequest{Device: "mock-2"})
	refused(daemon.LeaseRequest{Select: &daemon.LeaseSelector{Name: "Spare Phone", Boot: true}})
	if len(env.booted) != 0 {
		t.Fatalf("booted %v", env.booted)
	}

	// Its own lease is still its to read, renew and release.
	if l, err := a.Leases(ctx); err != nil || len(l) != 1 || l[0].ID != held.ID {
		t.Fatal(l, err)
	}
	if _, err := a.RenewLease(ctx, held.ID, 60); err != nil {
		t.Fatal(err)
	}
	if _, err := a.ReleaseLease(ctx, held.ID); err != nil {
		t.Fatal(err)
	}
	// The rest of the key, and another key, are not that session.
	for name, c := range map[string]*daemon.Client{
		"another session": env.under("key:7", holderB), "no session": env.front("key:7", permsUse), "another key": env.under("key:8", holderA),
	} {
		res, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-2"})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if _, err := c.ReleaseLease(ctx, res.Lease.ID); err != nil {
			t.Fatal(err)
		}
	}

	env = restartEnded(t, env)
	refused(daemon.LeaseRequest{Device: "mock-2"})
}

// A session that ends while its lease is on its way is refused by the grant
// itself: masond lists the hub's leases once, after it named the session.
func TestEndedHolders_GrantChecksAgain(t *testing.T) {
	env := frontHubEnv(t)
	if w := endHolders(env.s.Handler(), ended("key:7", holderA)); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	e, err := env.s.leases.grant("mock-1", "", leaseOwner{"key:7", holderA}, time.Time{}, time.Minute, time.Hour, false)
	if e != nil || err == nil || err.Code != daemon.CodeHolderEnded {
		t.Fatalf("%+v %v", e, err)
	}
}

func TestEndedHolders_RouteAndLimit(t *testing.T) {
	env := frontHubEnv(t)
	h := env.s.Handler()
	for _, body := range []string{"{", ended("", holderA), ended("key:7", "hs_no")} {
		if w := endHolders(h, body); w.Code != 400 {
			t.Errorf("%s: %d %s", body, w.Code, w.Body)
		}
	}
	if w := endHolders(env.signed("key:7", permsManage), ended("key:7", holderA)); w.Code != 403 {
		t.Errorf("the front socket: %d %s", w.Code, w.Body)
	}
	// Not on disk, masond is told so and names them again; the file is then
	// written whole, as a failed line may be half there.
	write := env.s.endedLog.append
	env.s.endedLog.append = func(path string, line []byte) error {
		_ = write(path, line[:len(line)/2])
		return errors.New("disk full")
	}
	if w := endHolders(h, ended("key:7", holderB)); w.Code != 500 {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if err := env.s.leases.endedRefusal(leaseOwner{"key:7", holderB}); err == nil {
		t.Error("granted though named")
	}
	env.s.endedLog.append = write
	for range 2 { // named again once saved, nothing is written
		if w := endHolders(h, ended("key:7", holderB, holderB)); w.Code != 200 {
			t.Errorf("%d %s", w.Code, w.Body)
		}
	}
	if got := endedLines(t, env); len(got) != 1 || !slices.Equal(got[0].HolderIDs, []string{holderB}) {
		t.Errorf("file %+v", got)
	}
}

func endedID(n int) string { return fmt.Sprintf("hs_%026d", n) }

func endedIDs(from, to int) []string {
	var ids []string
	for n := from; n < to; n++ {
		ids = append(ids, endedID(n))
	}
	return ids
}

func endedLines(t *testing.T, env *hubEnv) (lines []endedLine) {
	t.Helper()
	for line := range strings.Lines(string(mustRead(t, endedHoldersPath(env.s.cfg.Name)))) {
		var e endedLine
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			t.Fatalf("%q: %v", line, err)
		}
		lines = append(lines, e)
	}
	return lines
}

// restartEnded is a hub started on the ended sessions env's left.
func restartEnded(t *testing.T, env *hubEnv) *hubEnv {
	t.Helper()
	data := mustRead(t, endedHoldersPath(env.s.cfg.Name))
	now := env.s.leases.now()
	next := frontHubEnv(t)
	path := endedHoldersPath(next.s.cfg.Name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	next.s.leases.now = func() time.Time { return now }
	if err := next.s.loadLeases(); err != nil {
		t.Fatal(err)
	}
	return next
}

// A busy key's many later sessions push none out before the longest lease
// window has passed, and none is kept much longer.
func TestEndedHolders_KeptByAge(t *testing.T) {
	env := frontHubEnv(t)
	now := time.Now()
	env.s.leases.now = func() time.Time { return now }
	refused := func(n int) bool {
		return env.s.leases.endedRefusal(leaseOwner{"key:7", endedID(n)}) != nil
	}
	if err := env.s.endHolders("key:7", endedIDs(0, 1)); err != nil {
		t.Fatal(err)
	}
	now = now.Add(7 * 24 * time.Hour)
	if err := env.s.endHolders("key:8", endedIDs(1, 5000)); err != nil {
		t.Fatal(err)
	}
	if !refused(0) {
		t.Fatal("pushed out within the longest lease")
	}
	env = restartEnded(t, env)
	if !refused(0) {
		t.Fatal("forgotten at a restart")
	}
	// Past its time it is refused no more, and the next restart drops it.
	now = now.Add(2 * time.Hour)
	env.s.leases.now = func() time.Time { return now }
	if refused(0) {
		t.Fatal("still refused")
	}
	env = restartEnded(t, env)
	if got := env.s.leases.ended; len(got.order) != 4999 || len(got.at) != 4999 {
		t.Fatalf("%d %d kept", len(got.order), len(got.at))
	}
	if got := endedLines(t, env); len(got) != 1 || got[0].Holder != "key:8" || len(got[0].HolderIDs) != 4999 {
		t.Fatalf("%d lines", len(got))
	}
}

func TestEndedHolders_Bounded(t *testing.T) {
	var h endedHolders
	now := time.Now()
	h.add("key:7", endedIDs(0, endedHoldersLimit+2), now, true)
	h.add("key:7", endedIDs(0, 3), now, true)
	h.prune(now)
	if len(h.order) != endedHoldersLimit || len(h.at) != endedHoldersLimit || h.order[0].id != endedID(2) {
		t.Fatalf("%d %d, first %v", len(h.order), len(h.at), h.order[0])
	}
}

// The lease journal, written at every grant, renewal and release, names no
// ended session; and their own file does not grow with the forgotten ones.
func TestEndedHolders_FilesStaySmall(t *testing.T) {
	env := frontHubEnv(t)
	now := time.Now()
	env.s.leases.now = func() time.Time { return now }
	for n := range 3 * endedHoldersSlack / 100 {
		if err := env.s.endHolders("key:7", endedIDs(n*100, (n+1)*100)); err != nil {
			t.Fatal(err)
		}
		now = now.Add(24 * time.Hour)
	}
	named := 0
	for _, line := range endedLines(t, env) {
		named += len(line.HolderIDs)
	}
	if kept := len(env.s.leases.ended.order); kept != 800 || named > 2*kept+endedHoldersSlack {
		t.Fatalf("%d named for %d kept", named, kept)
	}
	if err := env.s.saveLeases(); err != nil {
		t.Fatal(err)
	}
	if data := mustRead(t, LeasesPath(env.s.cfg.Name)); strings.Contains(string(data), "hs_") {
		t.Fatalf("journal %s", data)
	}
}

// A line half written when the hub died costs no other; a file it cannot
// read fails the start, as the lease journal does.
func TestEndedHolders_Load(t *testing.T) {
	env := frontHubEnv(t)
	for _, id := range []string{holderA, holderB} {
		if err := env.s.endHolders("key:7", []string{id}); err != nil {
			t.Fatal(err)
		}
	}
	path := endedHoldersPath(env.s.cfg.Name)
	if err := appendSynced(path, []byte(`{"at":1,"hol`)); err != nil {
		t.Fatal(err)
	}
	env = restartEnded(t, env)
	for _, id := range []string{holderA, holderB} {
		if env.s.leases.endedRefusal(leaseOwner{"key:7", id}) == nil {
			t.Errorf("%s forgotten", id)
		}
	}
	endedLines(t, env) // written anew, every line is good
	path = endedHoldersPath(env.s.cfg.Name)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := env.s.loadLeases(); err == nil {
		t.Error("loaded a directory")
	}
	if err := env.s.endHolders("key:7", []string{endedID(1)}); err == nil {
		t.Error("appended to a directory")
	}
	if err := env.s.endHolders("key:7", []string{endedID(1)}); err == nil {
		t.Error("replaced a directory")
	}
}
