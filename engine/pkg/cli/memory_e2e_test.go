package cli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

// A memory sampler under a lease on a real hub: it goes on through a
// detach and an attach, pages, shows its failed readings, and is gone for
// the next holder, whether the lease was released or ran out.
func TestE2E_MemorySamplerBelongsToTheLease(t *testing.T) {
	e := newE2E(t)
	home := filepath.Join(e.cwd, "memory-home")
	writeSharedMocks(t, home, "mock-1")
	env := []string{daemon.EnvHome + "=" + home, "MAESTRO_D_MOCK_DEVICES=mock-1"}
	t.Cleanup(func() { e.runEnv(env, "maestro-d-hub", "stop") })
	r := e.runEnv(env, "maestro-d-hub", "start", "--name", "memory", "--listen", "127.0.0.1:0", "--no-mdns", "--token", "tok", "--peer-token", "peer", "--json")
	var out struct {
		Daemon daemon.Info `json:"daemon"`
	}
	if r.code != 0 || json.Unmarshal([]byte(r.stdout), &out) != nil || out.Daemon.HTTPAddr == "" {
		t.Fatalf("hub start: exit %d\n%s%s", r.code, r.stdout, r.stderr)
	}
	ctx := context.Background()
	mock := daemon.AttachConfig{Platform: "mock"}
	var c *daemon.Client
	var device, lease string
	take := func(ttl int) {
		t.Helper()
		c = daemon.NewHTTPClient("http://"+out.Daemon.HTTPAddr, "tok", nil)
		res, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1", TTLSec: ttl, Attach: &mock})
		if err != nil {
			t.Fatal(err)
		}
		device, lease = res.Lease.Device, res.Lease.ID
		c.SetLease(device, lease)
		t.Logf("leased mock-1 for %d s", ttl)
	}
	command := func(name string, value, data any) error {
		t.Helper()
		res, err := c.Command(ctx, device, name, value, true)
		if err != nil {
			return err
		}
		raw, _ := json.Marshal(res.Data)
		t.Logf("%s %v -> %.400s", name, value, raw)
		if data == nil {
			return nil
		}
		return json.Unmarshal(raw, data)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	noSampler := func() {
		t.Helper()
		var derr *daemon.Error
		if err := command("getMemorySamples", nil, nil); !errors.As(err, &derr) || derr.Code != daemon.CodeUsage || !strings.Contains(err.Error(), "no memory sampler") {
			t.Fatalf("another lease's sampler: %v", err)
		}
		t.Log("getMemorySamples under the new lease: no memory sampler")
	}
	target := func(process string) map[string]any {
		return map[string]any{"targets": []any{map[string]any{"process": process}}}
	}

	take(120)
	must(command("startMemorySampler", target("page"), nil))
	if err := c.Detach(ctx, device); err != nil {
		t.Fatal(err)
	}
	t.Log("detached")
	time.Sleep(2500 * time.Millisecond)
	if _, err := c.Attach(ctx, device, mock); err != nil {
		t.Fatal(err)
	}
	t.Log("attached again")
	var page procmem.SamplePage
	must(command("getMemorySamples", nil, &page))
	if len(page.Samples) < 3 || !page.Running {
		t.Fatalf("no readings from while it was detached: %+v", page)
	}
	for i, raw := range page.Samples {
		var s procmem.Sample
		if err := json.Unmarshal(raw, &s); err != nil || s.Seq != int64(i+1) || s.Error != "" {
			t.Errorf("reading %d: %+v %v", i+1, s, err)
		}
	}
	var second procmem.SamplePage
	must(command("getMemorySamples", map[string]any{"since": 1, "limit": 1}, &second))
	if len(second.Samples) != 1 || second.Next != 2 || !second.More {
		t.Errorf("page: %+v", second)
	}
	var sum procmem.SamplerSummary
	must(command("stopMemorySampler", nil, &sum))
	if sum.Failed != 0 || sum.LongestGapMs > 2000 || sum.Targets["page"].Count != sum.Readings {
		t.Errorf("summary: %+v", sum)
	}
	must(command("startMemorySampler", target("mock.fails"), nil))
	time.Sleep(100 * time.Millisecond)
	must(command("stopMemorySampler", nil, &sum))
	must(command("getMemorySamples", nil, &page))
	if sum.Failed == 0 || len(page.Samples) == 0 || !strings.Contains(string(page.Samples[0]), "does not answer") {
		t.Errorf("failed readings: %+v %s", sum, page.Samples)
	}
	if _, err := c.ReleaseLease(ctx, lease); err != nil {
		t.Fatal(err)
	}
	t.Log("released")

	// A lease that runs out with nothing attached.
	take(5)
	noSampler()
	must(command("startMemorySampler", target("page"), nil))
	if err := c.Detach(ctx, device); err != nil {
		t.Fatal(err)
	}
	t.Log("detached; waiting for the lease to run out")
	time.Sleep(5500 * time.Millisecond)
	take(60)
	noSampler()
	must(command("startMemorySampler", target("page"), nil))
}

// In `test` a sampler ends with its flow: the next flow starts its own.
func TestE2E_MemorySamplerInFlows(t *testing.T) {
	e := newE2E(t)
	flow := `appId: com.example
---
- getMemory
- startMemorySampler:
    targets:
      - appId: com.example
- getMemorySamples
`
	dir := filepath.Join(e.cwd, "flows")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"a.yaml", "b.yaml"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(flow), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	r := e.run("--platform", "mock", "test", "--output", filepath.Join(e.cwd, "out"), "--flatten", dir)
	t.Logf("%s%s", r.stdout, r.stderr)
	if r.code != 0 {
		t.Fatalf("exit %d", r.code)
	}
}
