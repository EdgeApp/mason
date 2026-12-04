package mason

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/urfave/cli/v2"

	engine "github.com/devicelab-dev/maestro-runner/pkg/cli"
	"github.com/devicelab-dev/maestro-runner/pkg/cli/hubcmd"
)

// The migration guide, docs/migrating-to-mason.md, tells a maestro-d client
// what to type instead. These tests hold it to the CLI: every mason command
// it names resolves in mason's tree with flags mason has, every row of its
// command map is what path() gives for a command maestro-d has, every
// maestro-d command has a row, and every link resolves.

const guidePath = "docs/migrating-to-mason.md"

// guidePointers are the files that must link to the guide.
var guidePointers = []string{"README.md", "engine/README.md", "engine/docs/daemon/README.md"}

// repoRoot walks up from dir to the directory holding go.work: the Mason
// checkout. The engine module used on its own has none.
func repoRoot(dir string) (string, error) {
	for d := dir; ; d = filepath.Dir(d) {
		if _, err := os.Stat(filepath.Join(d, "go.work")); err == nil {
			return d, nil
		}
		if filepath.Dir(d) == d {
			return "", errors.New("no go.work above " + dir + ": the guide lives in the Mason checkout, not the engine module")
		}
	}
}

// readGuide is the checkout's root and the guide's text, or a skip.
func readGuide(t *testing.T) (string, string) {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	root, err := repoRoot(wd)
	if err != nil {
		t.Skip(err)
	}
	b, err := os.ReadFile(filepath.Join(root, guidePath))
	if err != nil {
		t.Fatal(err)
	}
	return root, string(b)
}

// docCommand is one command a document names.
type docCommand struct {
	file string
	line int
	text string
}

func (c docCommand) String() string { return fmt.Sprintf("%s:%d: %s", c.file, c.line, c.text) }

// shellFences are the fence languages whose lines are commands.
var shellFences = []string{"sh", "bash", "shell", "zsh", "console"}

var assignment = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=\S*\s+`)

// codeSpans are a line's inline code spans, in order; in a table row, `\|`
// is a literal bar.
func codeSpans(line string) []string {
	spans, _ := codeSpanRanges(line)
	return spans
}

// codeSpanRanges is codeSpans with each span's byte range in line, its
// backticks included.
func codeSpanRanges(line string) (out []string, ranges [][2]int) {
	for i := 0; i < len(line); {
		if line[i] != '`' {
			i++
			continue
		}
		n := 0
		for i+n < len(line) && line[i+n] == '`' {
			n++
		}
		tick := strings.Repeat("`", n)
		end := -1
		for j := i + n; j < len(line); {
			k := strings.Index(line[j:], tick)
			if k < 0 {
				break
			}
			k += j
			if k+n < len(line) && line[k+n] == '`' {
				j = k + n + 1
				continue
			}
			end = k
			break
		}
		if end < 0 {
			break
		}
		span := line[i+n : end]
		if n > 1 {
			span = strings.TrimSpace(span)
		}
		if strings.HasPrefix(strings.TrimSpace(line), "|") {
			span = strings.ReplaceAll(span, `\|`, "|")
		}
		out = append(out, span)
		ranges = append(ranges, [2]int{i, end + n})
		i = end + n
	}
	return out, ranges
}

// fenced calls fn with each line of md, the 1-based line number and the
// language of the fence it is in ("" outside a fence; a fence line itself
// is not passed). A fence opens with three or more backticks or tildes and
// closes with a run of the same character at least as long, with nothing
// after it, as in CommonMark; a shorter or other run inside is content.
func fenced(md string, fn func(line string, n int, lang string, inFence bool)) {
	open, lang := "", ""
	for i, line := range strings.Split(md, "\n") {
		trimmed := strings.TrimSpace(line)
		if run := fenceRun(trimmed); run != "" {
			if open == "" {
				open, lang = run, strings.Fields(trimmed[len(run):] + " x")[0]
				if lang == "x" {
					lang = ""
				}
				continue
			}
			if run[0] == open[0] && len(run) >= len(open) && strings.TrimSpace(trimmed[len(run):]) == "" {
				open, lang = "", ""
				continue
			}
		}
		fn(line, i+1, lang, open != "")
	}
}

// fenceRun is the run of three or more backticks or tildes that s starts
// with, else "".
func fenceRun(s string) string {
	for _, c := range "`~" {
		if n := len(s) - len(strings.TrimLeft(s, string(c))); n >= 3 {
			return s[:n]
		}
	}
	return ""
}

// commandsIn is every mason command in md: each line of a shell fence that
// starts with `mason ` once a `$ ` prompt and leading NAME=value
// assignments are stripped, and each inline code span outside fences that
// starts with `mason `. A command word written a|b gives one command per
// alternative.
func commandsIn(file, md string) []docCommand {
	var out []docCommand
	add := func(n int, text string) {
		for _, alt := range alternatives(text) {
			out = append(out, docCommand{file: file, line: n, text: alt})
		}
	}
	var cont string
	last := 0
	fenced(md, func(line string, n int, lang string, inFence bool) {
		// fenced passes no fence line, so a gap in the line numbers is a
		// fence boundary: a continued line never runs into the next fence.
		if n != last+1 {
			cont = ""
		}
		last = n
		if inFence {
			if !slices.Contains(shellFences, lang) {
				return
			}
			s := strings.TrimSpace(line)
			if cont != "" {
				s = cont + " " + s
				cont = ""
			}
			if strings.HasSuffix(s, `\`) {
				cont = strings.TrimSuffix(s, `\`)
				return
			}
			s = strings.TrimPrefix(s, "$ ")
			for assignment.MatchString(s) {
				s = s[len(assignment.FindString(s)):]
			}
			if strings.HasPrefix(s, "mason ") {
				add(n, s)
			}
			return
		}
		for _, span := range codeSpans(line) {
			if strings.HasPrefix(span, "mason ") {
				add(n, span)
			}
		}
	})
	return out
}

// alternatives splits a command whose words are written a|b into one
// command per alternative; a word holding < or [ is a placeholder, never
// split.
func alternatives(text string) []string {
	toks := tokens(text)
	outs := [][]string{nil}
	for i, tok := range toks {
		if i < firstFlag(toks) && !tok.ph && strings.Contains(tok.text, "|") {
			var next [][]string
			for _, o := range outs {
				for _, alt := range strings.Split(tok.text, "|") {
					next = append(next, append(slices.Clone(o), alt))
				}
			}
			outs = next
			continue
		}
		for j := range outs {
			outs[j] = append(outs[j], tok.raw)
		}
	}
	var res []string
	for _, o := range outs {
		res = append(res, strings.Join(o, " "))
	}
	return res
}

// token is one word of a command: its text once quotes are removed, its
// raw form, and whether it is a placeholder (holds a <…>, or is a […]
// group that is not a flag's).
type token struct {
	text, raw string
	ph        bool
}

// closing is the index of the bracket that closes the one at s[i].
func closing(s string, i int) int {
	open, shut := s[i], byte('>')
	if open == '[' {
		shut = ']'
	}
	depth := 0
	for j := i; j < len(s); j++ {
		switch s[j] {
		case open:
			depth++
		case shut:
			depth--
			if depth == 0 {
				return j
			}
		}
	}
	return len(s) - 1
}

func isEllipsis(s string) bool { return s == "…" || s == "..." }

// tokens splits a command line. A <…> runs to its matching >, spaces
// included, and joins the characters around it into one placeholder
// token. A […] group starting with - is unwrapped into its own tokens
// (dropping a | between them); any other […] group is one placeholder. A
// bare …, or one right after ] or >, is dropped. Quotes are removed, so a
// quoted argument is one token.
func tokens(s string) []token {
	var out []token
	var cur, raw strings.Builder
	ph, open := false, false
	flush := func() {
		if open && !isEllipsis(raw.String()) {
			out = append(out, token{text: cur.String(), raw: raw.String(), ph: ph})
		}
		cur.Reset()
		raw.Reset()
		ph, open = false, false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == ' ' || c == '\t':
			flush()
		case c == '\'' || c == '"':
			end := strings.IndexByte(s[i+1:], c)
			if end < 0 {
				end = len(s) - i - 1
			}
			cur.WriteString(s[i+1 : i+1+end])
			raw.WriteString(s[i:min(i+2+end, len(s))])
			open = true
			i += end + 1
		case c == '<' && i+1 < len(s) && s[i+1] != ' ':
			j := closing(s, i)
			cur.WriteString(s[i : j+1])
			raw.WriteString(s[i : j+1])
			ph, open = true, true
			i = j
			i += skipEllipsis(s[i+1:])
		case c == '[' && !open:
			j := closing(s, i)
			inner := s[i+1 : j]
			if strings.HasPrefix(inner, "-") {
				for _, t := range tokens(inner) {
					if t.text != "|" {
						out = append(out, t)
					}
				}
			} else {
				out = append(out, token{text: s[i : j+1], raw: s[i : j+1], ph: true})
			}
			i = j
			i += skipEllipsis(s[i+1:])
		default:
			cur.WriteByte(c)
			raw.WriteByte(c)
			open = true
		}
	}
	flush()
	return out
}

// skipEllipsis is the length of a … or ... at the start of s.
func skipEllipsis(s string) int {
	for _, e := range []string{"…", "..."} {
		if strings.HasPrefix(s, e) {
			return len(e)
		}
	}
	return 0
}

// isFlag reports whether a token is a flag: -n or --name.
func isFlag(t token) bool {
	return !t.ph && len(t.text) > 1 && t.text[0] == '-' && t.text != "--"
}

// firstFlag is the index of the first flag or --, or len(toks): the
// command words come before it.
func firstFlag(toks []token) int {
	for i, t := range toks {
		if isFlag(t) || t.text == "--" {
			return i
		}
	}
	return len(toks)
}

// cliTree is an app a document's commands are walked in.
type cliTree struct {
	app   *cli.App
	flags []cli.Flag
	// deviceGroup is the group whose first word is a device id (mason's
	// device), or "".
	deviceGroup string
	// aliases are the first words that hand the rest of the line to
	// another binary's tree: maestro-d hub runs maestro-d-hub.
	aliases map[string]cliTree
}

func masonTree() cliTree {
	app, flags := newApp()
	return cliTree{app: app, flags: flags, deviceGroup: "device"}
}

// maestroDTree is maestro-d's own app. Building it sets the process's
// daemon brand to maestro-d's; building mason's app again at once puts
// mason's brand back before any caller runs a command.
func maestroDTree() cliTree {
	app := engine.NewApp(engine.MaestroD)
	newApp()
	return cliTree{app: app, flags: app.Flags, aliases: map[string]cliTree{"hub": hubTree()}}
}

// hubTree is maestro-d-hub's app, as cmd/maestro-d-hub builds it.
func hubTree() cliTree {
	app := &cli.App{Name: "maestro-d-hub", Commands: hubcmd.Commands(engine.HubDriverDeps)}
	return cliTree{app: app, flags: app.Flags}
}

// helpFlag finds the flags a help text names.
var helpFlag = regexp.MustCompile(`(?:^|[^\w-])(--?[A-Za-z][\w-]*)`)

func helpFlags(c *cli.Command) []string {
	var out []string
	for _, m := range helpFlag.FindAllStringSubmatch(c.Usage+"\n"+c.UsageText+"\n"+c.Description, -1) {
		out = append(out, strings.TrimLeft(m[1], "-"))
	}
	return out
}

// usageLines are a command's usage lines, as word lists: each line of its
// UsageText that, trimmed, starts `<app> <command> `, with a depth-0 ` | `
// splitting it into alternatives.
func usageLines(app string, c *cli.Command) [][]token {
	var out [][]token
	prefix := app + " " + c.Name + " "
	for _, line := range strings.Split(c.UsageText, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, prefix) {
			continue
		}
		alts := splitBars(line)
		first := tokens(alts[0])
		var lead []string
		for _, t := range first {
			if isFlag(t) || t.text == "--" || t.ph {
				break
			}
			lead = append(lead, t.raw)
		}
		out = append(out, words(first))
		for _, alt := range alts[1:] {
			if strings.HasPrefix(alt, app+" ") {
				out = append(out, words(tokens(alt)))
				continue
			}
			out = append(out, words(tokens(strings.Join(lead, " ")+" "+alt)))
			if len(lead) > 2 {
				out = append(out, words(tokens(strings.Join(lead[:len(lead)-1], " ")+" "+alt)))
			}
		}
	}
	return out
}

// splitBars splits s at each ` | ` outside every […] and <…>.
func splitBars(s string) []string {
	var out []string
	depth, start := 0, 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '[', '<':
			depth++
		case ']', '>':
			depth = max(depth-1, 0)
		case '|':
			if depth == 0 && i > 0 && s[i-1] == ' ' && i+1 < len(s) && s[i+1] == ' ' {
				out = append(out, strings.TrimSpace(s[start:i]))
				start = i + 1
			}
		}
	}
	return append(out, strings.TrimSpace(s[start:]))
}

func words(toks []token) []token { return toks[:firstFlag(toks)] }

// matchUsage reports whether a command's words (after the command's own
// name) agree with some usage line's words (after <app> <command>).
func matchUsage(got []token, lines [][]token) bool {
	for _, line := range lines {
		want := line[min(2, len(line)):]
		ok := true
		for i := 0; i < len(got) && i < len(want); i++ {
			if !got[i].ph && !want[i].ph && got[i].text != want[i].text {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

func subcommand(cmds []*cli.Command, name string) *cli.Command {
	for _, c := range cmds {
		if slices.Contains(c.Names(), name) {
			return c
		}
	}
	return nil
}

// walk resolves a command line in the tree: its words to commands, then
// each flag before -- to a flag of the app, of the resolved commands, or
// one their help names.
func (tr cliTree) walk(text string) error {
	toks := tokens(text)
	if len(toks) == 0 || toks[0].text != tr.app.Name {
		return fmt.Errorf("not a %s command", tr.app.Name)
	}
	ws := words(toks)[1:]
	cmds := tr.app.Commands
	var path []*cli.Command
	for i := 0; i < len(ws); i++ {
		var cur *cli.Command
		if len(path) > 0 {
			cur = path[len(path)-1]
		}
		if cur != nil && (cur.SkipFlagParsing || len(cur.Subcommands) == 0) {
			if lines := usageLines(tr.app.Name, cur); cur.SkipFlagParsing && len(lines) > 0 && !matchUsage(ws[i:], lines) {
				return fmt.Errorf("unknown word %q for %s %s", firstMismatch(ws[i:], lines), tr.app.Name, cur.Name)
			}
			break
		}
		if cur != nil && cur.Name == tr.deviceGroup && len(path) == 1 && i == 1 {
			continue // the device id
		}
		w := ws[i]
		if w.ph {
			// A placeholder matches any subcommand: its flags are any of theirs.
			path = append(path, &cli.Command{Name: w.text, Subcommands: nil, Flags: allFlags(cmds), Description: allHelp(cmds)})
			break
		}
		c := subcommand(cmds, w.text)
		if c == nil {
			return fmt.Errorf("unknown word %q", w.text)
		}
		if sub, ok := tr.aliases[c.Name]; ok && len(path) == 0 {
			rest := []string{sub.app.Name}
			for _, t := range toks[i+2:] {
				rest = append(rest, t.raw)
			}
			return sub.walk(strings.Join(rest, " "))
		}
		path = append(path, c)
		cmds = c.Subcommands
	}
	known := map[string]bool{}
	for _, f := range tr.flags {
		for _, n := range f.Names() {
			known[n] = true
		}
	}
	for _, c := range path {
		for _, f := range c.Flags {
			for _, n := range f.Names() {
				known[n] = true
			}
		}
		for _, n := range helpFlags(c) {
			known[n] = true
		}
	}
	for _, t := range toks {
		if t.text == "--" {
			break
		}
		if isFlag(t) {
			name, _, _ := strings.Cut(strings.TrimLeft(t.text, "-"), "=")
			if !known[name] {
				flag, _, _ := strings.Cut(t.text, "=")
				return fmt.Errorf("unknown flag %q", flag)
			}
		}
	}
	return nil
}

// firstMismatch is the first word that no usage line takes, for the
// failure message.
func firstMismatch(got []token, lines [][]token) string {
	best, at := "", -1
	for _, line := range lines {
		want := line[min(2, len(line)):]
		for i := 0; i < len(got) && i < len(want); i++ {
			if !got[i].ph && !want[i].ph && got[i].text != want[i].text {
				if i > at {
					best, at = got[i].text, i
				}
				break
			}
		}
	}
	return best
}

func allFlags(cmds []*cli.Command) []cli.Flag {
	var out []cli.Flag
	for _, c := range cmds {
		out = append(out, c.Flags...)
	}
	return out
}

func allHelp(cmds []*cli.Command) string {
	var b strings.Builder
	for _, c := range cmds {
		b.WriteString(c.Usage + "\n" + c.UsageText + "\n" + c.Description + "\n")
	}
	return b.String()
}

// checkCommands walks every mason command of each file and returns how
// many it walked in each; a file that names none fails, so a document whose
// commands all sit in an unread fence cannot pass with nothing checked.
func checkCommands(tr cliTree, files map[string]string) (walked map[string]int, errs []error) {
	walked = map[string]int{}
	for _, name := range sortedKeys(files) {
		cmds := commandsIn(name, files[name])
		walked[name] = len(cmds)
		if len(cmds) == 0 {
			errs = append(errs, fmt.Errorf("%s: no mason command found", name))
		}
		for _, c := range cmds {
			if err := tr.walk(c.text); err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", c, err))
			}
		}
	}
	return walked, errs
}

func sortedKeys(m map[string]string) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

// migrationDocs is MASON_MIGRATION_DOCS as the test binary started with it.
// It is read at package initialisation because testhome.Main unsets every
// MASON_* variable before any test runs.
var migrationDocs = os.Getenv("MASON_MIGRATION_DOCS")

// extraDocs are the files docs names (space-separated paths or globs, as
// MASON_MIGRATION_DOCS gives them).
func extraDocs(t *testing.T, docs string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, pat := range strings.Fields(docs) {
		matches, err := filepath.Glob(pat)
		if err != nil || len(matches) == 0 {
			t.Errorf("MASON_MIGRATION_DOCS: %s matches no file", pat)
			continue
		}
		for _, m := range matches {
			b, err := os.ReadFile(m)
			if err != nil {
				t.Error(err)
				continue
			}
			out[m] = string(b)
		}
	}
	return out
}

func TestMigrationDocCommands(t *testing.T) {
	cleanEnv(t)
	_, guide := readGuide(t)
	files := extraDocs(t, migrationDocs)
	files[guidePath] = guide
	walked, errs := checkCommands(masonTree(), files)
	for _, err := range errs {
		t.Error(err)
	}
	for _, name := range sortedKeys(files) {
		t.Logf("%s: %d mason commands walked", name, walked[name])
	}
}

var (
	heading       = regexp.MustCompile(`^(#{1,6})\s+(.*?)\s*#*\s*$`)
	sectionNumber = regexp.MustCompile(`^\d+\.\s*`)
)

// numbered is a line of a document with its 1-based number.
type numbered struct {
	n    int
	text string
}

// section is the lines outside fences of the section whose heading text,
// after its number, is title, up to the next heading of its level or
// above, and the heading's line number; ok is false when there is none.
func section(md, title string) (lines []numbered, at int, ok bool) {
	level := 0
	fenced(md, func(line string, n int, _ string, inFence bool) {
		if inFence || level < 0 {
			return
		}
		if m := heading.FindStringSubmatch(line); m != nil {
			if level > 0 && len(m[1]) <= level {
				level = -1
				return
			}
			if level == 0 && sectionNumber.ReplaceAllString(m[2], "") == title {
				level, at, ok = len(m[1]), n, true
				return
			}
		}
		if level > 0 {
			lines = append(lines, numbered{n, line})
		}
	})
	return lines, at, ok
}

// mapRow is one row of the command map: its line, the left cell's spans
// and the right cell's text and first span.
type mapRow struct {
	line  int
	left  []string
	right string
	first string
}

// cells splits a table row at bars outside code spans and \|.
func cells(row string) []string {
	row = strings.TrimSpace(row)
	row = strings.TrimSuffix(strings.TrimPrefix(row, "|"), "|")
	var out []string
	var cur strings.Builder
	inCode := false
	for i := 0; i < len(row); i++ {
		c := row[i]
		switch {
		case c == '\\' && i+1 < len(row) && row[i+1] == '|':
			cur.WriteString(`\|`)
			i++
		case c == '`':
			inCode = !inCode
			cur.WriteByte(c)
		case c == '|' && !inCode:
			out = append(out, strings.TrimSpace(cur.String()))
			cur.Reset()
		default:
			cur.WriteByte(c)
		}
	}
	return append(out, strings.TrimSpace(cur.String()))
}

// commandMap is the rows of the first table in the guide's "Command map"
// section.
func commandMap(md string) ([]mapRow, error) {
	lines, at, ok := section(md, "Command map")
	if !ok {
		return nil, errors.New(`the guide has no "Command map" section`)
	}
	var rows []mapRow
	seen := 0
	for _, l := range lines {
		line := l.text
		if !strings.HasPrefix(strings.TrimSpace(line), "|") {
			if seen > 0 {
				break
			}
			continue
		}
		seen++
		if seen <= 2 {
			continue // the header and its rule
		}
		cs := cells(line)
		if len(cs) < 2 {
			continue
		}
		r := mapRow{line: l.n, left: codeSpans("| " + cs[0]), right: cs[1]}
		if spans := codeSpans("| " + cs[1]); len(spans) > 0 {
			r.first = spans[0]
		}
		rows = append(rows, r)
	}
	if seen == 0 {
		return nil, fmt.Errorf(`line %d: the "Command map" section holds no table`, at)
	}
	return rows, nil
}

// checkCommandMap compares each row whose left side starts `maestro-d `
// with maestro-d's tree and path(), and fails for each maestro-d command
// no row covers.
func checkCommandMap(md string, maestroD cliTree) []error {
	rows, err := commandMap(md)
	if err != nil {
		return []error{err}
	}
	var errs []error
	covered := map[string]bool{}
	oneShots := false
	for _, r := range rows {
		// Each maestro-d span of the row, and each bare word after one (its
		// last word swapped), is a command walked in maestro-d's tree and
		// counted as covered, whatever the row's first span is.
		var paths [][]string
		var texts []string
		for _, span := range r.left {
			switch {
			case strings.HasPrefix(span, "maestro-d "):
				paths = append(paths, textsOf(words(tokens(span))[1:]))
				texts = append(texts, span)
			case len(paths) > 0 && !strings.Contains(span, " "):
				last := slices.Clone(paths[len(paths)-1])
				if len(last) == 0 {
					continue
				}
				last[len(last)-1] = span
				paths = append(paths, last)
				texts = append(texts, "maestro-d "+strings.Join(last, " "))
			}
		}
		first := len(r.left) > 0 && strings.HasPrefix(r.left[0], "maestro-d ")
		for i, p := range paths {
			if len(p) == 0 {
				continue
			}
			if i == 0 && first && isOneShot(p[0]) {
				oneShots = true
			}
			covered[p[0]] = true
			if err := maestroD.walk(texts[i]); err != nil {
				errs = append(errs, fmt.Errorf("line %d: %s: %w", r.line, texts[i], err))
			}
		}
		if !first || strings.HasPrefix(r.right, "None") {
			continue
		}
		var args []string
		for _, tok := range tokens(r.left[0])[1:] {
			args = append(args, tok.raw)
		}
		if want := "mason " + path(strings.Join(args, " ")); r.first != want {
			errs = append(errs, fmt.Errorf("line %d: %s is %q, not %q", r.line, r.left[0], want, r.first))
		}
	}
	for _, c := range maestroD.app.Commands {
		if c.Hidden || c.Name == "help" || covered[c.Name] || (oneShots && isOneShot(c.Name)) {
			continue
		}
		errs = append(errs, fmt.Errorf("maestro-d %s has no row in the command map", c.Name))
	}
	return errs
}

func textsOf(toks []token) []string {
	var out []string
	for _, t := range toks {
		out = append(out, t.text)
	}
	return out
}

func TestMigrationDocCommandMap(t *testing.T) {
	cleanEnv(t)
	_, guide := readGuide(t)
	md := maestroDTree()
	for _, err := range checkCommandMap(guide, md) {
		t.Error(err)
	}
	rows, _ := commandMap(guide)
	t.Logf("%d command map rows checked against maestro-d's %d commands", len(rows), len(md.app.Commands))
}

// slug is GitHub's anchor for a heading: lower case, every character but
// letters, digits, spaces, - and _ dropped, spaces to -.
func slug(h string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(h) {
		switch {
		case r == ' ':
			b.WriteByte('-')
		case r == '-' || r == '_' || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r > 127 && isLetter(r):
			b.WriteRune(r)
		}
	}
	return b.String()
}

func isLetter(r rune) bool { return strings.ToLower(string(r)) != strings.ToUpper(string(r)) }

// anchors are a Markdown file's heading slugs, with GitHub's -1, -2 … for
// repeats.
func anchors(md string) map[string]bool {
	out := map[string]bool{}
	count := map[string]int{}
	fenced(md, func(line string, _ int, _ string, inFence bool) {
		if inFence {
			return
		}
		if m := heading.FindStringSubmatch(line); m != nil {
			s := slug(m[2])
			if n := count[s]; n > 0 {
				out[fmt.Sprintf("%s-%d", s, n)] = true
			} else {
				out[s] = true
			}
			count[s]++
		}
	})
	return out
}

var (
	mdLink = regexp.MustCompile(`\[[^\]]*\]\(([^)\s]+)\)`)
	scheme = regexp.MustCompile(`^[a-z]+:`)
)

// links are the relative links of a Markdown file, outside fences and code
// spans, with their lines.
func links(md string) []docCommand {
	var out []docCommand
	fenced(md, func(line string, n int, _ string, inFence bool) {
		if inFence {
			return
		}
		_, ranges := codeSpanRanges(line)
		for i := len(ranges) - 1; i >= 0; i-- {
			line = line[:ranges[i][0]] + line[ranges[i][1]:]
		}
		for _, m := range mdLink.FindAllStringSubmatch(line, -1) {
			if !scheme.MatchString(m[1]) {
				out = append(out, docCommand{line: n, text: m[1]})
			}
		}
	})
	return out
}

// checkLinks resolves each relative link of file (a path under root) to a
// file, and each #anchor into a Markdown file to one of its headings.
func checkLinks(root, file, md string) []error {
	var errs []error
	for _, l := range links(md) {
		target, anchor, _ := strings.Cut(l.text, "#")
		path := filepath.Join(root, file)
		if target != "" {
			path = filepath.Join(root, filepath.Dir(file), target)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			errs = append(errs, fmt.Errorf("%s:%d: %s does not resolve", file, l.line, l.text))
			continue
		}
		if anchor != "" && strings.HasSuffix(path, ".md") && !anchors(string(b))[anchor] {
			errs = append(errs, fmt.Errorf("%s:%d: %s names no heading", file, l.line, l.text))
		}
	}
	return errs
}

// checkPointer fails unless file (a path under root) holds a relative
// link that resolves to the guide.
func checkPointer(root, file, md string) error {
	want := filepath.Join(root, guidePath)
	for _, l := range links(md) {
		target, _, _ := strings.Cut(l.text, "#")
		if target != "" && filepath.Join(root, filepath.Dir(file), target) == want {
			return nil
		}
	}
	return fmt.Errorf("%s has no link to %s", file, guidePath)
}

func TestMigrationDocLinks(t *testing.T) {
	root, guide := readGuide(t)
	for _, err := range checkLinks(root, guidePath, guide) {
		t.Error(err)
	}
	for _, p := range guidePointers {
		b, err := os.ReadFile(filepath.Join(root, p))
		if err != nil {
			t.Fatal(err)
		}
		if err := checkPointer(root, p, string(b)); err != nil {
			t.Error(err)
		}
	}
}

// fence wraps lines in a fence of lang.
func fence(lang string, lines ...string) string {
	return "```" + lang + "\n" + strings.Join(lines, "\n") + "\n```\n"
}

func commandTexts(cmds []docCommand) []string {
	var out []string
	for _, c := range cmds {
		out = append(out, c.text)
	}
	return out
}

func TestMigrationDocCommandsIn(t *testing.T) {
	for _, tc := range []struct {
		name, md string
		want     []string
	}{
		{"prompt", fence("sh", "$ mason lease --device mock-1@node-a --ttl 5m"), []string{"mason lease --device mock-1@node-a --ttl 5m"}},
		{"assignment", fence("sh", "MASON_DAEMON=x mason daemon status"), []string{"mason daemon status"}},
		{"js fence", fence("js", "$ mason lease --device mock-1@node-a --ttl 5m", "MASON_DAEMON=x mason daemon status"), nil},
		{"no language", fence("", "mason daemon status"), nil},
		{"alternatives", "Use `mason machine address claim|release` here.", []string{"mason machine address claim", "mason machine address release"}},
		{"placeholder bar", "`mason targets default <name> [test|builds]`", []string{"mason targets default <name> [test|builds]"}},
		{"prose", "Run mason daemon status to see it.", nil},
		{"bash", fence("bash", "mason daemon ps"), []string{"mason daemon ps"}},
		{"shell", fence("shell", "mason daemon ps"), []string{"mason daemon ps"}},
		{"zsh", fence("zsh", "mason daemon ps"), []string{"mason daemon ps"}},
		{"console", fence("console", "$ mason daemon ps"), []string{"mason daemon ps"}},
		{"continued", fence("sh", `mason lease --device mock-1 \`, "  --ttl 5m"), []string{"mason lease --device mock-1 --ttl 5m"}},
		// review 2.harness-review.5: a continued last line ends with its fence.
		{"continued across fences", fence("sh", `npm install foo \`) + fence("sh", "mason daemon ps"), []string{"mason daemon ps"}},
		{"continued into a js fence", fence("sh", `npm install foo \`) + fence("js", "x") + fence("sh", "mason daemon ps"), []string{"mason daemon ps"}},
		{"tilde fence", "~~~sh\nmason daemon ps\n~~~\n", []string{"mason daemon ps"}},
		{"longer fence", "````sh\nmason daemon ps\n```\nmason daemon status\n````\n", []string{"mason daemon ps", "mason daemon status"}},
		{"other character", "```sh\nmason daemon ps\n~~~\nmason daemon status\n```\n", []string{"mason daemon ps", "mason daemon status"}},
		{"closing fence with text", "```sh\nmason daemon ps\n``` sh\nmason daemon status\n```\n", []string{"mason daemon ps", "mason daemon status"}},
		{"bare mason", "`mason` does not answer to `hub`", nil},
		{"table bar", "| `mason test flow.yaml --build <run id\\|branch>` | x |", []string{"mason test flow.yaml --build <run id|branch>"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := commandTexts(commandsIn("doc.md", tc.md)); !slices.Equal(got, tc.want) {
				t.Errorf("commandsIn = %q, want %q", got, tc.want)
			}
		})
	}
	if got := commandsIn("doc.md", "# T\n\n"+fence("sh", "true", "mason daemon ps")); len(got) != 1 || got[0].line != 5 {
		t.Errorf("line = %v, want 5", got)
	}
}

func TestMigrationDocNoCommands(t *testing.T) {
	cleanEnv(t)
	tr := masonTree()
	if _, errs := checkCommands(tr, map[string]string{"skill.md": fence("bash", "mason daemon ps")}); len(errs) != 0 {
		t.Errorf("a bash fence's commands: %v", errs)
	}
	for _, md := range []string{fence("js", "await mason.attach({})"), "No commands here.\n"} {
		_, errs := checkCommands(tr, map[string]string{"empty.md": md})
		if len(errs) != 1 || !strings.Contains(errs[0].Error(), "empty.md: no mason command") {
			t.Errorf("%q: %v", md, errs)
		}
	}
}

func TestMigrationDocRefusedSpellings(t *testing.T) {
	cleanEnv(t)
	tr := masonTree()
	const ok = "`mason` does not answer to `hub`, `wda` or a one-shot such as `tapOn` straight after it.\n\n" +
		"Run `mason daemon ps`.\n"
	if _, errs := checkCommands(tr, map[string]string{"g.md": ok}); len(errs) != 0 {
		t.Errorf("refused words written alone: %v", errs)
	}
	for word, md := range map[string]string{
		"tapOn": strings.Replace(ok, "`tapOn`", "`mason tapOn`", 1),
		"wda":   strings.Replace(ok, "`wda`", "`mason wda version`", 1),
		"hub":   strings.Replace(ok, "`hub`", "`mason hub`", 1),
	} {
		_, errs := checkCommands(tr, map[string]string{"g.md": md})
		if len(errs) != 1 || !strings.Contains(errs[0].Error(), fmt.Sprintf("%q", word)) || !strings.Contains(errs[0].Error(), "g.md:1") {
			t.Errorf("%s: %v", word, errs)
		}
	}
}

func TestMigrationDocWalk(t *testing.T) {
	cleanEnv(t)
	tr := masonTree()
	for _, cmd := range []string{
		"mason device <id> tapOn Login",
		"mason device <id> <command>",
		"mason device <tv>@<hub mesh name> pressKey <key>",
		"mason devices list --location cloud",
		"mason devices <verb>",
		"mason machine create ubuntu@'>=24.04' --ttl 4h --address-pair-name pair-1.example.com",
		"mason machine address claim <id>",
		"mason machine address claim <id> …",
		"mason machine snapshot <id> --stop",
		"mason cluster mesh --data <dir>",
		"mason settings set <area> --file <json>",
		"mason targets default <name>",
		"mason targets default <name> [test|builds]",
		"mason cloud accounts add --provider aws",
		"mason cloud devicefarm set --account <id>",
		"mason storage create --region nyc3 --target docs",
		"mason screenshot out.png --device mock-1@node-a --target docs",
		"mason ssh <id> -- ls -la",
		"mason login <origin> [--name <target>] [--pin <pin>]",
		"mason test flow.yaml --build <run id|branch>",
		"mason version",
	} {
		if err := tr.walk(cmd); err != nil {
			t.Errorf("%s: %v", cmd, err)
		}
	}
	for cmd, word := range map[string]string{
		"mason device mock-1 frobnicate":    "frobnicate",
		"mason machine frobnicate":          "frobnicate",
		"mason cluster frobnicate":          "frobnicate",
		"mason targets frobnicate":          "frobnicate",
		"mason lease --nope":                "--nope",
		"mason login <origin> [--nope <x>]": "--nope",
		"mason hub":                         "hub",
		"mason wda version":                 "wda",
		"mason tapOn Login":                 "tapOn",
	} {
		err := tr.walk(cmd)
		if err == nil || !strings.Contains(err.Error(), fmt.Sprintf("%q", word)) {
			t.Errorf("%s: %v, want one naming %s", cmd, err, word)
		}
	}
}

func TestMigrationDocTokens(t *testing.T) {
	for in, want := range map[string][]string{
		"mason device <tv>@<hub mesh name> pressKey <key>":     {"mason", "device", "<tv>@<hub mesh name>", "pressKey", "<key>"},
		"mason login <origin> [--name <target>] [--pin <pin>]": {"mason", "login", "<origin>", "--name", "<target>", "--pin", "<pin>"},
		"mason targets default <name> [test|builds]":           {"mason", "targets", "default", "<name>", "[test|builds]"},
		"mason machine address claim <id> …":                   {"mason", "machine", "address", "claim", "<id>"},
		"mason machine snapshot <id> [--live | --stop]":        {"mason", "machine", "snapshot", "<id>", "--live", "--stop"},
		"mason x [--label <label>]... mock-1@<m> 'a b'":        {"mason", "x", "--label", "<label>", "mock-1@<m>", "a b"},
	} {
		if got := textsOf(tokens(in)); !slices.Equal(got, want) {
			t.Errorf("tokens(%q) = %q, want %q", in, got, want)
		}
	}
	toks := tokens("mason device <tv>@<hub mesh name> x")
	if !toks[2].ph || toks[3].ph {
		t.Errorf("placeholders: %+v", toks)
	}
}

func TestMigrationDocUsageLines(t *testing.T) {
	stub := cliTree{app: &cli.App{Name: "mason", Commands: []*cli.Command{{
		Name:            "machine",
		SkipFlagParsing: true,
		UsageText:       "mason machine list [--all]\n   mason machine create <platform> [--ttl <d>]",
	}}}}
	if err := stub.walk("mason machine create x --ttl 1h"); err != nil {
		t.Errorf("an indented usage line: %v", err)
	}
	if err := stub.walk("mason machine frobnicate"); err == nil {
		t.Error("mason machine frobnicate resolved")
	}
	if got := splitBars("mason machine snapshot <id> [--live | --stop]"); len(got) != 1 {
		t.Errorf("split inside brackets: %q", got)
	}
	if got := splitBars("mason runs list [--target <name> | --data <dir>]"); len(got) != 1 {
		t.Errorf("split inside brackets: %q", got)
	}
	if got := splitBars("mason cloud devicefarm [--json] | set --account <id>|--off"); len(got) != 2 {
		t.Errorf("split at depth 0: %q", got)
	}
}

// mapDoc is a guide holding a command map with rows, and more after it.
func mapDoc(rows []string, after string) string {
	return "# Guide\n\n## 4. Command map\n\n| maestro-d | mason |\n| --- | --- |\n" + strings.Join(rows, "\n") + "\n\n" + after
}

// mapErrors are checkCommandMap's errors on md, other than coverage.
func mapErrors(md string, tr cliTree) []error {
	var out []error
	for _, err := range checkCommandMap(md, tr) {
		if !strings.Contains(err.Error(), "has no row") {
			out = append(out, err)
		}
	}
	return out
}

func TestMigrationDocCommandMapRows(t *testing.T) {
	cleanEnv(t)
	tr := maestroDTree()
	for _, row := range []string{
		"| `maestro-d tapOn Login` (any one-shot) | `mason device <id> tapOn Login` |",
		"| `maestro-d device list` | `mason devices list` |",
		"| `maestro-d device list`, `catalog` | `mason devices list`, … |",
		"| `maestro-d start` | `mason daemon start` |",
		"| `maestro-d devicefarm account` | None: gone |",
		"| `maestro-d devicefarm …` | None: gone |",
		"| `maestro-d-hub start` | `mason frobnicate` |",
		"| `maestro-d test flow.yaml` | `mason test flow.yaml`; more |",
		"| `maestro-d-hub start`, `maestro-d hub service install` | None: gone |",
	} {
		if errs := mapErrors(mapDoc([]string{row}, ""), tr); len(errs) != 0 {
			t.Errorf("%s: %v", row, errs)
		}
	}
	for row, want := range map[string]string{
		"| `maestro-d start` | `mason start` |":                  `"mason daemon start"`,
		"| `maestro-d frobnicate` | `mason frobnicate` |":        `"frobnicate"`,
		"| `maestro-d devicefarm frobnicate` | None: gone |":     `"frobnicate"`,
		"| `maestro-d device list`, `frobnicate` | None: gone |": `"frobnicate"`,
		// review 2.harness-review.6: a maestro-d span after a first span
		// that is not one is walked too.
		"| `maestro-d-hub start`, `maestro-d hub servce install` | None: gone |": `"servce"`,
	} {
		errs := mapErrors(mapDoc([]string{row}, ""), tr)
		if len(errs) != 1 || !strings.Contains(errs[0].Error(), want) || !strings.Contains(errs[0].Error(), "line 7") {
			t.Errorf("%s: %v, want one naming %s at line 7", row, errs, want)
		}
	}
}

func TestMigrationDocCommandMapScope(t *testing.T) {
	cleanEnv(t)
	tr := maestroDTree()
	later := "## 10. What Mason 2.0 removed or changed\n\n| Change | x |\n| --- | --- |\n| `maestro-d wda version` | `mason` has no `wda` |\n"
	if errs := mapErrors(mapDoc([]string{"| `maestro-d device list` | `mason devices list` |"}, later), tr); len(errs) != 0 {
		t.Errorf("a later table is compared: %v", errs)
	}
	var wda bool
	for _, err := range checkCommandMap(mapDoc([]string{"| `maestro-d device list` | `mason devices list` |"}, later), tr) {
		wda = wda || strings.Contains(err.Error(), "maestro-d wda has no row")
	}
	if !wda {
		t.Error("a wda row in a later table covers wda")
	}
	if errs := checkCommandMap("# Guide\n\n## 4. Command map\n\nNo table.\n\n## 5. Next\n\n| a | b |\n| - | - |\n", tr); len(errs) != 1 || !strings.Contains(errs[0].Error(), `"Command map" section holds no table`) {
		t.Errorf("no table: %v", errs)
	}
	if errs := checkCommandMap("# Guide\n\n## 4. Commands\n", tr); len(errs) != 1 || !strings.Contains(errs[0].Error(), `no "Command map" section`) {
		t.Errorf("no section: %v", errs)
	}
}

func TestMigrationDocCommandMapCoverage(t *testing.T) {
	cleanEnv(t)
	_, guide := readGuide(t)
	tr := maestroDTree()
	without := func(marker string) string {
		var keep []string
		for _, l := range strings.Split(guide, "\n") {
			if !strings.Contains(l, marker) {
				keep = append(keep, l)
			}
		}
		return strings.Join(keep, "\n")
	}
	for marker, name := range map[string]string{
		"| `maestro-d wda version`": "maestro-d wda has no row",
		"| `maestro-d devices` |":   "maestro-d devices has no row",
		"(any one-shot)":            "maestro-d tapOn has no row",
	} {
		var found bool
		for _, err := range checkCommandMap(without(marker), tr) {
			found = found || strings.Contains(err.Error(), name)
			if strings.Contains(err.Error(), "lease-file-update") || strings.Contains(err.Error(), "maestro-d help") {
				t.Errorf("a hidden command needs a row: %v", err)
			}
		}
		if !found {
			t.Errorf("without %s: no %q", marker, name)
		}
	}
	covers := mapDoc([]string{
		"| `maestro-d tapOn Login` (any one-shot) | `mason device <id> tapOn Login` |",
		"| `maestro-d run`, `get` | `mason device <id> run` |",
		"| `maestro-d device list`, `catalog` | `mason devices list` |",
	}, "")
	missing := map[string]bool{}
	for _, err := range checkCommandMap(covers, tr) {
		missing[strings.Fields(err.Error())[1]] = true
	}
	for _, c := range tr.app.Commands {
		if isOneShot(c.Name) && missing[c.Name] {
			t.Errorf("the one-shot row does not cover %s", c.Name)
		}
	}
	for _, name := range []string{"run", "get", "device"} {
		if missing[name] {
			t.Errorf("%s is not covered", name)
		}
	}
	if !missing["set"] {
		t.Error("set is covered with no row")
	}
}

func TestMigrationDocSlug(t *testing.T) {
	for h, want := range map[string]string{
		"18. Test devices":                          "18-test-devices",
		"9. Cloud accounts, pools, hosts and nodes": "9-cloud-accounts-pools-hosts-and-nodes",
		"mason ssh, mason scp and mason ssh-config": "mason-ssh-mason-scp-and-mason-ssh-config",
		"16. Routes outside `/api/v2/`":             "16-routes-outside-apiv2",
		"20. Test machines and the SSH relay":       "20-test-machines-and-the-ssh-relay",
	} {
		if got := slug(h); got != want {
			t.Errorf("slug(%q) = %q, want %q", h, got, want)
		}
	}
	if a := anchors("## A\n\n```sh\n## not a heading\n```\n\n## A\n"); !a["a"] || !a["a-1"] || a["not-a-heading"] {
		t.Errorf("anchors = %v", a)
	}
}

func TestMigrationDocLinkChecks(t *testing.T) {
	root := t.TempDir()
	for name, body := range map[string]string{
		"docs/api.md":   "# API\n\n## 18. Test devices\n",
		guidePath:       "# Guide\n\n## 1. Install\n",
		"README.md":     "See [the guide](docs/migrating-to-mason.md).\n",
		"other/note.md": "Nothing.\n",
	} {
		if err := os.MkdirAll(filepath.Join(root, filepath.Dir(name)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// review 2.harness-review.7: a table cell's span holding \| is code too.
	good := "[A](api.md#18-test-devices), [B](#1-install), [C](../README.md), [D](https://example.com/x)\n`[E](nowhere.md)`\n| `[F](nowhere.md) a\\|b` | ``[G](nowhere.md)`` |\n"
	if errs := checkLinks(root, guidePath, good); len(errs) != 0 {
		t.Errorf("good links: %v", errs)
	}
	for link, want := range map[string]string{
		"[A](api.md#no-such-section)": "api.md#no-such-section names no heading",
		"[A](missing.md)":             "missing.md does not resolve",
		"[A](#no-such)":               "#no-such names no heading",
	} {
		errs := checkLinks(root, guidePath, "x\n"+link+"\n")
		if len(errs) != 1 || !strings.Contains(errs[0].Error(), want) || !strings.Contains(errs[0].Error(), guidePath+":2") {
			t.Errorf("%s: %v", link, errs)
		}
	}
	if err := checkPointer(root, "README.md", "See [the guide](docs/migrating-to-mason.md).\n"); err != nil {
		t.Error(err)
	}
	if err := checkPointer(root, "engine/README.md", "See [the guide](../docs/migrating-to-mason.md).\n"); err != nil {
		t.Error(err)
	}
	if err := checkPointer(root, "other/note.md", "Nothing.\n"); err == nil || !strings.Contains(err.Error(), "other/note.md has no link") {
		t.Errorf("a file with no pointer: %v", err)
	}
}

func TestMigrationDocExtraDocs(t *testing.T) {
	cleanEnv(t)
	dir := t.TempDir()
	bad := filepath.Join(dir, "SKILL.md")
	if err := os.WriteFile(bad, []byte("# Skill\n\n"+fence("bash", "mason daemon ps", "mason frobnicate")), 0o644); err != nil {
		t.Fatal(err)
	}
	files := extraDocs(t, filepath.Join(dir, "*.md"))
	_, errs := checkCommands(masonTree(), files)
	if len(errs) != 1 || !strings.Contains(errs[0].Error(), bad+":5") || !strings.Contains(errs[0].Error(), `"frobnicate"`) {
		t.Errorf("errors = %v", errs)
	}
	if files := extraDocs(t, ""); len(files) != 0 {
		t.Errorf("unset: %v", files)
	}
	// testhome.Main has unset the variable by now, so only migrationDocs,
	// read before it ran, still holds what the run was started with.
	if v, ok := os.LookupEnv("MASON_MIGRATION_DOCS"); ok {
		t.Errorf("MASON_MIGRATION_DOCS is still set (%q): migrationDocs need not be read at initialisation", v)
	}
}

func TestMigrationDocRepoRoot(t *testing.T) {
	if _, err := repoRoot(t.TempDir()); err == nil || !strings.Contains(err.Error(), "no go.work above") {
		t.Errorf("repoRoot = %v", err)
	}
	wd, _ := os.Getwd()
	if root, err := repoRoot(wd); err == nil {
		if _, err := os.Stat(filepath.Join(root, "engine", "go.mod")); err != nil {
			t.Errorf("root %s holds no engine: %v", root, err)
		}
	}
}
