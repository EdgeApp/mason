package daemon

// maestro-d: the shape of an attach's extra.initScripts, the scripts a
// browser runs before every document's own (docs/daemon/rest.md). Reading
// the files and the size limits are the wiring's (pkg/cli/initscripts.go).

import (
	"fmt"
	"maps"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

const (
	// ExtraInitScripts is the key of an attach's init scripts in extra.
	ExtraInitScripts = "initScripts"
	// SourceLeftOut marks an entry of a lease file's attach in place of
	// its source. No daemon takes one.
	SourceLeftOut = "sourceLeftOut"

	initScriptsField = "extra." + ExtraInitScripts
	// maxInitScriptPath is over any path or ref. A longer file is most
	// likely a script's text, which no error may quote.
	maxInitScriptPath = 4096
)

// InitScriptSpec is one entry of extra.initScripts: Source, or a File.
type InitScriptSpec struct {
	Name         string
	Source, File string
	AllFrames    bool
	// Field names the entry's source or file in an error, and NameField its
	// name: extra.initScripts[1].source.
	Field, NameField string
}

func initScriptUsage(field, format string, args ...any) *Error {
	return Errorf(CodeUsage, "%s %s", field, fmt.Sprintf(format, args...)).WithDetails("field", field)
}

// ParseInitScripts reads extra.initScripts. No error quotes a script.
func ParseInitScripts(extra map[string]any) ([]InitScriptSpec, *Error) {
	raw := extra[ExtraInitScripts]
	if raw == nil {
		return nil, nil
	}
	list, ok := raw.([]any)
	if !ok {
		return nil, initScriptUsage(initScriptsField, "must be a list")
	}
	if len(list) > core.MaxInitScripts {
		return nil, initScriptUsage(initScriptsField, "has %d scripts; a session has at most %d", len(list), core.MaxInitScripts)
	}
	specs, names := make([]InitScriptSpec, 0, len(list)), map[string]bool{}
	for i, entry := range list {
		spec, e := parseInitScript(fmt.Sprintf("%s[%d]", initScriptsField, i), entry)
		if e != nil {
			return nil, e
		}
		if spec.Name != "" && names[spec.Name] {
			return nil, initScriptUsage(spec.NameField, "is the name of another init script")
		}
		names[spec.Name] = true
		specs = append(specs, spec)
	}
	return specs, nil
}

func parseInitScript(field string, entry any) (InitScriptSpec, *Error) {
	spec := InitScriptSpec{Field: field, NameField: field + ".name"}
	bad := func(field, format string, args ...any) (InitScriptSpec, *Error) {
		return InitScriptSpec{}, initScriptUsage(field, format, args...)
	}
	switch v := entry.(type) {
	case string:
		spec.File = v
	case map[string]any:
		for key, value := range v {
			at := field + "." + key
			switch key {
			case "name", "source", "file":
				text, ok := value.(string)
				if !ok {
					return bad(at, "must be a string")
				}
				switch key {
				case "name":
					spec.Name = text
				case "source":
					spec.Source = text
				case "file":
					spec.File = text
				}
			case "allFrames":
				all, ok := value.(bool)
				if !ok {
					return bad(at, "must be true or false")
				}
				spec.AllFrames = all
			case SourceLeftOut:
				return bad(field, "is an entry of a lease file, which keeps no script's text")
			default:
				return bad(at, "is not an option; the options are name, source, file, allFrames")
			}
		}
		_, source := v["source"]
		_, file := v["file"]
		if source == file {
			return bad(field, "must have either a source or a file")
		}
		if source {
			spec.Field = field + ".source"
			return spec, nil
		}
		spec.Field = field + ".file"
	default:
		return bad(field, "must be an object, or a file as a string")
	}
	switch {
	case spec.File == "":
		return bad(spec.Field, "is empty")
	case len(spec.File) > maxInitScriptPath:
		return bad(spec.Field, "is too long for a file; a script's text goes in source")
	}
	return spec, nil
}

// MapInitScriptFiles returns extra with each init script's file replaced by
// what change returns for it, in a copy; extra itself is not written to, and
// is what comes back when it has no init scripts. ParseInitScripts has
// accepted it.
func MapInitScriptFiles(extra map[string]any, change func(field, file string) (string, *Error)) (map[string]any, *Error) {
	specs, e := ParseInitScripts(extra)
	if e != nil || len(specs) == 0 {
		return extra, e
	}
	list := append([]any(nil), extra[ExtraInitScripts].([]any)...)
	for i, spec := range specs {
		if spec.File == "" {
			continue
		}
		file, e := change(spec.Field, spec.File)
		if e != nil {
			return extra, e
		}
		if entry, ok := list[i].(map[string]any); ok {
			entry = maps.Clone(entry)
			entry["file"] = file
			list[i] = entry
		} else {
			list[i] = file
		}
	}
	extra = maps.Clone(extra)
	extra[ExtraInitScripts] = list
	return extra, nil
}

// RefuseInitScripts refuses init scripts for a device that would never run
// them: only a browser does. what names the device.
func RefuseInitScripts(extra map[string]any, what string) *Error {
	specs, e := ParseInitScripts(extra)
	if e == nil && len(specs) > 0 {
		e = initScriptUsage(initScriptsField, "apply only to a browser (platform web); %s runs none", what)
	}
	return e
}

// IsBlobFile reports whether an init script's file is an uploaded one.
func IsBlobFile(file string) bool { return strings.HasPrefix(file, "blob:") }
