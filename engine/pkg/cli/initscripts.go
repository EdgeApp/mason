package cli

// maestro-d: extra.initScripts, the scripts a browser runs before every
// document's own: an attach's scripts read for the driver, and their files
// and text on the way to a hub and to leases.json.

import (
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// attachInitScripts reads the init scripts of an attach. Only a browser runs
// them, so any other device refuses them.
func attachInitScripts(rc *RunConfig, cfg daemon.AttachConfig) ([]core.InitScript, *daemon.Error) {
	if rc.Platform != "web" || strings.EqualFold(rc.Driver, "mock") {
		return nil, daemon.RefuseInitScripts(cfg.Extra, "device "+getFirstDevice(rc))
	}
	return loadInitScripts(cfg.Extra, cfg.FlowDir)
}

// loadInitScripts is extra.initScripts with every file read. A relative file
// starts from flowDir.
func loadInitScripts(extra map[string]any, flowDir string) ([]core.InitScript, *daemon.Error) {
	specs, e := daemon.ParseInitScripts(extra)
	if e != nil {
		return nil, e
	}
	var scripts []core.InitScript
	total := 0
	for i, spec := range specs {
		usage := func(field string, err error) *daemon.Error {
			return daemon.Errorf(daemon.CodeUsage, "%s: %v", field, err).WithDetails("field", field)
		}
		// The name is checked by itself, so that its error names it.
		if err := core.CheckInitScript(core.InitScript{Name: spec.Name, Source: ";"}); err != nil {
			return nil, usage(spec.NameField, err)
		}
		script := core.InitScript{Name: spec.Name, Source: spec.Source, AllFrames: spec.AllFrames}
		if spec.File != "" {
			path := spec.File
			if !filepath.IsAbs(path) {
				if flowDir == "" {
					return nil, usage(spec.Field, errors.New("a relative file needs flowDir: the daemon's working directory is not the caller's"))
				}
				path = filepath.Join(flowDir, path)
			}
			source, err := core.ReadInitScript(path)
			if err != nil {
				return nil, usage(spec.Field, err)
			}
			script.Source = source
		}
		if err := core.CheckInitScript(script); err != nil {
			return nil, usage(spec.Field, err)
		}
		total += len(script.Source)
		if err := core.CheckInitScriptTotal(i+1, total); err != nil {
			return nil, usage("extra."+daemon.ExtraInitScripts, err)
		}
		scripts = append(scripts, script)
	}
	return scripts, nil
}

// withoutScriptText is cfg as leases.json keeps it: each init script given
// as text has sourceLeftOut in place of its source. cfg is not written to.
func withoutScriptText(cfg *daemon.AttachConfig) *daemon.AttachConfig {
	if cfg == nil {
		return nil
	}
	list, _ := cfg.Extra[daemon.ExtraInitScripts].([]any)
	kept, left := make([]any, len(list)), false
	for i, script := range list {
		kept[i] = script
		if entry, ok := script.(map[string]any); ok && entry["source"] != nil {
			entry = maps.Clone(entry)
			delete(entry, "source")
			entry[daemon.SourceLeftOut] = true
			kept[i], left = entry, true
		}
	}
	if !left {
		return cfg
	}
	out := *cfg
	out.Extra = maps.Clone(cfg.Extra)
	out.Extra[daemon.ExtraInitScripts] = kept
	return &out
}

// checkScriptText refuses to attach again from a record that kept no text of
// an init script: the browser would run without it.
func checkScriptText(cfg *daemon.AttachConfig) error {
	list, _ := cfg.Extra[daemon.ExtraInitScripts].([]any)
	var left []string
	for i, script := range list {
		entry, _ := script.(map[string]any)
		if entry[daemon.SourceLeftOut] == nil {
			continue
		}
		if name, _ := entry["name"].(string); name != "" {
			left = append(left, strconv.Quote(name))
		} else {
			left = append(left, fmt.Sprintf("number %d", i+1))
		}
	}
	if left == nil {
		return nil
	}
	return daemon.Errorf(daemon.CodeUsage, "the device must be attached again, and leases.json keeps no text of its init scripts given as source (%s): attach it again from the program that has them",
		strings.Join(left, ", ")).WithDetails("field", "extra."+daemon.ExtraInitScripts)
}
