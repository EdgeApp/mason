package hub

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// slotRig is two hubs. hub-a does with a POST, and with a screenshot of a2,
// what the test says.
type slotRig struct {
	a, b       *testHub
	sem        chan struct{} // hub-b's slots to hub-a
	post, shot func(w http.ResponseWriter, r *http.Request)
}

func newSlotRig(t *testing.T) *slotRig {
	t.Helper()
	// The shipped ping interval (TestMesh_LargeAttachLosesItsAIKeys).
	pings := func(c *Config, _ *daemon.Config) { c.PingEvery = 10 * time.Second }
	setupHome(t)
	g := &slotRig{a: startHub(t, "hub-a", testDevices("a"), pings)}
	g.b = startHub(t, "hub-b", testDevices("b"), withPeers(g.a.addr), pings)
	waitLinked(t, g.a, "hub-b")
	waitLinked(t, g.b, "hub-a")
	g.sem = g.b.mesh.bulkSem("hub-a")
	g.a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == http.MethodPost:
			g.post(w, r)
		case strings.HasSuffix(r.URL.Path, "/screenshot"):
			g.shot(w, r)
		default:
			return false
		}
		return true
	})
	return g
}

// send makes a call to hub-b, whose end it returns.
func (g *slotRig) send(ctx context.Context, method, path, body string) <-chan error {
	end := make(chan error, 1)
	go func() {
		req, _ := http.NewRequestWithContext(ctx, method, "http://"+g.b.addr+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+testToken)
		res, err := http.DefaultClient.Do(req)
		if err == nil {
			var data []byte
			data, err = io.ReadAll(res.Body)
			_ = res.Body.Close()
			if err == nil && res.StatusCode != http.StatusOK {
				err = fmt.Errorf("%d %s", res.StatusCode, data)
			}
		}
		end <- err
	}()
	return end
}

func (g *slotRig) wantSlots(t *testing.T, what string, n int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for len(g.sem) != n {
		if time.Now().After(deadline) {
			t.Fatalf("%s: %d slots are held, want %d", what, len(g.sem), n)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func wantEnd(t *testing.T, what string, end <-chan error, ok bool) {
	t.Helper()
	select {
	case err := <-end:
		if (err == nil) != ok {
			t.Fatalf("%s: %v", what, err)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("%s: no answer", what)
	}
}

func largeAttach(size int) string {
	return `{"extra":{"initScripts":[{"source":"` + strings.Repeat("x", size) + `"}]}}`
}

func answerOK(w http.ResponseWriter) { _, _ = io.WriteString(w, `{"ok":true}`) }

// 2.review-perf.1: large attaches and addInitScripts the owner is still at
// hold no slot, so a screenshot beside them does not wait; a screenshot does
// hold one, until it is read.
func TestBulk_OwnersWorkHoldsNoSlot(t *testing.T) {
	g := newSlotRig(t)
	read, finish := make(chan struct{}, 2*bulkPerPeer), make(chan struct{})
	g.post = func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		read <- struct{}{}
		<-finish
		answerOK(w)
	}
	g.shot = func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "png") }
	ctx := context.Background()
	var ends []<-chan error
	for range bulkPerPeer {
		ends = append(ends, g.send(ctx, http.MethodPost, "/v1/devices/a1@hub-a/attach", largeAttach(2<<20)),
			g.send(ctx, http.MethodPost, "/v1/devices/a1@hub-a/commands/addInitScript", `{"script":"`+strings.Repeat("x", 2<<20)+`"}`))
	}
	for range ends {
		select {
		case <-read:
		case <-time.After(20 * time.Second):
			t.Fatal("the owner has not got every body")
		}
	}
	wantEnd(t, "a screenshot beside them", g.send(ctx, http.MethodGet, "/v1/devices/a2@hub-a/screenshot", ""), true)
	g.wantSlots(t, "while the owner works", 0)

	started, more := make(chan struct{}), make(chan struct{})
	g.shot = func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "png")
		_ = http.NewResponseController(w).Flush()
		close(started)
		<-more
	}
	shot := g.send(ctx, http.MethodGet, "/v1/devices/a2@hub-a/screenshot", "")
	<-started
	g.wantSlots(t, "while a screenshot comes", 1)
	close(more)
	wantEnd(t, "the screenshot", shot, true)
	g.wantSlots(t, "after it", 0)
	close(finish)
	for _, end := range ends {
		wantEnd(t, "a large call", end, true)
	}
}

// A body's slot is given back once, however its call ends. Two slots are the
// test's own: one given back twice would take one of them.
func TestBulk_BodysSlotIsGivenBackOnce(t *testing.T) {
	g := newSlotRig(t)
	g.sem <- struct{}{}
	g.sem <- struct{}{}
	const path = "/v1/devices/a1@hub-a/attach"
	unsent := largeAttach(2 * flowWindow) // the window holds half of it
	arrived := make(chan struct{}, 1)
	quit := make(chan struct{})
	// Cancelled, it fails as an owner's work does: an empty 200 that hub-a sent
	// before hub-b had closed its own end of the link would be a good answer.
	stay := func(w http.ResponseWriter, r *http.Request) {
		arrived <- struct{}{}
		select {
		case <-quit:
		case <-r.Context().Done():
			http.Error(w, "cancelled", http.StatusServiceUnavailable)
		}
	}
	defer close(quit)

	g.post = func(w http.ResponseWriter, r *http.Request) { _, _ = io.Copy(io.Discard, r.Body); answerOK(w) }
	wantEnd(t, "a call", g.send(context.Background(), http.MethodPost, path, unsent), true)
	g.wantSlots(t, "a call that ends well", 2)

	// Its keys were most of the body: what is left needs no bulk link.
	bulk := g.b.logged("bulk link to hub-a for")
	wantEnd(t, "a small rest", g.send(context.Background(), http.MethodPost, path, `{"ai":{"jevKey":"`+strings.Repeat("k", 2<<20)+`"}}`), true)
	if n := g.b.logged("bulk link to hub-a for"); n != bulk {
		t.Error("a small attach took a bulk link")
	}

	g.post = func(w http.ResponseWriter, _ *http.Request) { answerOK(w) }
	wantEnd(t, "an early answer", g.send(context.Background(), http.MethodPost, path, unsent), true)
	g.wantSlots(t, "an owner that answers before it has read the body", 2)

	g.post = stay
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	end := g.send(ctx, http.MethodPost, path, unsent)
	<-arrived
	g.wantSlots(t, "while the body is on its way", 3)
	cancel()
	wantEnd(t, "a cancelled call", end, false)
	g.wantSlots(t, "a cancelled call", 2)

	end = g.send(context.Background(), http.MethodPost, path, unsent)
	<-arrived
	g.wantSlots(t, "while the body is on its way", 3)
	waitLinked(t, g.b, "hub-a").close(1000, "test")
	wantEnd(t, "a link that closes", end, false)
	g.wantSlots(t, "a link that closes", 2)
	// Nothing comes late to take one more.
	time.Sleep(200 * time.Millisecond)
	g.wantSlots(t, "at the end", 2)
}
