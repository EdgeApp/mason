package audit

// typed.go: what a record keeps of the text a step types. The text may be a
// password or a PIN, so a record holds its length in its place, in the form
// secret-named values have. typedFields names the fields that hold typed
// text, and Secrets (below) the variables a call types through ${NAME}, with
// the values to take out of its records' error text.
//
// testdata/typed-text.json holds the table and its cases. masond's
// src/shared/typedText.ts, which brings the records of older engines to the
// same form, is tested against the same file.

import (
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/tracelog"
)

// typedField is a command's argument that holds typed text.
type typedField struct {
	name string
	// key marks a key's name, which is typed text only when flow.IsTypedKey
	// says so.
	key bool
}

// typedFields is the typed field of each command that has one. Every other
// command's arguments are kept: a tapOn's text names an element.
var typedFields = map[string]typedField{
	string(flow.StepInputText):              {name: "text"},
	string(flow.StepSetClipboard):           {name: "text"},
	string(flow.StepAnswerJavascriptDialog): {name: "promptText"},
	string(flow.StepPressKey):               {name: "key", key: true},
	string(flow.StepKeyDown):                {name: "key", key: true},
	string(flow.StepKeyUp):                  {name: "key", key: true},
}

// redactTyped reduces the typed text in args, the arguments of a step or
// command called name, to its length. It changes args in place.
func redactTyped(name string, args map[string]any) {
	f, ok := typedFields[name]
	if !ok {
		return
	}
	v, ok := args[f.name]
	if !ok {
		return
	}
	if f.key {
		if key, ok := v.(string); !ok || !flow.IsTypedKey(key) {
			return
		}
	}
	args[f.name] = redacted(v)
}

// RedactedValue stands in, in a record's error text, for the value of a
// secret-named variable (Secrets.Scrub).
const RedactedValue = "[redacted]"

// The most typed values a call keeps for Scrub, by number and by size.
const (
	maxTypedValues     = 4096
	maxTypedValueBytes = 1 << 20
)

// ErrorLeftOut stands in for the error text of a call that typed more values
// than Scrub can hold, since one of them could be in it.
const ErrorLeftOut = "[error left out: this call typed more values than Mason can take out of it]"

// Secrets are what a call's records must not show of its variables, beside
// the secret-named ones (IsSecretName): the names of the variables its steps
// type through ${NAME}, whose entries in a record's env become their length,
// and the values of both kinds, which are taken out of the records' error
// text. A failing step's message can quote what a ${VAR} in it expanded to
// (tapOn: ${API_TOKEN} fails with "Element not found: <the value>"). The
// daemon gives it the call's steps before the first one runs, and the executor
// the steps of each flow file it parses and the call's variables as its steps
// run; the recorder applies it to every record whose Origin carries it. A nil
// *Secrets holds nothing. Safe for concurrent use.
type Secrets struct {
	mu sync.Mutex
	// names are the variables known by name.
	names map[string]*variable
	// followed counts the references followed from one typed name to another.
	followed int

	// secret and typed are the values held. values are what takes them out of
	// a text, in tracelog.Replace's order once sorted is set.
	secret, typed map[string]struct{}
	typedBytes    int
	values        []tracelog.Replacement
	sorted        bool
	// full is set once a typed value did not fit.
	full bool
}

// typing is how a call types a variable.
type typing int

const (
	notTyped typing = iota
	// typedAsKey is a variable only key fields use: its value is typed text
	// only when it is a typed key (flow.IsTypedKey), so enter stays readable.
	typedAsKey
	typedAsText
)

// variable is what is known of one variable name.
type variable struct {
	typing typing
	// reads are the names its values read.
	reads map[string]struct{}
}

// AddSteps takes in which variables steps type, as written, before any of
// them runs: those the typed field (flow.TypedField) of a step, or of a step
// inside it, reads, and those their values read in turn, by env, the maps the
// executor turns into variables for these steps, and by the env of the steps
// themselves. It keeps names only, each once.
func (s *Secrets) AddSteps(steps []flow.Step, env ...map[string]string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, m := range env {
		s.addEnv(m)
	}
	s.addSteps(steps)
}

func (s *Secrets) addSteps(steps []flow.Step) {
	for _, step := range steps {
		s.addEnv(stepVariables(step))
		if text, key, ok := flow.TypedField(step); ok {
			how := typedAsText
			if key {
				how = typedAsKey
			}
			for _, name := range variablesIn(text) {
				s.mark(name, how)
			}
		}
		s.addSteps(flow.ChildSteps(step))
	}
}

// stepVariables is the env of a step that the executor turns into variables.
func stepVariables(step flow.Step) map[string]string {
	switch s := step.(type) {
	case *flow.RunFlowStep:
		return s.Env
	case *flow.RetryStep:
		return s.Env
	case *flow.RunScriptStep:
		return s.Env
	case *flow.DefineVariablesStep:
		return s.Env
	}
	return nil
}

// addEnv takes in which variables the values of env read.
func (s *Secrets) addEnv(env map[string]string) {
	for name, value := range env {
		for _, read := range variablesIn(value) {
			v := s.variable(name)
			if _, known := v.reads[read]; known {
				continue
			}
			if v.reads == nil {
				v.reads = map[string]struct{}{}
			}
			v.reads[read] = struct{}{}
			if v.typing != notTyped {
				s.followed++
				s.mark(read, v.typing)
			}
		}
	}
}

// mark notes that name is typed as how, and so is what its values read. It
// ends: a name's typing only rises.
func (s *Secrets) mark(name string, how typing) {
	v := s.variable(name)
	if v.typing >= how {
		return
	}
	v.typing = how
	for read := range v.reads {
		s.followed++
		s.mark(read, how)
	}
}

func (s *Secrets) variable(name string) *variable {
	v := s.names[name]
	if v == nil {
		if s.names == nil {
			s.names = map[string]*variable{}
		}
		v = &variable{}
		s.names[name] = v
	}
	return v
}

// Counts are how many variables s knows by name, how many times it followed a
// reference from a typed one to another, and how many values it holds: a call
// that runs the same steps again adds to none of them.
func (s *Secrets) Counts() (names, followed, values int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.names), s.followed, len(s.secret) + len(s.typed)
}

// types reports whether the call types the variable called name when it holds
// value.
func (s *Secrets) types(name, value string) bool {
	v := s.names[name]
	if v == nil {
		return false
	}
	return v.typing == typedAsText || v.typing == typedAsKey && flow.IsTypedKey(value)
}

var (
	identifier = regexp.MustCompile(`[\p{L}_$][\p{L}\p{N}_$]*`)
	dollarName = regexp.MustCompile(`\$([\p{L}\p{N}_]+)`)
	asciiStart = regexp.MustCompile(`^[A-Za-z0-9_]+`)
)

// variablesIn are the names of the variables text may read: every identifier
// inside ${…}, except a property after a dot, and every $NAME. A word in a
// string inside ${…} is taken too: it is cheaper to name a variable that is
// not typed than to miss one that is.
func variablesIn(text string) []string {
	if !strings.Contains(text, "$") {
		return nil
	}
	var names []string
	for rest := text; ; {
		_, after, found := strings.Cut(rest, "${")
		if !found {
			break
		}
		expr := after[:expressionEnd(after)]
		for _, at := range identifier.FindAllStringIndex(expr, -1) {
			if !isProperty(expr[:at[0]]) {
				names = append(names, expr[at[0]:at[1]])
			}
		}
		rest = after[len(expr):]
	}
	for _, m := range dollarName.FindAllStringSubmatch(text, -1) {
		names = append(names, m[1])
		// Only an ASCII letter, digit or _ ends the match of a shorter name.
		if short := asciiStart.FindString(m[1]); short != "" && short != m[1] {
			names = append(names, short)
		}
	}
	return names
}

// expressionEnd is where the expression at the start of s, which follows a
// ${, ends: at the brace that closes it, or at the end of s.
func expressionEnd(s string) int {
	depth := 1
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '{':
			depth++
		case '}':
			if depth--; depth == 0 {
				return i
			}
		}
	}
	return len(s)
}

// isProperty reports whether what follows before is a property's name: a dot
// comes first, and not the three of a spread.
func isProperty(before string) bool {
	before = strings.TrimSpace(before)
	return strings.HasSuffix(before, ".") && !strings.HasSuffix(before, "...")
}

// redactVariables reduces the variables the call types to their length in the
// env of a record's args and of its test options. It changes args in place.
func (s *Secrets) redactVariables(args map[string]any) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.redactEnv(args)
	if test, ok := args["test"].(map[string]any); ok {
		s.redactEnv(test)
	}
}

func (s *Secrets) redactEnv(args map[string]any) {
	env, ok := args["env"].(map[string]any)
	if !ok {
		return
	}
	for name, v := range env {
		if value, ok := v.(string); ok && s.types(name, value) {
			env[name] = redacted(value)
		}
	}
}

// AddVars keeps the non-empty value of every entry of vars that is
// secret-named or that the call types, for Scrub.
func (s *Secrets) AddVars(vars map[string]string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for name, v := range vars {
		switch {
		case v == "":
		case IsSecretName(name):
			s.addSecret(v)
		case s.types(name, v):
			s.addTyped(v)
		}
	}
}

func (s *Secrets) addSecret(v string) {
	if _, held := s.secret[v]; held {
		return
	}
	if s.secret == nil {
		s.secret = map[string]struct{}{}
	}
	s.secret[v] = struct{}{}
	// Before a typed value of the same text, so a stable sort keeps it first.
	s.values = slices.Insert(s.values, 0, tracelog.Replacement{Text: v, With: RedactedValue})
	s.sorted = false
}

// addTyped keeps a typed value, unless the call has typed more than it may.
func (s *Secrets) addTyped(v string) {
	if _, held := s.typed[v]; held || s.full {
		return
	}
	if len(s.typed) == maxTypedValues || s.typedBytes+len(v) > maxTypedValueBytes {
		s.full = true
		return
	}
	if s.typed == nil {
		s.typed = map[string]struct{}{}
	}
	s.typed[v] = struct{}{}
	s.typedBytes += len(v)
	s.values = append(s.values, tracelog.TypedReplacements(v)...)
	s.sorted = false
}

// Scrub is a record's error text without the values s holds, the longest
// taken out first, so a value that contains another is taken out whole: a
// secret-named variable's value becomes RedactedValue, and a typed one its
// "<redacted, N chars>" placeholder, by the rule of a step's own typed text
// (tracelog.ReplaceAlone). A placeholder already in text is left whole. When
// the call typed more values than s keeps, text is ErrorLeftOut.
func (s *Secrets) Scrub(text string) string {
	if s == nil || text == "" {
		return text
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.full {
		return ErrorLeftOut
	}
	if !s.sorted {
		tracelog.SortReplacements(s.values)
		s.sorted = true
	}
	return tracelog.Replace(text, s.values)
}
