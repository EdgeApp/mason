package daemon

import (
	"bytes"
	"encoding/json"
	"slices"
)

// maestro-d: the features a physical device has by its kind, added to the
// capabilities its config.json gives it.

// derivedFeatures are the features device d has by its platform and kind.
// Every iPhone and iPad has a microphone and can receive a push, and an
// Android device is taken to have a microphone. A simulator, an emulator,
// a TV, a browser and a mock have none.
func derivedFeatures(d DeviceInfo) []string {
	if d.Kind != "device" {
		return nil
	}
	switch d.Platform {
	case "ios":
		return []string{"microphone", "push"}
	case "android":
		return []string{"microphone"}
	}
	return nil
}

// deriveCapabilities is configured, a device's capabilities from its
// config.json, with the derived features its `features` does not name added
// at that array's end (or as a new last key, when it has no `features`),
// but for those its `withoutFeatures` names. Every other byte stays as
// configured. A configured value that is not an object, or whose `features`
// is not an array, is returned as it is.
//
// configured is the config snapshot concurrent answers read, so it is never
// written to: a result with features added is a new slice. One without is
// configured itself, so a caller must not write to the result.
func deriveCapabilities(d DeviceInfo, configured json.RawMessage) json.RawMessage {
	derived := derivedFeatures(d)
	if len(derived) == 0 {
		return configured
	}
	features, without, ok := capabilityFeatures(configured)
	if !ok {
		return configured
	}
	listed, isArray := jsonArray(features.raw)
	if features.raw != nil && !isArray {
		return configured
	}
	off, _ := jsonArray(without.raw)
	skip := append(jsonStrings(listed), jsonStrings(off)...)
	var add []string
	for _, f := range derived {
		if !slices.Contains(skip, f) {
			add = append(add, `"`+f+`"`)
		}
	}
	if len(add) == 0 {
		return configured
	}

	insert := []byte{}
	at := features.end - 1 // the array's closing bracket
	if features.raw != nil {
		if len(listed) > 0 {
			insert = append(insert, ',')
		}
		insert = appendJoined(insert, add)
	} else {
		at = bytes.LastIndexByte(configured, '}')
		if len(bytes.TrimSpace(configured[bytes.IndexByte(configured, '{')+1:at])) > 0 {
			insert = append(insert, ',')
		}
		insert = append(insert, `"features":[`...)
		insert = append(appendJoined(insert, add), ']')
	}
	return slices.Concat(configured[:at], insert, configured[at:])
}

// jsonMember is an object member's value and the offset just past it; its
// raw is nil when the object has no such member.
type jsonMember struct {
	raw json.RawMessage
	end int
}

// capabilityFeatures finds the top-level `features` and `withoutFeatures`
// of a JSON object, the last of a repeated key; ok is false when raw is
// not an object.
func capabilityFeatures(raw json.RawMessage) (features, without jsonMember, ok bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if open, err := dec.Token(); err != nil || open != json.Delim('{') {
		return features, without, false
	}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return features, without, false
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return features, without, false
		}
		m := jsonMember{raw: value, end: int(dec.InputOffset())}
		switch key {
		case "features":
			features = m
		case "withoutFeatures":
			without = m
		}
	}
	return features, without, true
}

// jsonArray is raw's elements, and whether raw is an array.
func jsonArray(raw json.RawMessage) ([]json.RawMessage, bool) {
	if len(raw) == 0 || raw[0] != '[' {
		return nil, false
	}
	var list []json.RawMessage
	err := json.Unmarshal(raw, &list)
	return list, err == nil
}

// jsonStrings are the entries of list that are strings.
func jsonStrings(list []json.RawMessage) []string {
	var out []string
	for _, e := range list {
		var s string
		if e[0] == '"' && json.Unmarshal(e, &s) == nil {
			out = append(out, s)
		}
	}
	return out
}

// appendJoined appends list to b, comma-separated.
func appendJoined(b []byte, list []string) []byte {
	for i, s := range list {
		if i > 0 {
			b = append(b, ',')
		}
		b = append(b, s...)
	}
	return b
}
