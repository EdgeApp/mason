package cli

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/executor"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// endingDriver is the mock driver with a real AndroidEmulation over a shell
// that notes what it is sent. Its restore blocks on block, or panics.
type endingDriver struct {
	*mock.Driver
	core.AndroidEmulation
	mu     sync.Mutex
	log    []string
	block  chan struct{}
	panics bool
}

func newEndingDriver() *endingDriver {
	d := &endingDriver{Driver: mock.New(mock.Config{Platform: "android"})}
	d.EmulationDevice = func() core.AndroidEmulationDevice {
		return core.AndroidEmulationDevice{Shell: d, APILevel: "37", App: func() string { return "" }}
	}
	return d
}

func (d *endingDriver) note(what string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.log = append(d.log, what)
}

func (d *endingDriver) ends() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return strings.Join(d.log, " | ")
}

func (d *endingDriver) Shell(cmd string) (string, error) {
	if strings.HasPrefix(cmd, "{ ") {
		d.note("restore")
		if d.panics {
			panic("restore")
		}
		if d.block != nil {
			<-d.block
		}
		d.note("restored")
	}
	return "Night mode: yes", nil
}

func (d *endingDriver) Execute(step flow.Step) *core.CommandResult {
	if s, ok := step.(*flow.SetDarkModeStep); ok {
		return d.SetDarkMode(s.Enabled)
	}
	return d.Driver.Execute(step)
}

// emulate changes something the end has to restore.
func (d *endingDriver) emulate(t *testing.T) {
	t.Helper()
	if r := d.SetDarkMode(true); !r.Success {
		t.Fatal(r.Message)
	}
}

// failingFlows are n flows that set the dark mode and then fail.
func failingFlows(t *testing.T, n int) []flow.Flow {
	t.Helper()
	flows := make([]flow.Flow, n)
	for i := range flows {
		f, err := flow.Parse([]byte("appId: com.example.app\n---\n- setDarkMode: true\n- setDisplayDensity: 200\n"), "flow.yaml")
		if err != nil {
			t.Fatal(err)
		}
		flows[i] = *f
	}
	return flows
}

func TestEndEmulation_SequentialRunThatFails(t *testing.T) {
	d := newEndingDriver()
	cleanup := endEmulation(d, func() { d.note("cleanup") })
	result, err := executor.New(d, executor.RunnerConfig{OutputDir: t.TempDir(), Artifacts: executor.ArtifactNever}).Run(context.Background(), failingFlows(t, 1))
	if err != nil || result.FailedFlows != 1 {
		t.Fatalf("run = %+v, %v", result, err)
	}
	if d.ends() != "" {
		t.Fatalf("restored before the run's end: %s", d.ends())
	}
	cleanup()
	cleanup() // a second end restores nothing
	if d.ends() != "restore | restored | cleanup | cleanup" {
		t.Errorf("end = %s", d.ends())
	}
}

func TestEndEmulation_EachWorkerOfAParallelRun(t *testing.T) {
	var drivers []*endingDriver
	var workers []executor.DeviceWorker
	for i := range 2 {
		d := newEndingDriver()
		d.emulate(t)
		drivers = append(drivers, d)
		workers = append(workers, executor.DeviceWorker{ID: i, DeviceID: "phone", Driver: d, Cleanup: endEmulation(d, func() { d.note("cleanup") })})
	}
	if _, err := executor.NewParallelRunner(workers, executor.RunnerConfig{OutputDir: t.TempDir(), Artifacts: executor.ArtifactNever}).Run(context.Background(), failingFlows(t, 2)); err != nil {
		t.Fatal(err)
	}
	for i, d := range drivers {
		if d.ends() != "restore | restored | cleanup" {
			t.Errorf("worker %d: %s", i, d.ends())
		}
	}
}

// The workers' restores run side by side: neither returns until both have
// started.
func TestEndEmulation_WorkersEndSideBySide(t *testing.T) {
	var started sync.WaitGroup
	var workers []executor.DeviceWorker
	for range 2 {
		started.Add(1)
		workers = append(workers, executor.DeviceWorker{Cleanup: func() { started.Done(); started.Wait() }})
	}
	done := make(chan struct{})
	go func() { defer close(done); executor.CleanupWorkers(workers) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("one worker's cleanup waited for the other's")
	}
}

// The Ctrl-C handler and the run's own ending overlap: one restore is sent,
// and neither tears the driver down before it returns.
func TestEndEmulation_OverlappingEnds(t *testing.T) {
	d := newEndingDriver()
	d.emulate(t)
	d.block = make(chan struct{})
	cleanup := endEmulation(d, func() { d.note("cleanup") })
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cleanup()
		}()
	}
	time.Sleep(100 * time.Millisecond)
	if d.ends() != "restore" {
		t.Errorf("during the restore: %s", d.ends())
	}
	close(d.block)
	wg.Wait()
	if d.ends() != "restore | restored | cleanup | cleanup" {
		t.Errorf("end = %s", d.ends())
	}
}

func TestEndEmulation_HungRestoreGoesOnAtTheBound(t *testing.T) {
	d := newEndingDriver()
	d.emulate(t)
	d.block = make(chan struct{})
	defer close(d.block)
	cleaned := make(chan struct{}, 2)
	cleanup := endEmulation(d, func() { cleaned <- struct{}{} })
	go cleanup()
	go cleanup()
	for range 2 {
		select {
		case <-cleaned:
		case <-time.After(20 * time.Second):
			t.Fatal("a hung restore kept the cleanup from running")
		}
	}
	if d.ends() != "restore" {
		t.Errorf("end = %s", d.ends())
	}
}

func TestEndEmulation_PanicAndNoEmulation(t *testing.T) {
	d := newEndingDriver()
	d.emulate(t)
	d.panics = true
	endEmulation(d, func() { d.note("cleanup") })()
	if d.ends() != "restore | cleanup" {
		t.Errorf("after a panic: %s", d.ends())
	}

	var calls []string
	endEmulation(mock.New(mock.Config{}), func() { calls = append(calls, "cleanup") })()
	if !slices.Equal(calls, []string{"cleanup"}) {
		t.Errorf("a driver without an emulation: %v", calls)
	}
}
