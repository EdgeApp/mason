package flow

import (
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/tracelog"
)

// TypedField returns the field of step that holds what the step types or
// hands the device in its place: inputText's text, setClipboard's text, the
// promptText an answerJavascriptDialog types, and the key of pressKey, keyDown
// and keyUp (key is true), which is typed text only when IsTypedKey says so.
// ok is false for every other step.
func TypedField(step Step) (text string, key, ok bool) {
	switch s := step.(type) {
	case *InputTextStep:
		return s.Text, false, true
	case *SetClipboardStep:
		return s.Text, false, true
	case *AnswerJavascriptDialogStep:
		return s.PromptText, false, true
	case *PressKeyStep:
		return s.Key, true, true
	case *KeyDownStep:
		return s.Key, true, true
	case *KeyUpStep:
		return s.Key, true, true
	}
	return "", false, false
}

// TypedTexts returns the text a step types or hands the device in its place
// (TypedField), which may be a password or a PIN. Reports, events, logs and
// records never carry it: Describe shows a placeholder instead, and the
// executor scrubs it from the driver's messages (redactResult). A typed key is
// given in each form a driver echoes: the whole value, its character alone,
// and both in lower case. The values are read after variable expansion when
// the step has run.
func TypedTexts(step Step) []string {
	text, key, _ := TypedField(step)
	if text == "" {
		return nil
	}
	if !key {
		return []string{text}
	}
	char := typedKeyCharacter(text)
	if char == "" {
		return nil
	}
	var forms []string
	for _, form := range []string{text, char, strings.ToLower(text), strings.ToLower(char)} {
		if !slices.Contains(forms, form) {
			forms = append(forms, form)
		}
	}
	return forms
}

// TypedTextsIn returns the TypedTexts of steps and of every step inside them
// (ChildSteps), whether or not each has run.
func TypedTextsIn(steps []Step) []string {
	var texts []string
	for _, step := range steps {
		texts = append(texts, TypedTexts(step)...)
		texts = append(texts, TypedTextsIn(ChildSteps(step))...)
	}
	return texts
}

// ChildSteps returns the steps written inside step: runFlow's commands and
// else commands, repeat's and retry's. The steps of a flow file it names are
// not among them.
func ChildSteps(step Step) []Step {
	switch s := step.(type) {
	case *RunFlowStep:
		return append(append([]Step(nil), s.Steps...), s.ElseSteps...)
	case *RepeatStep:
		return s.Steps
	case *RetryStep:
		return s.Steps
	}
	return nil
}

// IsTypedKey reports whether a pressKey, keyDown or keyUp of key types text:
// key is one character, alone or with shift as its only modifier (a, shift+a,
// shift++). A named key (enter) and a shortcut (cmd+a) are not typed text.
func IsTypedKey(key string) bool { return typedKeyCharacter(key) != "" }

// typedKeyCharacter is the character a typed key types, as key writes it, or
// "". The modifier is read as the drivers read it: in any case, with spaces
// around it. A call can send a key of any length, so each part is read once.
func typedKeyCharacter(key string) string {
	if isCharacter(key) {
		return key
	}
	char := strings.TrimSpace(key)
	for char != "" && !isCharacter(char) {
		modifier, rest, found := strings.Cut(char, "+")
		if !found || !strings.EqualFold(strings.TrimSpace(modifier), "shift") {
			return ""
		}
		if isCharacter(rest) {
			return rest
		}
		char = strings.TrimSpace(rest)
	}
	return char
}

// isCharacter reports whether s is one character. It reads no further.
func isCharacter(s string) bool {
	_, n := utf8.DecodeRuneInString(s)
	return n > 0 && n == len(s)
}

// describeKey is key as a step's description shows it: a typed key as its
// placeholder, any other as it is.
func describeKey(key string) string {
	if IsTypedKey(key) {
		return RedactText(key)
	}
	return key
}

// RedactText is the placeholder that stands for typed text:
// "<redacted, N chars>".
func RedactText(s string) string { return tracelog.RedactText(s) }
