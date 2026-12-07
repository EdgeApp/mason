package core

import (
	"regexp"
	"strings"
	"sync"
)

// LooksLikeRegex reports whether a text or id selector should be matched as a
// regular expression rather than as plain text. Every device driver
// (uiautomator2, devicelab, appium, wda, devicelab_ios and browser/cdp)
// classifies selectors with it.
//
// The text is scanned once, byte by byte.
//
// A backslash looks at the byte after it and consumes both:
//   - an ASCII byte that is not a letter or digit (punctuation, space, '_'):
//     RE2 reads every such escape as the byte itself, so an escaped
//     metacharacter (\. \$ \( …) and \\ mark a regex;
//   - one of a f t n r v d D s S w W b B A z Q: a regex;
//   - p or P followed by a letter, or x followed by a hex digit: a regex;
//   - \p{, \P{ or \x{: a regex, and the escape consumes through its closing
//     '}' (or to the end of the text), so neither brace nor anything inside
//     it is scanned as an unescaped byte;
//   - 0, or 1–7 followed by an octal digit: RE2's octal, a regex (a lone
//     \1–\9 is a backreference RE2 rejects);
//   - anything else (a letter or digit RE2 rejects such as \q, a non-ASCII
//     byte) or a trailing backslash: not a regex by itself, and the scan goes
//     on, so C:\Users stays plain text.
//
// Every byte no escape consumed is unescaped: '.' marks a regex only before
// '*', '+' or '?' (so mastodon.social stays plain); * + ? [ ] { } | ( ) mark
// one anywhere; '^' only at the start; '$' only at the end (so $5.00 stays
// plain).
//
// A text the unescaped bytes leave plain is a regex through its escapes only
// when the whole text compiles with regexp.Compile, so no text this function
// calls a regex through its escapes alone fails to compile. A text its
// unescaped bytes make a regex is a regex without a compile check.
//
// The page-source matchers call it once per element on every poll, so the
// compile check's verdict is cached per text (escapeCompiles); the scan
// itself allocates nothing.
func LooksLikeRegex(text string) bool {
	byEscape := false
	for i := 0; i < len(text); i++ {
		c := text[i]
		if c == '\\' {
			n, isRegex := scanEscape(text, i)
			if isRegex {
				byEscape = true
			}
			i += n - 1
			continue
		}
		switch c {
		case '.':
			if i+1 < len(text) {
				switch text[i+1] {
				case '*', '+', '?':
					return true
				}
			}
		case '*', '+', '?', '[', ']', '{', '}', '|', '(', ')':
			return true
		case '^':
			if i == 0 {
				return true
			}
		case '$':
			if i == len(text)-1 {
				return true
			}
		}
	}
	if !byEscape {
		return false
	}
	return escapeCompiles(text)
}

// compileVerdicts caches escapeCompiles by text, up to maxCompileVerdicts
// texts; a full cache starts again empty, so a long-running server that
// sees endless distinct selectors does not grow without bound.
var (
	compileVerdictsMu sync.Mutex
	compileVerdicts   = map[string]bool{}
)

const maxCompileVerdicts = 1024

// escapeCompiles reports whether text compiles with regexp.Compile,
// compiling each text once while it is cached.
func escapeCompiles(text string) bool {
	compileVerdictsMu.Lock()
	ok, found := compileVerdicts[text]
	compileVerdictsMu.Unlock()
	if found {
		return ok
	}
	_, err := regexp.Compile(text)
	compileVerdictsMu.Lock()
	if len(compileVerdicts) >= maxCompileVerdicts {
		compileVerdicts = map[string]bool{}
	}
	compileVerdicts[text] = err == nil
	compileVerdictsMu.Unlock()
	return err == nil
}

// JSRegexReadsAlike reports whether a JavaScript RegExp without the u flag
// reads every backslash escape in pattern as Go's RE2 does. The browser
// driver lets a text selector LooksLikeRegex calls a regex reach its
// JavaScript matchers only when it does: JavaScript reads an unknown letter
// escape as the letter itself, so `\Astart` would match any element
// containing "astart" and `\Qa.b\E` would look for "Qa.bE".
func JSRegexReadsAlike(pattern string) bool {
	return JSUnlikeEscape(pattern) == ""
}

// JSUnlikeEscape returns the first backslash escape in pattern that a
// JavaScript RegExp without the u flag reads differently from RE2, or "" when
// there is none. Read alike: an escaped ASCII byte that is not a letter or
// digit, \n \t \r \f \v \d \D \w \W \s \S \b \B, \x followed by two hex
// digits, and \0 not followed by a digit.
func JSUnlikeEscape(pattern string) string {
	for i := 0; i < len(pattern); i++ {
		if pattern[i] != '\\' || i+1 >= len(pattern) {
			continue
		}
		c := pattern[i+1]
		alike := false
		n := 2
		switch {
		case c < 0x80 && !isASCIIAlnum(c):
			alike = true
		case strings.IndexByte("ntrfvdDwWsSbB", c) >= 0:
			alike = true
		case c == 'x':
			alike = i+3 < len(pattern) && isHexDigit(pattern[i+2]) && isHexDigit(pattern[i+3])
			if alike {
				n = 4
			}
		case c == '0':
			alike = i+2 >= len(pattern) || !isDigit(pattern[i+2])
		}
		if !alike {
			return pattern[i : i+2]
		}
		i += n - 1
	}
	return ""
}

// scanEscape classifies the backslash escape starting at text[i] (a '\\'). It
// returns how many bytes the escape consumes, the backslash included, and
// whether the escape is one RE2 accepts.
func scanEscape(text string, i int) (int, bool) {
	if i+1 >= len(text) {
		return 1, false // trailing backslash
	}
	c := text[i+1]
	switch {
	case c < 0x80 && !isASCIIAlnum(c):
		return 2, true
	case c == 'p' || c == 'P' || c == 'x':
		if i+2 < len(text) && text[i+2] == '{' {
			for j := i + 3; j < len(text); j++ {
				if text[j] == '}' {
					return j - i + 1, true
				}
			}
			return len(text) - i, true
		}
		if i+2 < len(text) {
			next := text[i+2]
			if c == 'x' && isHexDigit(next) || c != 'x' && isASCIILetter(next) {
				return 3, true
			}
		}
		return 2, false
	case c == '0':
		return 2, true
	case c >= '1' && c <= '7':
		if i+2 < len(text) && text[i+2] >= '0' && text[i+2] <= '7' {
			return 3, true
		}
		return 2, false
	}
	switch c {
	case 'a', 'f', 't', 'n', 'r', 'v', 'd', 'D', 's', 'S', 'w', 'W', 'b', 'B', 'A', 'z', 'Q':
		return 2, true
	}
	return 2, false
}

func isASCIILetter(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func isDigit(c byte) bool {
	return c >= '0' && c <= '9'
}

func isASCIIAlnum(c byte) bool {
	return isASCIILetter(c) || isDigit(c)
}

func isHexDigit(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}
