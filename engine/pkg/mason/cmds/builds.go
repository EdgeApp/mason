package cmds

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/urfave/cli/v2"
)

const buildsUsage = `mason builds list [--project <slug>] [--app <id>] [--branch <b>] [--platform <p>] [--variant <v>] [--run <id>] [--latest] [--limit <n>] [--json]
   mason builds get <id>
   mason builds download <id> [--out <file>]
   (each with --target <name>, or --url <origin> with --key-file)`

// buildsLine is the one-line usage a usage error prints.
const buildsLine = "mason builds list [--json] | get <id> | download <id> [--out <file>]"

// buildFilters are the builds list's query fields (src/shared/api/builds.ts).
var buildFilters = []string{"project", "app", "branch", "platform", "variant", "run", "limit"}

func buildsCommand(version string) *cli.Command {
	return command("builds", "List, show and download published builds", buildsUsage+`

Builds live on the host and are read over HTTPS only, from a master (which
relays to its host) or the host itself: --target, else MASON_TARGET, else
the builds default. download writes the file under the name the host gives
it, or --out, refuses a file that is already there, and checks the file's
SHA-256 against the build's.`, func(c *cli.Context, argv []string) error {
		return builds(envOf(c, version), argv)
	})
}

// build is the part of a build (BuildView) the CLI reads.
type build struct {
	ID          int64  `json:"id"`
	App         string `json:"app"`
	Project     string `json:"project"`
	Branch      string `json:"branch"`
	Platform    string `json:"platform"`
	Variant     string `json:"variant"`
	Version     string `json:"version"`
	BuildNumber string `json:"buildNumber"`
	Format      string `json:"format"`
	Size        int64  `json:"size"`
	Digest      string `json:"digest"`
	Run         string `json:"run"`
	Download    string `json:"download"`
}

// target is the build's platform and variant: android, or ios/beta.
func (b build) target() string {
	if b.Variant == "" {
		return b.Platform
	}
	return b.Platform + "/" + b.Variant
}

func (b build) line() string {
	run := b.Run
	if run == "" {
		run = "-"
	}
	return fmt.Sprintf("%d  %s %s (%s)  %s  %s  %s  %d bytes  run %s", b.ID, b.App, b.Version, b.BuildNumber, b.Branch, b.target(), b.Format, b.Size, run)
}

var unsafeName = regexp.MustCompile(`[^A-Za-z0-9._-]`)

// fileName is the name the host saves a build as (src/host/builds.ts).
func (b build) fileName() string {
	variant := ""
	if b.Variant != "" {
		variant = "-" + b.Variant
	}
	return unsafeName.ReplaceAllString(fmt.Sprintf("%s-%s-%s%s.%s", b.App, b.Version, b.BuildNumber, variant, b.Format), "_")
}

// buildsRemote resolves an HTTPS-only command's endpoint: a control
// socket (--data, or nothing configured) is refused before connecting.
func buildsRemote(env Env, a *args, command string) (*remote, error) {
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	return openHTTPS(env, ep, command)
}

func builds(env Env, argv []string) error {
	if len(argv) == 0 {
		return usagef("usage: %s (see `mason builds --help`)", buildsLine)
	}
	action, rest := argv[0], argv[1:]
	own := []string{"--out"}
	for _, f := range buildFilters {
		own = append(own, "--"+f)
	}
	a, err := parseArgs(rest, valued(own...), []string{"--json", "--latest"})
	if err != nil {
		return err
	}
	switch {
	case action == "list" && len(a.positional) == 0:
		query := url.Values{}
		for _, name := range buildFilters {
			v, err := a.single("--" + name)
			if err != nil {
				return err
			}
			if v != "" {
				query.Set(name, v)
			}
		}
		if a.flags["--latest"] {
			query.Set("latest", "true")
		}
		r, err := buildsRemote(env, a, "mason builds")
		if err != nil {
			return err
		}
		path := "/api/v2/builds"
		if len(query) != 0 {
			path += "?" + query.Encode()
		}
		var answer raw
		if err := r.json("GET", path, nil, &answer); err != nil {
			return err
		}
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var list []build
		if err := json.Unmarshal(answer, &list); err != nil {
			return fmt.Errorf("the builds answer is not a list: %w", err)
		}
		for _, b := range list {
			fmt.Fprintln(env.Stdout, b.line())
		}
		return nil
	case action == "get" && len(a.positional) == 1:
		r, err := buildsRemote(env, a, "mason builds")
		if err != nil {
			return err
		}
		var answer raw
		if err := r.json("GET", "/api/v2/builds/"+url.PathEscape(a.positional[0]), nil, &answer); err != nil {
			return err
		}
		return printIndented(env.Stdout, answer)
	case action == "download" && len(a.positional) == 1:
		out, err := a.single("--out")
		if err != nil {
			return err
		}
		if out != "" {
			if _, err := os.Lstat(out); err == nil {
				return fmt.Errorf("%s already exists", out)
			}
		}
		r, err := buildsRemote(env, a, "mason builds")
		if err != nil {
			return err
		}
		var b build
		if err := r.json("GET", "/api/v2/builds/"+url.PathEscape(a.positional[0]), nil, &b); err != nil {
			return err
		}
		file, err := r.download(b, out, "")
		if err != nil {
			return err
		}
		_, err = fmt.Fprintf(env.Stdout, "Downloaded build %d to %s (%d bytes, SHA-256 %s)\n", b.ID, file, b.Size, b.Digest)
		return err
	}
	return usagef("usage: %s (see `mason builds --help`)", buildsLine)
}

// download saves build b's file at out, else under the name the host's
// answer gives it in dir (the working directory when ""), else its
// fileName. It refuses a file that is already there, checks the SHA-256,
// and leaves nothing behind on a failure. It returns the file's path.
func (r *remote) download(b build, out, dir string) (string, error) {
	path := b.Download
	if path == "" || !strings.HasPrefix(path, "/api/") {
		path = fmt.Sprintf("/api/v2/builds/%d/download", b.ID)
	}
	res, err := r.https.Open(context.Background(), path)
	if err != nil {
		return "", refusedExit(err)
	}
	defer res.Body.Close()
	if out == "" {
		out = filepath.Join(dir, dispositionName(res.Header.Get("Content-Disposition"), b.fileName()))
	}
	f, err := os.OpenFile(out, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if errors.Is(err, fs.ErrExist) {
		return "", fmt.Errorf("%s already exists", out)
	}
	if err != nil {
		return "", err
	}
	sum := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, sum), res.Body)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	switch got := hex.EncodeToString(sum.Sum(nil)); {
	case err != nil:
		err = fmt.Errorf("downloading build %d: %w", b.ID, err)
	case b.Size > 0 && n != b.Size:
		err = fmt.Errorf("build %d: got %d bytes, expected %d", b.ID, n, b.Size)
	case b.Digest != "" && !strings.EqualFold(got, b.Digest):
		err = fmt.Errorf("build %d: the file's SHA-256 is %s, expected %s", b.ID, got, b.Digest)
	}
	if err != nil {
		os.Remove(out)
		return "", err
	}
	return out, nil
}

// dispositionName is the file name a Content-Disposition gives, without
// any directory, else fallback.
func dispositionName(header, fallback string) string {
	_, params, err := mime.ParseMediaType(header)
	if err != nil {
		return fallback
	}
	name := filepath.Base(filepath.Clean("/" + strings.ReplaceAll(params["filename"], `\`, "/")))
	if name == "" || name == "/" || name == "." || name == ".." || strings.ContainsRune(name, 0) {
		return fallback
	}
	return name
}
