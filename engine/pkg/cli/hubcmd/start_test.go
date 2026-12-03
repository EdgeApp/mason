package hubcmd

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// A hub serves no dashboard: start and status print no dashboard line and
// the READY line carries no web note.
func TestHubStartPrintsNoDashboard(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	o := hubFlags(t, "--name", "bench", "--token", "test", "--peer-token", "peer", "--no-mdns", "--listen", "127.0.0.1:0", "--foreground")
	log := filepath.Join(t.TempDir(), "stdout")
	out, err := os.Create(log)
	if err != nil {
		t.Fatal(err)
	}
	prior := os.Stdout
	os.Stdout = out
	defer func() { os.Stdout = prior; out.Close() }()
	start := make(chan error, 1)
	go func() { start <- runHubStart(context.Background(), o, nil) }()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var client *daemon.Client
	for client == nil {
		select {
		case err := <-start:
			t.Fatal("start returned", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(10 * time.Millisecond):
			client, err = daemon.DialHub()
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	defer func() {
		if err := client.ShutdownHub(ctx, false); err != nil {
			t.Error(err)
		}
		select {
		case err := <-start:
			if err != nil {
				t.Error(err)
			}
		case <-ctx.Done():
			t.Error(ctx.Err())
		}
	}()
	if err := runHubStatus(ctx, &daemonOpts{}, nil); err != nil {
		t.Fatal(err)
	}
	if err := printHub(&daemonOpts{}, client.Info, "running"); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(log)
	text := string(body)
	if err != nil || !strings.Contains(text, "READY socket=") || strings.Contains(text, " web=") || strings.Contains(text, "dashboard") ||
		!strings.Contains(text, "hub bench: ") || !strings.Contains(text, `hub "bench" running`) {
		t.Fatalf("%s; %v", body, err)
	}
}
