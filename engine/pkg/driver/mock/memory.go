package mock

// maestro-d: getMemory and the memory sampler without a device.

import (
	"context"
	"errors"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/procmem"
)

// Process names the mock's memory source treats specially.
const (
	MemoryAbsent = "mock.absent" // never running
	MemoryFails  = "mock.fails"  // the reading fails
)

// memorySource answers one process of 64 MiB for every target, and 1 MiB
// more with each reading.
type memorySource struct{ reads int64 }

// MemorySource is the mock's procmem.Source (procmem.MemorySourcer).
func (d *Driver) MemorySource() (procmem.Source, error) { return &memorySource{}, nil }

func (m *memorySource) Measure() string { return procmem.MeasureFootprint }
func (m *memorySource) Close() error    { return nil }

func (m *memorySource) Read(_ context.Context, targets []procmem.Target) (procmem.Reading, error) {
	r := procmem.Reading{At: time.Now(), Usages: make([]procmem.Usage, len(targets))}
	for i, t := range targets {
		r.Usages[i].Processes = []procmem.Process{}
		switch t.Process {
		case MemoryFails:
			return procmem.Reading{}, errors.New("the mock device does not answer")
		case MemoryAbsent:
			continue
		}
		name := t.Process
		if name == "" {
			name = t.AppID
		}
		bytes := (64 + m.reads) << 20
		r.Usages[i] = procmem.Usage{Bytes: bytes, Processes: []procmem.Process{{PID: 100 + i, Name: name, AppID: t.AppID, Bytes: bytes}}}
	}
	m.reads++
	return r, nil
}
