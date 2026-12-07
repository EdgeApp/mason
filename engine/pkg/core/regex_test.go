package core

import (
	"fmt"
	"regexp"
	"testing"
)

func TestLooksLikeRegex(t *testing.T) {
	tests := []struct {
		text string
		want bool
	}{
		// Unescaped metacharacters (the drivers' former tables).
		{".+@.+", true},
		{".*hello.*", true},
		{".*wildcard", true},
		{".+wildcard", true},
		{".?optional", true},
		{"Hello.*", true},
		{"foo.+bar", true},
		{"test.?end", true},
		{"hello.*world", true},
		{"hello.+world", true},
		{"hello.?world", true},
		{"[a-z]+", true},
		{"[abc]", true},
		{"set[abc]", true},
		{"end]", true},
		{"^start", true},
		{"^anchor", true},
		{"^Start", true},
		{"end$", true},
		{"End$", true},
		{"a|b", true},
		{"alt|alt", true},
		{"a?b", true},
		{"a*b", true},
		{"a+b", true},
		{"a+b*c?", true},
		{"foo*bar", true},
		{"foo+bar", true},
		{"foo?bar", true},
		{"a{2,3}", true},
		{"{3}", true},
		{"{3,5}", true},
		{"(group)", true},
		{"group()", true},

		// Escaped metacharacters are regex syntax (#136).
		{`\.escaped`, true},
		{`\$0.00`, true},
		{`example\.com`, true},
		{`yet\.`, true},
		{`a\*b`, true},
		{`hello\.`, true},
		{`escaped\.dot`, true},

		// Plain text.
		{"", false},
		{"hello", false},
		{"hello world", false},
		{"Hello", false},
		{"Hello World", false},
		{"Hello_World", false},
		{"Login123", false},
		{"abc123", false},
		{"plain text", false},
		{"simple text", false},
		{"hello, world!", false},
		{"literal.dot", false},
		{"hello.world", false},
		{"no.special", false},
		{"a.b", false},
		{"mastodon.social", false},
		{"Join mastodon.social", false},
		{"user@example.com", false},
		{"v1.2.3", false},
		{"file.txt", false},
		{"www.google.com", false},
		{"middle$x", false},
		{"x^start", false},
		{"middle^caret", false},
		{"dollar$middle", false},
		{"$5.00", false},
		{"a^b", false},

		// RE2 backslash escapes are regex (EdgeApp/mason#20).
		{`Welcome to\nFinancial Freedom`, true},
		{`a\tb`, true},
		{`\s+`, true},
		{`\d{3}`, true},
		{`\d`, true},
		{`\D`, true},
		{`\w`, true},
		{`\W`, true},
		{`\S`, true},
		{`\bword\b`, true},
		{`\Bx`, true},
		{`\Astart`, true},
		{`end\z`, true},
		{`\pL`, true},
		{`\p{Greek}`, true},
		{`\PN`, true},
		{`\x41`, true},
		{`\x{263a}`, true},
		{`\Qa.b\E`, true},
		{`\0`, true},
		{`\12`, true},
		{`\!`, true},
		{`\-`, true},
		{`\_`, true},
		{`\\`, true},

		// Escapes RE2 rejects, and a trailing backslash, are plain.
		{`C:\Users`, false},
		{`\q`, false},
		{`\1`, false},
		{`\8`, false},
		{`\p`, false},
		{`\x`, false},
		{`abc\`, false},
		{`\é`, false},

		// The compile gate: a text regex by its escapes alone must compile.
		{`\pq`, false},
		{`\x4z`, false},
		{`\n\pq`, false},
		{`\p{Foo}`, false},
		{`\p{Greek`, false},
		{`\x{zz}`, false},
		{`\x{110000}`, false},
		{`price \p{Foo}`, false},
		{`\x{a|b}`, false},
		// Regex by an unescaped byte: no compile check.
		{`(\pq`, true},
		{`\p{Foo}+`, true},

		// Texts the end-to-end suites send.
		{"General", false},
		{"About", false},
		{"Text Button", false},
		{"Waiting for swipe", false},
		{"Network.*", true},
		{"(Network & internet|Search [Ss]ettings)", true},
	}

	for _, tc := range tests {
		if got := LooksLikeRegex(tc.text); got != tc.want {
			t.Errorf("LooksLikeRegex(%q) = %v, want %v", tc.text, got, tc.want)
		}
	}
}

// TestLooksLikeRegexMatchesRE2Escapes checks that, for every printable ASCII
// byte b but p, P, x and the digits (TestLooksLikeRegex's explicit rows), the
// classifier calls `x\<b>y` a regex exactly when RE2 compiles it.
func TestLooksLikeRegexMatchesRE2Escapes(t *testing.T) {
	for b := byte(' '); b <= '~'; b++ {
		if b == 'p' || b == 'P' || b == 'x' || b >= '0' && b <= '9' {
			continue
		}
		text := "x\\" + string(b) + "y"
		_, err := regexp.Compile(text)
		if got, want := LooksLikeRegex(text), err == nil; got != want {
			t.Errorf("LooksLikeRegex(%q) = %v, RE2 compiles it: %v", text, got, want)
		}
	}
}

// TestLooksLikeRegexCompilesATextOnce: the page-source matchers classify
// a selector once per element per poll, so a text that is a regex through
// its escapes alone is compiled once, not on every call.
func TestLooksLikeRegexCompilesATextOnce(t *testing.T) {
	const text = `Welcome to\nFinancial Freedom`
	if !LooksLikeRegex(text) {
		t.Fatalf("LooksLikeRegex(%q) = false", text)
	}
	if allocs := testing.AllocsPerRun(100, func() { LooksLikeRegex(text) }); allocs != 0 {
		t.Errorf("LooksLikeRegex(%q) allocated %v times per call once cached, want 0", text, allocs)
	}
	for i := 0; i < 2*maxCompileVerdicts; i++ {
		LooksLikeRegex(fmt.Sprintf(`row\d%d`, i))
	}
	compileVerdictsMu.Lock()
	n := len(compileVerdicts)
	compileVerdictsMu.Unlock()
	if n > maxCompileVerdicts {
		t.Errorf("cache holds %d texts, want at most %d", n, maxCompileVerdicts)
	}
}

// TestJSRegexReadsAlike checks which escapes a JavaScript RegExp without the u
// flag reads as RE2 does (EdgeApp/mason#20).
func TestJSRegexReadsAlike(t *testing.T) {
	for _, p := range []string{
		`Welcome to\nFinancial Freedom`, `\$0.00`, `\_x`, `a\tb`, `\s+`, `row\d+`,
		`\bword\b`, `\x41`, `\0`, `(abc`, `abc\`,
	} {
		if !JSRegexReadsAlike(p) {
			t.Errorf("JSRegexReadsAlike(%q) = false, want true", p)
		}
	}
	for p, escape := range map[string]string{
		`\Astart`:   `\A`,
		`end\z`:     `\z`,
		`\Qa.b\E`:   `\Q`,
		`\a`:        `\a`,
		`\pL`:       `\p`,
		`\p{Greek}`: `\p`,
		`\PN`:       `\P`,
		`\x{263a}`:  `\x`,
		`\x4`:       `\x`,
		`\01`:       `\0`,
		`\12`:       `\1`,
	} {
		if JSRegexReadsAlike(p) {
			t.Errorf("JSRegexReadsAlike(%q) = true, want false", p)
		}
		if got := JSUnlikeEscape(p); got != escape {
			t.Errorf("JSUnlikeEscape(%q) = %q, want %q", p, got, escape)
		}
	}
}
