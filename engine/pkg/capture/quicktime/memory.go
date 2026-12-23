package quicktime

// memory.go: the capture devices this Mac's phones were proven to have
// (learn.go), kept in <cache>/capture-devices.json so that a phone is learned
// once per Mac and daemon home.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

const (
	memoryFile    = "capture-devices.json"
	memoryVersion = 1
)

// memoryDoc is the file.
type memoryDoc struct {
	Version int                    `json:"version"`
	Devices map[string]memoryEntry `json:"devices"` // by UDID
}

type memoryEntry struct {
	Capture   string    `json:"capture"` // the capture device's unique ID
	LearnedAt time.Time `json:"learnedAt"`
}

// readMemory is the file's entries. One that cannot be read counts as empty,
// and the next write replaces it.
func readMemory(path string) map[string]memoryEntry {
	var doc memoryDoc
	b, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(b, &doc) != nil || doc.Version != memoryVersion || doc.Devices == nil {
		return map[string]memoryEntry{}
	}
	return doc.Devices
}

// changeMemory reads the file again, changes its entries and renames the new
// file (mode 0600) into place.
func changeMemory(path string, change func(map[string]memoryEntry)) error {
	devices := readMemory(path)
	change(devices)
	b, err := json.Marshal(memoryDoc{Version: memoryVersion, Devices: devices})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+memoryFile+"-*") // mode 0600
	if err != nil {
		return err
	}
	_, err = tmp.Write(append(b, '\n'))
	if err = errors.Join(err, tmp.Close()); err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		_ = os.Remove(tmp.Name())
		return fmt.Errorf("write %s: %w", path, err)
	}
	return nil
}
