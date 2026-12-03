package audit

// redact.go: what a record keeps of what the caller sent. Only values whose
// name marks them as secret are reduced to their length, wherever they are:
// request fields, settings, and the entries of env maps, --env and vars,
// which are maps whose keys are names. Every other value is kept, typed
// text included. Any string over MaxStringChars is cut, and arguments over
// MaxArgsBytes as JSON are kept only as their size, which bounds a record;
// that is not redaction. The cut is made once, by the recorder:
// RedactStep reduces secrets but keeps strings whole, so no text a caller
// sends is ever taken for a cut already made.

import (
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// MaxStringChars is the longest string argument a record keeps whole.
const MaxStringChars = 4096

// MaxArgsBytes is the most argsRedacted takes as JSON: past it, after the
// cut of each string, the record keeps only {"truncated": <its bytes>}, so
// one record always fits a link message (a vars call or a flow's env with
// many long entries would not).
const MaxArgsBytes = 64 * 1024

// secretParts are the substrings that make a name secret, matched without
// regard to case; "pin" is secret only as the whole name.
var secretParts = []string{"secret", "password", "passphrase", "token", "apikey", "api_key", "credential"}

// IsSecretName reports whether a field or map key named name holds a
// secret: it contains secret, password, passphrase, token, apikey, api_key
// or credential, or is exactly pin, in any case.
func IsSecretName(name string) bool {
	n := strings.ToLower(name)
	if n == "pin" {
		return true
	}
	for _, p := range secretParts {
		if strings.Contains(n, p) {
			return true
		}
	}
	return false
}

// RedactArgs is v as a record's argsRedacted: an object whose secret-named
// values, at any depth, are {"redacted": <length of the value's string
// form>}, with every string cut at MaxStringChars. v is a map, a struct
// (encoded as JSON first) or nil; any other value is kept under "value".
// A secret-named value already reduced to {"redacted": n} is kept, so
// redacting twice changes nothing. An object over MaxArgsBytes as JSON is
// {"truncated": <its bytes>}.
func RedactArgs(v any) map[string]any {
	norm := normalize(v)
	out := redactMap(norm, true)
	if data, err := json.Marshal(out); err == nil && len(data) > MaxArgsBytes {
		return map[string]any{"truncated": len(data)}
	}
	return out
}

// redactMap is norm as an object with its secret-named values reduced and,
// when capped, its strings cut; a value that is not an object goes under
// "value".
func redactMap(norm any, capped bool) map[string]any {
	out, ok := redactValue(norm, capped).(map[string]any)
	if !ok {
		if norm == nil {
			return map[string]any{}
		}
		return map[string]any{"value": redactValue(norm, capped)}
	}
	return out
}

// normalize turns v into JSON's value types: maps, lists, strings, numbers
// and booleans.
func normalize(v any) any {
	switch t := v.(type) {
	case nil:
		return nil
	case map[string]any:
		m := make(map[string]any, len(t))
		for k, x := range t {
			m[k] = normalize(x)
		}
		return m
	case map[string]string:
		m := make(map[string]any, len(t))
		for k, x := range t {
			m[k] = x
		}
		return m
	case []any:
		l := make([]any, len(t))
		for i, x := range t {
			l[i] = normalize(x)
		}
		return l
	case []string:
		l := make([]any, len(t))
		for i, x := range t {
			l[i] = x
		}
		return l
	case string, bool, float64, float32, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, json.Number:
		return t
	}
	data, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	var out any
	if err := json.Unmarshal(data, &out); err != nil {
		return string(data)
	}
	return out
}

// redactValue reduces v's secret-named values and, when capped, cuts its
// strings at MaxStringChars.
func redactValue(v any, capped bool) any {
	switch t := v.(type) {
	case map[string]any:
		m := make(map[string]any, len(t))
		for k, x := range t {
			if IsSecretName(k) {
				m[k] = redacted(x)
				continue
			}
			m[k] = redactValue(x, capped)
		}
		return m
	case []any:
		l := make([]any, len(t))
		for i, x := range t {
			l[i] = redactValue(x, capped)
		}
		return l
	case string:
		if capped {
			return capString(t)
		}
	}
	return v
}

// redacted is a secret value reduced to its length.
func redacted(v any) any {
	if m, ok := v.(map[string]any); ok && len(m) == 1 {
		switch m["redacted"].(type) {
		case int, int64, float64:
			return m
		}
	}
	return map[string]any{"redacted": utf8.RuneCountInString(stringForm(v))}
}

// stringForm is a value as text: a string as it is, anything else as JSON.
func stringForm(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case nil:
		return ""
	}
	data, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	return string(data)
}

// capString cuts s at MaxStringChars characters, noting how many it cut.
// It trusts nothing in s: a string over the cap is always cut, whatever its
// text after the first MaxStringChars characters.
func capString(s string) string {
	n := utf8.RuneCountInString(s)
	if n <= MaxStringChars {
		return s
	}
	i, count := 0, 0
	for i = range s {
		if count == MaxStringChars {
			break
		}
		count++
	}
	return s[:i] + fmt.Sprintf("…(+%d chars)", n-MaxStringChars)
}

// CapError cuts an error text at MaxErrorChars characters.
func CapError(s string) string {
	if utf8.RuneCountInString(s) <= MaxErrorChars {
		return s
	}
	count := 0
	for i := range s {
		if count == MaxErrorChars {
			return s[:i]
		}
		count++
	}
	return s
}

// ---------------------------------------------------------------------------
// The step's shape

var stepType = reflect.TypeOf((*flow.Step)(nil)).Elem()

// RedactStep is a step's argsRedacted: the parsed step's fields under the
// names a flow file uses (their yaml tags), inline fields flattened, zero
// values and a compound step's children left out, then RedactArgs's rules
// but for the cut: strings are kept whole, and the recorder's RedactArgs
// cuts them once, so the count it notes is the step's own. It builds a new
// map, so a later in-place expansion of the step cannot change it.
func RedactStep(step flow.Step) map[string]any {
	if step == nil {
		return map[string]any{}
	}
	v := reflect.ValueOf(step)
	for v.Kind() == reflect.Pointer || v.Kind() == reflect.Interface {
		if v.IsNil() {
			return map[string]any{}
		}
		v = v.Elem()
	}
	if v.Kind() != reflect.Struct {
		return redactMap(normalize(walkValue(v, false)), false)
	}
	m := map[string]any{}
	walkStruct(v, m)
	return redactMap(normalize(m), false)
}

// walkStruct adds v's fields to m by the yaml rules: the tag's name, or the
// Go name lowercased; unexported and "-" fields skipped; ",inline" fields
// flattened; the first non-zero value of a key wins.
func walkStruct(v reflect.Value, m map[string]any) {
	t := v.Type()
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() {
			continue
		}
		name, inline, skip := yamlName(f)
		if skip || isSteps(f.Type) {
			continue
		}
		fv := v.Field(i)
		if inline {
			for fv.Kind() == reflect.Pointer {
				if fv.IsNil() {
					break
				}
				fv = fv.Elem()
			}
			if fv.Kind() == reflect.Struct {
				walkStruct(fv, m)
			}
			continue
		}
		if _, taken := m[name]; taken {
			continue
		}
		if x, ok := walkField(fv); ok {
			m[name] = x
		}
	}
}

func yamlName(f reflect.StructField) (name string, inline, skip bool) {
	tag := f.Tag.Get("yaml")
	if tag == "-" {
		return "", false, true
	}
	parts := strings.Split(tag, ",")
	for _, opt := range parts[1:] {
		if opt == "inline" {
			inline = true
		}
	}
	name = parts[0]
	if name == "" {
		name = strings.ToLower(f.Name)
	}
	return name, inline, false
}

// isSteps reports whether t holds child steps (a compound step's).
func isSteps(t reflect.Type) bool {
	for t.Kind() == reflect.Slice || t.Kind() == reflect.Array || t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	return t == stepType
}

// walkField is a field's value, and false when it is left out: a zero
// value, or a nil pointer. A non-nil pointer to a scalar is kept even when
// the scalar is zero (a written `waitUntilVisible: false`).
func walkField(v reflect.Value) (any, bool) {
	if v.Kind() == reflect.Pointer {
		if v.IsNil() {
			return nil, false
		}
		e := v.Elem()
		if e.Kind() == reflect.Struct || e.Kind() == reflect.Map || e.Kind() == reflect.Slice {
			return walkField(e)
		}
		return walkValue(e, true), true
	}
	x := walkValue(v, false)
	if isZero(x) {
		return nil, false
	}
	return x, true
}

// walkValue is v as a JSON value. keepZero keeps a zero scalar.
func walkValue(v reflect.Value, keepZero bool) any {
	switch v.Kind() {
	case reflect.Interface:
		if v.IsNil() {
			return nil
		}
		return walkValue(v.Elem(), keepZero)
	case reflect.Pointer:
		if v.IsNil() {
			return nil
		}
		return walkValue(v.Elem(), true)
	case reflect.Struct:
		m := map[string]any{}
		walkStruct(v, m)
		return m
	case reflect.Map:
		m := map[string]any{}
		keys := v.MapKeys()
		sort.Slice(keys, func(i, j int) bool { return fmt.Sprint(keys[i].Interface()) < fmt.Sprint(keys[j].Interface()) })
		for _, k := range keys {
			m[fmt.Sprint(k.Interface())] = walkValue(v.MapIndex(k), true)
		}
		return m
	case reflect.Slice, reflect.Array:
		if v.Kind() == reflect.Slice && v.Type().Elem().Kind() == reflect.Uint8 {
			return string(v.Bytes())
		}
		l := make([]any, v.Len())
		for i := range l {
			l[i] = walkValue(v.Index(i), true)
		}
		return l
	case reflect.String:
		return v.String()
	case reflect.Bool:
		return v.Bool()
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return v.Int()
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return v.Uint()
	case reflect.Float32, reflect.Float64:
		return v.Float()
	}
	return fmt.Sprint(v.Interface())
}

// isZero reports whether a walked value is left out of a record.
func isZero(x any) bool {
	switch t := x.(type) {
	case nil:
		return true
	case string:
		return t == ""
	case bool:
		return !t
	case int64:
		return t == 0
	case uint64:
		return t == 0
	case float64:
		return t == 0
	case map[string]any:
		return len(t) == 0
	case []any:
		return len(t) == 0
	}
	return false
}

// RedactedValue stands in, in a record's error text, for the value of a
// secret-named variable (Secrets.Scrub).
const RedactedValue = "[redacted]"

// Secrets are the values of the secret-named variables (IsSecretName) a
// call has seen, so they can be taken out of its records' error text: a
// failing step's message can quote what a ${VAR} in it expanded to
// (tapOn: ${API_TOKEN} fails with "Element not found: <the value>"). The
// executor adds the call's variables as its steps run; the recorder scrubs
// every record whose Origin carries them. A nil *Secrets holds nothing.
// Safe for concurrent use.
type Secrets struct {
	mu     sync.Mutex
	values map[string]struct{}
}

// AddVars keeps the non-empty value of every secret-named entry of vars.
func (s *Secrets) AddVars(vars map[string]string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for name, v := range vars {
		if v == "" || !IsSecretName(name) {
			continue
		}
		if s.values == nil {
			s.values = map[string]struct{}{}
		}
		s.values[v] = struct{}{}
	}
}

// Scrub is text with every value s holds replaced by RedactedValue, the
// longest first, so a value that contains another is taken out whole.
func (s *Secrets) Scrub(text string) string {
	if s == nil || text == "" {
		return text
	}
	s.mu.Lock()
	values := make([]string, 0, len(s.values))
	for v := range s.values {
		values = append(values, v)
	}
	s.mu.Unlock()
	sort.Slice(values, func(i, j int) bool {
		if len(values[i]) != len(values[j]) {
			return len(values[i]) > len(values[j])
		}
		return values[i] < values[j]
	})
	for _, v := range values {
		text = strings.ReplaceAll(text, v, RedactedValue)
	}
	return text
}
