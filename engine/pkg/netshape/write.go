package netshape

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
)

// DeviceFields describes an edit. An omitted description keeps its old value.
type DeviceFields struct {
	Description *string `json:"description,omitempty"`
}

// UpsertDevice updates a listed device in place or appends a new one.
func UpsertDevice(path, id string, fields DeviceFields) (Device, error) {
	return editDevice(path, id, &fields, nil)
}

// RemoveDevice removes one entry. A missing device returns os.ErrNotExist.
func RemoveDevice(path, id string) error {
	return RemoveDevices(path, id, nil)
}

// RemoveDevices removes id and its verified aliases in one locked file update.
// The requested id must itself be present.
func RemoveDevices(path, id string, aliases []string) error {
	_, err := editDevice(path, id, nil, aliases)
	return err
}

// editableDevice keeps the original shaping bytes, including the spelling
// of numbers, whitespace and escapes inside credentials and request bodies.
type editableDevice struct {
	ID             string          `json:"id"`
	Name           json.RawMessage `json:"name,omitempty"`
	Description    string          `json:"description,omitempty"`
	Capabilities   json.RawMessage `json:"capabilities,omitempty"`
	LeaseMax       json.RawMessage `json:"leaseMax,omitempty"`
	AutoRestart    *bool           `json:"autoRestart,omitempty"`
	TrafficShaping json.RawMessage `json:"trafficShaping,omitempty"`
}

// editableConfig is config.json as an edit rewrites it: the device list,
// and the ai, installApp, engine and browsers blocks and secretsFile
// carried over verbatim.
type editableConfig struct {
	Devices     []editableDevice `json:"hubDevices"`
	AI          json.RawMessage  `json:"ai,omitempty"`
	InstallApp  json.RawMessage  `json:"installApp,omitempty"`
	Engine      json.RawMessage  `json:"engine,omitempty"`
	SecretsFile json.RawMessage  `json:"secretsFile,omitempty"`
	Browsers    json.RawMessage  `json:"browsers,omitempty"`
}

// ErrInvalidDeviceID matches, with errors.Is, an edit refused for its device
// id before config.json is touched: a caller's usage error.
var ErrInvalidDeviceID = errors.New("invalid device id")

type deviceIDError string

func (e deviceIDError) Error() string        { return string(e) }
func (e deviceIDError) Is(target error) bool { return target == ErrInvalidDeviceID }

func editDevice(path, id string, fields *DeviceFields, aliases []string) (Device, error) {
	id = strings.TrimSpace(id)
	if !utf8.ValidString(id) {
		return Device{}, deviceIDError("device id must be valid UTF-8")
	}
	if id == "" {
		return Device{}, deviceIDError("a device id is required")
	}
	path, err := ResolveConfigPath(path)
	if err != nil {
		return Device{}, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return Device{}, err
	}
	lock, err := fsage.LockFile(path + ".lock")
	if err != nil {
		return Device{}, err
	}
	defer fsage.UnlockFile(lock)

	var file editableConfig
	data, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return Device{}, err
	default:
		if _, err := ParseConfig(data); err != nil {
			return Device{}, fmt.Errorf("config %s: %w", path, err)
		}
		if err := json.Unmarshal(data, &file); err != nil {
			return Device{}, err
		}
	}
	index := slices.IndexFunc(file.Devices, func(d editableDevice) bool { return strings.TrimSpace(d.ID) == id })
	switch {
	case fields == nil:
		if index < 0 {
			return Device{}, fmt.Errorf("device %q: %w", id, os.ErrNotExist)
		}
		file.Devices = slices.DeleteFunc(file.Devices, func(d editableDevice) bool {
			key := strings.TrimSpace(d.ID)
			return key == id || slices.Contains(aliases, key)
		})
	case index < 0:
		index = len(file.Devices)
		file.Devices = append(file.Devices, editableDevice{ID: id})
	}
	if fields != nil && fields.Description != nil {
		file.Devices[index].Description = strings.TrimSpace(*fields.Description)
	}

	data = formatConfig(file)
	cfg, err := ParseConfig(data)
	if err != nil {
		return Device{}, err
	}
	if err := writeConfigFile(path, data); err != nil {
		return Device{}, err
	}
	return cfg.Devices[id], nil
}

// MarshalIndent would reformat the raw shaping calls, capabilities and
// blocks and escape their strings. Indent the container and copy each
// validated value verbatim.
func formatConfig(file editableConfig) []byte {
	devices := file.Devices
	var b bytes.Buffer
	b.WriteString("{\n  \"hubDevices\": [")
	for i, d := range devices {
		if i > 0 {
			b.WriteByte(',')
		}
		id, _ := json.Marshal(d.ID)
		fmt.Fprintf(&b, "\n    {\n      \"id\": %s", id)
		if len(d.Name) > 0 {
			b.WriteString(",\n      \"name\": ")
			b.Write(d.Name)
		}
		if d.Description != "" {
			description, _ := json.Marshal(d.Description)
			fmt.Fprintf(&b, ",\n      \"description\": %s", description)
		}
		if len(d.Capabilities) > 0 {
			b.WriteString(",\n      \"capabilities\": ")
			b.Write(d.Capabilities)
		}
		if len(d.LeaseMax) > 0 {
			b.WriteString(",\n      \"leaseMax\": ")
			b.Write(d.LeaseMax)
		}
		if d.AutoRestart != nil && !*d.AutoRestart {
			// On is the default and is left out: an older engine, which
			// refuses a field it does not know, loads such a config.
			b.WriteString(",\n      \"autoRestart\": false")
		}
		if len(d.TrafficShaping) > 0 {
			b.WriteString(",\n      \"trafficShaping\": ")
			b.Write(d.TrafficShaping)
		}
		b.WriteString("\n    }")
	}
	if len(devices) > 0 {
		b.WriteString("\n  ")
	}
	b.WriteString("]")
	for _, block := range []struct {
		name string
		raw  json.RawMessage
	}{{"ai", file.AI}, {"installApp", file.InstallApp}, {"engine", file.Engine}, {"secretsFile", file.SecretsFile}, {"browsers", file.Browsers}} {
		if len(block.raw) > 0 {
			fmt.Fprintf(&b, ",\n  %q: ", block.name)
			b.Write(block.raw)
		}
	}
	b.WriteString("\n}\n")
	return b.Bytes()
}

func writeConfigFile(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".config-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err = tmp.Chmod(0o600); err == nil {
		_, err = tmp.Write(data)
	}
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return fsage.ReplaceFile(tmp.Name(), path)
}

// AbsoluteConfigPath makes a config path independent of the caller's working
// directory. On Unix a symlink followed by ".." must be traversed in order.
func AbsoluteConfigPath(path string) (string, error) {
	if filepath.IsAbs(path) {
		return path, nil
	}
	if runtime.GOOS == "windows" {
		return filepath.Abs(path)
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	return cwd + string(filepath.Separator) + path, nil
}

// ResolveConfigPath finds the absolute target for both readers and writers,
// including a new config reached through a dangling symbolic link.
func ResolveConfigPath(path string) (string, error) {
	path, err := AbsoluteConfigPath(path)
	if err != nil {
		return "", err
	}
	for {
		resolved, err := filepath.EvalSymlinks(path)
		if !errors.Is(err, os.ErrNotExist) {
			return resolved, err
		}
		// Split preserves ".." in the parent and any relative link target.
		dir, name := filepath.Split(path)
		if name == "" || name == "." || name == ".." {
			return "", err
		}
		target, err := os.Readlink(path)
		if errors.Is(err, os.ErrNotExist) {
			// For a new file, resolve its ancestors before creating it.
			root := len(filepath.VolumeName(dir)) + 1
			for len(dir) > root && os.IsPathSeparator(dir[len(dir)-1]) {
				dir = dir[:len(dir)-1]
			}
			parent, err := ResolveConfigPath(dir)
			if err != nil {
				return "", err
			}
			return filepath.Join(parent, name), nil
		}
		if err != nil {
			// Another writer may have created the file since EvalSymlinks
			// missed it: it is there now, and no link.
			if info, statErr := os.Lstat(path); statErr == nil && info.Mode()&os.ModeSymlink == 0 {
				continue
			}
			return "", err
		}
		if !filepath.IsAbs(target) {
			target = dir + target
		}
		path = target
	}
}
