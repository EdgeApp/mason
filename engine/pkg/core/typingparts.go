package core

import (
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/rivo/uniseg"
	"golang.org/x/text/unicode/norm"
)

// FirstCharacterAlone returns text in composed form, cut after its first
// user-perceived character: [first, rest], or [text] when there is no rest.
//
// iOS drivers type the parts as separate requests: an empty React Native field
// that receives a whole text at once can lose its second to fourth characters.
// The composed form matters because a secure field drops a letter typed apart
// from its accent.
func FirstCharacterAlone(text string) []string {
	text = compose(text)
	first, rest, _, _ := uniseg.FirstGraphemeClusterInString(text, -1)
	if rest == "" {
		return []string{text}
	}
	return []string{first, rest}
}

// compose returns text in NFC, except that a single letter NFC would replace or
// take apart stays as given: NFC turns U+FA19 into another character, U+795E,
// and splits U+0958 and U+FB2A. Such a letter still joins the marks after it
// when they have a shorter composed form together.
func compose(text string) string {
	var out strings.Builder
	done := 0
	for i, r := range text {
		letter := string(r)
		if norm.NFC.IsNormalString(letter) || isMark(r) {
			continue
		}
		after := text[i+len(letter):]
		marks := after
		if end := strings.IndexFunc(after, func(r rune) bool { return !isMark(r) }); end >= 0 {
			marks = after[:end]
		}
		kept := letter + norm.NFC.String(marks)
		if joined := norm.NFC.String(letter + marks); utf8.RuneCountInString(joined) < utf8.RuneCountInString(kept) {
			kept = joined
		}
		out.WriteString(norm.NFC.String(text[done:i]))
		out.WriteString(kept)
		done = i + len(letter) + len(marks)
	}
	out.WriteString(norm.NFC.String(text[done:]))
	return out.String()
}

// isMark reports whether r is a combining mark, which NFC may join to the
// letter before it.
func isMark(r rune) bool {
	return norm.NFC.PropertiesString(string(r)).LeadCCC() != 0
}

// ErrPartlyTyped is wrapped by the error of a text whose first character went
// in and whose rest was refused. Typing the text again would type the start
// twice.
var ErrPartlyTyped = errors.New("the first character was typed and the rest was refused; clear the field before typing this text again")

// TypeParts types parts[0] with first and, once it is in, parts[1] with rest.
// typed reports whether the first part went in: when it is false nothing was
// typed, so a caller may type everything again by another route; when it is
// true it must not, and err wraps ErrPartlyTyped.
func TypeParts(parts []string, first, rest func(string) error) (typed bool, err error) {
	if err := first(parts[0]); err != nil {
		return false, err
	}
	if len(parts) > 1 {
		if err := rest(parts[1]); err != nil {
			return true, fmt.Errorf("%w: %w", ErrPartlyTyped, err)
		}
	}
	return true, nil
}
