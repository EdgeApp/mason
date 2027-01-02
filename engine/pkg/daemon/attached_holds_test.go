package daemon

// maestro-d: a browser's held requests and the end of its session (attached.go).

import (
	"context"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// holdingDriver holds requests, and its steps end only with step.
type holdingDriver struct {
	core.Driver
	core.NetworkHolder // EndHolds alone is called

	running, step, ended chan struct{}
}

func (d *holdingDriver) Execute(flow.Step) *core.CommandResult {
	close(d.running)
	<-d.step
	return &core.CommandResult{Success: true}
}

func (d *holdingDriver) EndHolds() {
	select {
	case <-d.ended:
	default:
		close(d.ended)
	}
}

// However a session ends, its holds end first, while a step that cannot be
// cancelled still runs: their timeouts must not send a request on meanwhile.
func TestSessionEnd_EndsTheHoldsFirst(t *testing.T) {
	for name, end := range map[string]func(s *Server, lease chan struct{}){
		"lease end": func(_ *Server, lease chan struct{}) { close(lease) },
		"detach":    func(s *Server, _ chan struct{}) { s.DetachForStop("web-1") },
		"daemon":    func(s *Server, _ chan struct{}) { s.Shutdown("test") },
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv(EnvHome, t.TempDir())
			var cleanups int32
			deps := testDeps(&cleanups, 0)
			base := deps.NewDriver
			d := &holdingDriver{running: make(chan struct{}), step: make(chan struct{}), ended: make(chan struct{})}
			cleaned := make(chan struct{})
			deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
				inner, info, _, err := base(ctx, id, cfg)
				d.Driver = inner
				return d, info, func() { close(cleaned) }, err
			}
			s := New(Config{Name: "test-holds", ReportsDir: t.TempDir()}, deps)
			lease := make(chan struct{})
			if _, e := s.AttachDevice(WithLeaseWindow(context.Background(), lease), "web-1", &AttachConfig{Platform: "mock"}); e != nil {
				t.Fatal(e)
			}
			a := s.getAttached("web-1")
			go a.session.Execute(context.Background(), &flow.BackStep{BaseStep: flow.BaseStep{StepType: flow.StepBack}})
			<-d.running

			go end(s, lease)
			select {
			case <-d.ended:
			case <-time.After(10 * time.Second):
				t.Error("the holds did not end while a step ran")
			}
			select {
			case <-cleaned:
				t.Error("the driver was closed under a step")
			default:
			}
			close(d.step)
			if name == "lease end" {
				s.DetachLease(lease)
			}
			<-cleaned
			s.Shutdown("test")
			<-s.Done()
		})
	}
}
