// Package testisolation finds engine tests that can reach the caller's real
// home, a fixed port, or launchd, and packages that reach pkg/daemon without
// running under internal/testhome. TestEngineTestsAreIsolated runs it on the
// engine and fails on each finding.
package testisolation

import (
	"bufio"
	"bytes"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// Finding is one test site or package that breaks a rule.
type Finding struct {
	File string // slash path relative to the checked root
	Line int    // 0 for a package finding
	Func string // the enclosing top-level function, or TestMain for a package
	Msg  string
}

func (f Finding) String() string {
	if f.Line == 0 {
		return fmt.Sprintf("%s: %s: %s", f.File, f.Func, f.Msg)
	}
	return fmt.Sprintf("%s:%d: %s: %s", f.File, f.Line, f.Func, f.Msg)
}

// Key is the allow-list key for a finding: "file.go:FunctionName", the file
// as a slash path relative to the checked root.
func (f Finding) Key() string { return f.File + ":" + f.Func }

// daemonPkg and testhomePkg are module-relative import paths.
const (
	daemonPkg   = "pkg/daemon"
	testhomePkg = "internal/testhome"
)

// homeVars are the variables whose read finds the user's home.
var homeVars = map[string]bool{"HOME": true, "USERPROFILE": true}

// netCalls are the dialling and listening calls rule 2 reads.
var netCalls = map[string]bool{
	"net.Listen": true, "net.ListenPacket": true, "net.Dial": true, "net.DialTimeout": true,
	"tls.Listen": true, "tls.Dial": true, "http.Get": true, "http.Post": true,
}

// portFlags take an address or port.
var portFlags = map[string]bool{"http": true, "listen": true, "web-port": true, "target-hub": true}

// Check parses every *_test.go under root and reports each site that breaks
// a rule and is not in allow (keyed by Finding.Key, valued by the reason):
//
//  1. os.UserHomeDir, or os.Getenv/os.LookupEnv of HOME or USERPROFILE,
//     with no t.Setenv("HOME", …) before it in its function literal or one
//     that encloses it;
//  2. a dial or listen on a literal address with a fixed port;
//  3. --http, --listen, --web-port or --target-hub given a literal fixed
//     address or port, as two literals or one "--flag=value" literal;
//  4. exec.Command or exec.CommandContext of launchctl;
//  5. a package whose test build depends on pkg/daemon with no TestMain that
//     calls testhome.Main.
//
// A file that does not parse is a finding. internal/testhome's own tests are
// exempt from rules 1 to 4: they read HOME to check that Setup moved it.
func Check(root string, allow map[string]string) []Finding {
	if abs, err := filepath.Abs(root); err == nil {
		root = abs
	}
	var out []Finding
	add := func(f Finding) {
		if _, ok := allow[f.Key()]; !ok {
			out = append(out, f)
		}
	}
	mod, err := modulePath(root)
	if err != nil {
		add(Finding{File: "go.mod", Func: "-", Msg: err.Error()})
		return out
	}
	fset := token.NewFileSet()
	// The parsed test files by directory, for rule 5.
	byDir := map[string][]*ast.File{}
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := d.Name()
		if d.IsDir() {
			if p != root && (name == "vendor" || name == "testdata" || name == "node_modules" || strings.HasPrefix(name, ".") || strings.HasPrefix(name, "_")) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(name, "_test.go") {
			return nil
		}
		rel := relSlash(root, p)
		file, perr := parser.ParseFile(fset, p, nil, parser.SkipObjectResolution)
		if perr != nil {
			add(Finding{File: rel, Func: "-", Msg: "does not parse: " + perr.Error()})
			return nil
		}
		dir := filepath.Dir(p)
		byDir[dir] = append(byDir[dir], file)
		if relSlash(root, dir) == testhomePkg {
			// The package that moves HOME: its tests read HOME to check the move.
			return nil
		}
		for _, f := range checkFile(fset, file) {
			f.File = rel
			add(f)
		}
		return nil
	})
	if err != nil {
		add(Finding{File: ".", Func: "-", Msg: err.Error()})
	}
	pkgs, err := daemonDependents(root, mod)
	if err != nil {
		add(Finding{File: ".", Func: "TestMain", Msg: err.Error()})
	}
	for _, p := range pkgs {
		if !hasTestMain(byDir[p.dir], mod+"/"+testhomePkg) {
			add(Finding{File: relSlash(root, p.dir), Func: "TestMain",
				Msg: fmt.Sprintf("%s: the test build is or depends on %s, and no TestMain calls testhome.Main: add func TestMain(m *testing.M) { testhome.Main(m) }", p.path, daemonPkg)})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].File != out[j].File {
			return out[i].File < out[j].File
		}
		return out[i].Line < out[j].Line
	})
	return out
}

func relSlash(root, p string) string {
	rel, err := filepath.Rel(root, p)
	if err != nil {
		return filepath.ToSlash(p)
	}
	return filepath.ToSlash(rel)
}

// modulePath reads the module line of root's go.mod.
func modulePath(root string) (string, error) {
	data, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		return "", err
	}
	sc := bufio.NewScanner(bytes.NewReader(data))
	for sc.Scan() {
		if f := strings.Fields(sc.Text()); len(f) == 2 && f[0] == "module" {
			return strings.Trim(f[1], `"`), nil
		}
	}
	return "", fmt.Errorf("go.mod: no module line")
}

type pkgDir struct{ path, dir string }

// listTests is the go list call rule 5 reads, a variable seam for tests.
var listTests = func(root string) ([]byte, error) {
	cmd := exec.Command("go", "list", "-e", "-test", "-f", "{{.ForTest}}|{{.Dir}}|{{join .Deps \" \"}}", "./...")
	cmd.Dir = root
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("go list: %v: %s", err, strings.TrimSpace(stderr.String()))
	}
	return out, nil
}

// daemonDependents lists the packages whose test build depends on pkg/daemon,
// directly or through any other package, and pkg/daemon itself.
func daemonDependents(root, mod string) ([]pkgDir, error) {
	out, err := listTests(root)
	if err != nil {
		return nil, err
	}
	daemon := mod + "/" + daemonPkg
	seen := map[string]bool{}
	var pkgs []pkgDir
	for _, line := range strings.Split(string(out), "\n") {
		parts := strings.SplitN(line, "|", 3)
		if len(parts) != 3 || parts[0] == "" || seen[parts[0]] {
			continue
		}
		// A test variant of pkg/daemon lists as "pkg/daemon [pkg/daemon.test]",
		// which Fields splits into the path and its bracketed binary.
		reaches := parts[0] == daemon
		for _, dep := range strings.Fields(parts[2]) {
			if dep == daemon {
				reaches = true
				break
			}
		}
		if reaches {
			seen[parts[0]] = true
			pkgs = append(pkgs, pkgDir{path: parts[0], dir: parts[1]})
		}
	}
	sort.Slice(pkgs, func(i, j int) bool { return pkgs[i].path < pkgs[j].path })
	return pkgs, nil
}

// hasTestMain reports whether one of the files declares a TestMain that
// calls Main from the testhome package.
func hasTestMain(files []*ast.File, testhome string) bool {
	for _, file := range files {
		name := importName(file, testhome)
		if name == "" {
			continue
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || fn.Name.Name != "TestMain" || fn.Body == nil {
				continue
			}
			found := false
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok && selector(call.Fun) == name+".Main" {
					found = true
				}
				return !found
			})
			if found {
				return true
			}
		}
	}
	return false
}

// importName is the name file uses for the import path, or "".
func importName(file *ast.File, importPath string) string {
	for _, imp := range file.Imports {
		p, err := strconv.Unquote(imp.Path.Value)
		if err != nil || p != importPath {
			continue
		}
		if imp.Name != nil {
			return imp.Name.Name
		}
		return path.Base(p)
	}
	return ""
}

// checkFile applies rules 1 to 4 to each top-level declaration.
func checkFile(fset *token.FileSet, file *ast.File) []Finding {
	var out []Finding
	for _, decl := range file.Decls {
		name := declName(decl)
		homeSets := homeSetenvs(decl)
		// isolated reports whether a t.Setenv("HOME", …) comes before pos in
		// the function literal holding pos or one that encloses it: a
		// subtest's t.Setenv is undone when the subtest ends.
		isolated := func(pos token.Pos) bool {
			for _, h := range homeSets {
				if h.pos < pos && h.scope.Pos() <= pos && pos < h.scope.End() {
					return true
				}
			}
			return false
		}
		report := func(n ast.Node, msg string) {
			out = append(out, Finding{Line: fset.Position(n.Pos()).Line, Func: name, Msg: msg})
		}
		ast.Inspect(decl, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.CallExpr:
				checkCall(n, isolated(n.Pos()), report)
				checkFlags(n.Args, report)
			case *ast.CompositeLit:
				checkFlags(n.Elts, report)
			}
			return true
		})
	}
	return out
}

// homeSet is a t.Setenv("HOME", …) and the innermost function (literal or
// declaration) it is in.
type homeSet struct {
	pos   token.Pos
	scope ast.Node
}

// homeSetenvs finds every t.Setenv("HOME", …) in decl. USERPROFILE does
// not count: on Unix os.UserHomeDir still reads HOME.
func homeSetenvs(decl ast.Decl) []homeSet {
	var out []homeSet
	var stack []ast.Node
	ast.Inspect(decl, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		stack = append(stack, n)
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel := selector(call.Fun)
		if strings.HasSuffix(sel, ".Setenv") && !strings.HasPrefix(sel, "os.") && len(call.Args) == 2 && stringLit(call.Args[0]) == "HOME" {
			var scope ast.Node = decl
			for i := len(stack) - 1; i >= 0; i-- {
				if _, ok := stack[i].(*ast.FuncLit); ok {
					scope = stack[i]
					break
				}
			}
			out = append(out, homeSet{call.Pos(), scope})
		}
		return true
	})
	return out
}

func checkCall(call *ast.CallExpr, isolated bool, report func(ast.Node, string)) {
	sel := selector(call.Fun)
	switch {
	case sel == "os.UserHomeDir":
		if !isolated {
			report(call, "os.UserHomeDir reads the caller's home: t.Setenv(\"HOME\", t.TempDir()) first")
		}
	case sel == "os.Getenv" || sel == "os.LookupEnv":
		if v := stringLit(firstArg(call)); homeVars[v] && !isolated {
			report(call, fmt.Sprintf("%s(%q) reads the caller's home: t.Setenv(\"HOME\", t.TempDir()) first", sel, v))
		}
	case netCalls[sel]:
		for _, a := range call.Args {
			if s, ok := literal(a); ok && fixedPort(s) {
				report(call, fmt.Sprintf("%s on the fixed address %q: use port 0 or httptest", sel, s))
				break
			}
		}
	case sel == "exec.Command" || sel == "exec.CommandContext":
		i := 0
		if sel == "exec.CommandContext" {
			i = 1
		}
		if i < len(call.Args) {
			if s, ok := literal(call.Args[i]); ok && path.Base(s) == "launchctl" {
				report(call, "runs launchctl: fake it on PATH")
			}
		}
	}
}

// checkFlags finds a port flag given a literal fixed address in an argument
// list or slice literal.
func checkFlags(elts []ast.Expr, report func(ast.Node, string)) {
	for i, e := range elts {
		s, ok := literal(e)
		if !ok {
			continue
		}
		flag, value, hasValue := strings.Cut(strings.TrimLeft(s, "-"), "=")
		if !strings.HasPrefix(s, "-") || !portFlags[flag] {
			continue
		}
		if !hasValue {
			if i+1 >= len(elts) {
				continue
			}
			if value, ok = literal(elts[i+1]); !ok {
				continue
			}
		}
		if fixedPort(value) {
			report(e, fmt.Sprintf("--%s on the fixed address %q: use port 0", flag, value))
		}
	}
}

// fixedPort reports whether an address, URL or bare port names a non-zero
// numeric port.
func fixedPort(addr string) bool {
	if _, rest, ok := strings.Cut(addr, "://"); ok {
		addr = rest
	}
	if i := strings.IndexAny(addr, "/?#"); i >= 0 {
		addr = addr[:i]
	}
	port := addr
	if strings.Contains(addr, ":") {
		// An address with no port ("::1", "h:") names none.
		_, p, err := net.SplitHostPort(addr)
		if err != nil {
			return false
		}
		port = p
	}
	n, err := strconv.Atoi(port)
	return err == nil && n > 0
}

// declName names a top-level declaration: "F", "T.M" or "(*T).M" for a
// method, the first name of a var or const block.
func declName(decl ast.Decl) string {
	switch d := decl.(type) {
	case *ast.FuncDecl:
		if d.Recv == nil || len(d.Recv.List) == 0 {
			return d.Name.Name
		}
		switch r := d.Recv.List[0].Type.(type) {
		case *ast.StarExpr:
			return "(*" + typeName(r.X) + ")." + d.Name.Name
		default:
			return typeName(r) + "." + d.Name.Name
		}
	case *ast.GenDecl:
		for _, spec := range d.Specs {
			if vs, ok := spec.(*ast.ValueSpec); ok && len(vs.Names) > 0 {
				return vs.Names[0].Name
			}
		}
	}
	return "-"
}

func typeName(e ast.Expr) string {
	switch t := e.(type) {
	case *ast.Ident:
		return t.Name
	case *ast.IndexExpr:
		return typeName(t.X)
	case *ast.IndexListExpr:
		return typeName(t.X)
	}
	return "?"
}

// selector renders pkg.Name or x.Method for a call target, else "".
func selector(e ast.Expr) string {
	sel, ok := e.(*ast.SelectorExpr)
	if !ok {
		return ""
	}
	if id, ok := sel.X.(*ast.Ident); ok {
		return id.Name + "." + sel.Sel.Name
	}
	return "_." + sel.Sel.Name
}

func firstArg(call *ast.CallExpr) ast.Expr {
	if len(call.Args) == 0 {
		return nil
	}
	return call.Args[0]
}

// literal is the value of a string literal.
func literal(e ast.Expr) (string, bool) {
	lit, ok := e.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	s, err := strconv.Unquote(lit.Value)
	return s, err == nil
}

func stringLit(e ast.Expr) string {
	s, _ := literal(e)
	return s
}
