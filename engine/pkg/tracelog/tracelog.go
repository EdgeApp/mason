// Package tracelog is the opt-in, size-capped, redacting trace the Android
// driver clients write. It is off unless MAESTRO_D_ANDROID_TRACE=1, and then
// lives in the session's output (report) directory.
package tracelog

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

const (
	// EnvVar turns the Android driver traces on when it is "1".
	EnvVar = "MAESTRO_D_ANDROID_TRACE"
	// FileName is the trace's name inside the output directory.
	FileName = "client.log"
	// MaxBytes is the size at which the trace file is truncated.
	MaxBytes int64 = 50 << 20
)

// Discard is the logger a client uses when no trace was asked for.
func Discard() *log.Logger { return log.New(io.Discard, "", 0) }

// Path is <outputDir>/client.log when the trace is on and the session has
// an output directory, else "".
func Path(outputDir string) string {
	if os.Getenv(EnvVar) != "1" || outputDir == "" {
		return ""
	}
	return filepath.Join(outputDir, FileName)
}

// Open returns a logger writing to path, truncated whenever it passes max
// bytes, and the file to close when the trace ends (a deleted report frees
// its space only once the file is closed); nil, nil when path cannot be
// opened.
func Open(path string, max int64) (*log.Logger, io.Closer) {
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, nil
	}
	size := int64(0)
	if fi, err := f.Stat(); err == nil {
		size = fi.Size()
	}
	return log.New(&capped{f: f, size: size, max: max}, "", log.Ltime|log.Lmicroseconds), f
}

// capped truncates its file to empty when a write takes it past max. The
// file is opened O_APPEND, so writes after the truncation start at 0.
type capped struct {
	mu   sync.Mutex
	f    *os.File
	size int64
	max  int64
}

func (c *capped) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.size+int64(len(p)) > c.max {
		if err := c.f.Truncate(0); err == nil {
			c.size = 0
		}
	}
	n, err := c.f.Write(p)
	c.size += int64(n)
	return n, err
}

// RedactText is the placeholder that stands for typed text in every report,
// log and trace: "<redacted, N chars>", N counting characters (runes), so a
// reader can tell an empty or truncated entry from a full one without
// seeing the text.
func RedactText(s string) string {
	return fmt.Sprintf("<redacted, %d chars>", len([]rune(s)))
}

// MinScrubLen is the shortest typed text that is replaced wherever it occurs
// in a message. Replacing a shorter one everywhere would garble the words it
// happens to occur in, so that is replaced only where it stands alone
// (ReplaceAlone).
const MinScrubLen = 4

// RedactIn replaces every occurrence of each secret in s, raw or as it
// appears inside a Go-quoted (%q) string, by its RedactText placeholder, by
// the rules of Replace. Secrets are replaced whatever their length, so callers
// leave out values shorter than MinScrubLen.
func RedactIn(s string, secrets ...string) string {
	var rs []Replacement
	for _, sec := range secrets {
		for _, r := range TypedReplacements(sec) {
			r.Alone = false
			rs = append(rs, r)
		}
	}
	SortReplacements(rs)
	return Replace(s, rs)
}

// ReplaceAlone replaces typed texts in a failed step's message by their
// RedactText placeholders: one of MinScrubLen or more characters everywhere, a
// shorter one only where it stands alone, so "Type '12'" and "unknown key: x"
// lose the text and "id=username" keeps its letters.
func ReplaceAlone(s string, texts ...string) string {
	var rs []Replacement
	for _, text := range texts {
		rs = append(rs, TypedReplacements(text)...)
	}
	SortReplacements(rs)
	return Replace(s, rs)
}

// Replacement is one text to take out of a message and what stands for it.
type Replacement struct {
	Text string
	With string
	// Alone replaces Text only where it stands alone: after the start, white
	// space, a quote or an opening bracket, and before the end, white space, a
	// quote, a closing bracket or one of , ; : . A Text that is only white
	// space is replaced only between quotes.
	Alone bool
}

// TypedReplacements are the replacements that take one typed text out of a
// message, raw and as it appears inside a Go-quoted (%q) string, by
// ReplaceAlone's rule. It has none for an empty text.
func TypedReplacements(text string) []Replacement {
	if text == "" {
		return nil
	}
	with, alone := RedactText(text), utf8.RuneCountInString(text) < MinScrubLen
	rs := []Replacement{{text, with, alone}}
	if q := strconv.Quote(text); q[1:len(q)-1] != text {
		rs = append(rs, Replacement{q[1 : len(q)-1], with, alone})
	}
	return rs
}

// SortReplacements puts rs in the order Replace needs: the longest text
// first, so a text that contains another is taken out whole.
func SortReplacements(rs []Replacement) {
	sort.SliceStable(rs, func(i, j int) bool {
		if len(rs[i].Text) != len(rs[j].Text) {
			return len(rs[i].Text) > len(rs[j].Text)
		}
		return rs[i].Text < rs[j].Text
	})
}

// placeholders finds what RedactText wrote.
var placeholders = regexp.MustCompile(`<redacted, [0-9]+ chars>`)

// Replace applies rs, ordered by SortReplacements, to s in one pass, so
// nothing is looked for inside what replaced another text. A placeholder that
// is already in s is left whole.
func Replace(s string, rs []Replacement) string {
	var present []Replacement
	for _, r := range rs {
		if r.Text != "" && strings.Contains(s, r.Text) {
			present = append(present, r)
		}
	}
	if len(present) == 0 {
		return s
	}
	var out strings.Builder
	at := 0
	for _, span := range append(placeholders.FindAllStringIndex(s, -1), []int{len(s), len(s)}) {
		for at < span[0] {
			n, with := replaceAt(s, at, span[0], present)
			if n == 0 {
				_, n = utf8.DecodeRuneInString(s[at:])
				with = s[at : at+n]
			}
			out.WriteString(with)
			at += n
		}
		out.WriteString(s[span[0]:span[1]])
		at = span[1]
	}
	return out.String()
}

// replaceAt is the length of the first of rs that is at s[at:end], and what
// stands for it; 0 when none is.
func replaceAt(s string, at, end int, rs []Replacement) (int, string) {
	for _, r := range rs {
		if strings.HasPrefix(s[at:end], r.Text) && (!r.Alone || standsAlone(s, at, at+len(r.Text))) {
			return len(r.Text), r.With
		}
	}
	return 0, ""
}

const (
	quotes          = "\"'`“”‘’"
	openingBrackets = "([{<"
	closingBrackets = ")]}>"
)

// standsAlone reports whether s[from:to] is a word of its own in s (see
// Replacement.Alone).
func standsAlone(s string, from, to int) bool {
	before, n := utf8.DecodeLastRuneInString(s[:from])
	start := n == 0
	after, n := utf8.DecodeRuneInString(s[to:])
	end := n == 0
	if strings.TrimSpace(s[from:to]) == "" {
		return !start && !end && strings.ContainsRune(quotes, before) && strings.ContainsRune(quotes, after)
	}
	return (start || unicode.IsSpace(before) || strings.ContainsRune(quotes+openingBrackets, before)) &&
		(end || unicode.IsSpace(after) || strings.ContainsRune(quotes+closingBrackets+",;:.", after))
}

// redactedKeys are the JSON fields that carry typed or pasted text:
// element values, per-key action values and clipboard content.
var redactedKeys = map[string]bool{"text": true, "value": true, "content": true}

// Redact returns body (a JSON request body) for the trace, with every
// string under a text, value or content field, at any depth, replaced by
// RedactText's placeholder. A body that is not JSON is not echoed at all.
func Redact(body []byte) string {
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		return fmt.Sprintf("<%d bytes>", len(body))
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(redact(v, false)); err != nil {
		return fmt.Sprintf("<%d bytes>", len(body))
	}
	return strings.TrimSuffix(out.String(), "\n")
}

func redact(v any, secret bool) any {
	switch t := v.(type) {
	case map[string]any:
		for k, child := range t {
			t[k] = redact(child, secret || redactedKeys[k])
		}
		return t
	case []any:
		for i, child := range t {
			t[i] = redact(child, secret)
		}
		return t
	case string:
		if secret {
			return RedactText(t)
		}
	}
	return v
}
