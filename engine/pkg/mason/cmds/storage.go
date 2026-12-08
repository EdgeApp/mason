package cmds

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/urfave/cli/v2"
)

const storageUsage = `mason storage create --region <r> [--ttl <hours>] [--name <name>] [--cors-origin <o>... --cors-method <m>...] [--label <l>...] [--out <file>] [--json]
   mason storage list [--deleted] [--label <l>] [--json]
   mason storage cors <name> (--origin <o>... --method <m>... | --clear) [--json]
   mason storage delete <name> [--no-wait]
   (each with --target <name> or --url/--key-file/--pin, else the default target)`

// storageLine is the one-line usage a usage error prints.
const storageLine = "mason storage create --region <r> [--ttl <hours>] [--name <name>] [--cors-origin <o>... --cors-method <m>...] [--label <l>...] [--out <file>] [--json] | list [--deleted] [--label <l>] [--json] | cors <name> (--origin <o>... --method <m>... | --clear) [--json] | delete <name> [--no-wait]"

// testStoragePath is the master's test-storage API (src/shared/api/testStorage.ts).
const testStoragePath = "/api/v2/test-storage"

var (
	// createTimeout is how long create waits for the master's answer. It
	// must stay below client.New's 5-minute http.Client Timeout, so the
	// caller gets createTimedOut and not the client's own timeout.
	createTimeout = 270 * time.Second
	// deleteTimeout is how long delete waits for a Space to be gone.
	deleteTimeout = 10 * time.Minute
	// pollInterval is how often delete reads the Space while it waits.
	pollInterval = 2 * time.Second
)

func storageCommand(version string) *cli.Command {
	return command("storage", "Make, list and delete test Spaces", storageUsage+`

Test Spaces are private DigitalOcean Spaces the master makes for tests,
each with an access key that reaches that Space only. The key can still
upload an object with a public-read ACL, which anyone can then read, so
upload with no ACL to keep data private. create prints the key's secret
once; with --out it writes the whole answer to a new owner-only file
instead and prints no secret, and an --out that exists or cannot be
created is refused before anything is sent. If create fails, or Ctrl-C
stops it (exit 130), the file is removed again, though an interrupted
Space may still be made. --ttl is in hours; the
master deletes the Space when it passes (168 by default). list shows
your test Spaces (every one with testStorage.admin) and never a secret;
--deleted adds those deleted in the last 30 days. --cors-origin and
--cors-method (each repeatable, both or neither) give the Space CORS at
create, so a page served from those origins may call it with those
methods; cors changes it later with --origin and --method, or clears it
with --clear. An origin is * or an http(s) origin with no path; a method
is GET, HEAD, PUT, POST or DELETE. --label (repeatable) labels the Space
at create, as a test machine's labels: up to 10, each 1 to 60 letters,
digits, colons, hyphens or underscores; list --label <l> shows only the
Spaces carrying l. delete revokes the
key, then empties and deletes the Space, and waits until it is gone
unless --no-wait. Test storage is the master's HTTPS API, reached
directly or through a host.`, func(c *cli.Context, argv []string) error {
		return storage(envOf(c, version), argv)
	})
}

// testSpace is a test Space as the master answers it (TestSpace and
// TestSpaceCreated in src/shared/api/testStorage.ts).
type testSpace struct {
	Name            string     `json:"name"`
	Region          string     `json:"region"`
	Endpoint        string     `json:"endpoint"`
	BucketURL       string     `json:"bucketUrl"`
	AccessKeyID     string     `json:"accessKeyId"`
	SecretAccessKey string     `json:"secretAccessKey"`
	Owner           string     `json:"owner"`
	OwnerLabel      string     `json:"ownerLabel"`
	State           string     `json:"state"`
	ExpiresAt       float64    `json:"expiresAt"`
	Bytes           float64    `json:"bytes"`
	Error           string     `json:"error"`
	Cors            *spaceCors `json:"cors"`
	Labels          []string   `json:"labels"`
}

// spaceCors is a test Space's CORS (TestSpaceCors in
// src/shared/api/testStorage.ts).
type spaceCors struct {
	Origins        []string `json:"origins"`
	Methods        []string `json:"methods"`
	AllowedHeaders []string `json:"allowedHeaders,omitempty"`
	MaxAgeSeconds  *float64 `json:"maxAgeSeconds,omitempty"`
}

// corsLine is a Space's CORS as one line: GET, PUT from https://a, https://b.
func corsLine(c *spaceCors) string {
	return strings.Join(c.Methods, ", ") + " from " + strings.Join(c.Origins, ", ")
}

// corsBody is the CORS --origin/--method (or --cors-origin/--cors-method)
// ask for: both given or neither (nil).
func corsBody(a *args, origin, method string) (map[string]any, error) {
	origins, methods := a.values[origin], a.values[method]
	if len(origins) == 0 && len(methods) == 0 {
		return nil, nil
	}
	if len(origins) == 0 || len(methods) == 0 {
		return nil, usagef("%s and %s are given together", origin, method)
	}
	return map[string]any{"origins": origins, "methods": methods}, nil
}

func storage(env Env, argv []string) error {
	if len(argv) == 0 {
		return usagef("usage: %s (see `mason storage --help`)", storageLine)
	}
	action, rest := argv[0], argv[1:]
	a, err := parseArgs(rest, valued("--region", "--ttl", "--name", "--out", "--cors-origin", "--cors-method", "--origin", "--method", "--label"), []string{"--json", "--deleted", "--no-wait", "--clear"})
	if err != nil {
		return err
	}
	switch action {
	case "create":
		return storageCreate(env, a)
	case "list":
		return storageList(env, a)
	case "cors":
		return storageCors(env, a)
	case "delete":
		return storageDelete(env, a)
	}
	return usagef("usage: %s (see `mason storage --help`)", storageLine)
}

// storageRemote is the master's API for a's remote options: a control
// socket (--data, or nothing configured) is refused before connecting.
func storageRemote(env Env, a *args) (*remote, error) {
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	if !ep.HTTPS() {
		return nil, usagef("mason storage needs an HTTPS target: test storage is the master's API. Use --target, or sign in with mason login.")
	}
	return open(env, ep)
}

// only refuses the options and switches an action does not take.
func (a *args) only(action string, values, switches []string) error {
	for name := range a.values {
		if !slices.Contains(values, name) && !slices.Contains(remoteOptions, name) {
			return usagef("mason storage %s does not take %s", action, name)
		}
	}
	for name := range a.flags {
		if !slices.Contains(switches, name) {
			return usagef("mason storage %s does not take %s", action, name)
		}
	}
	return nil
}

func storageCreate(env Env, a *args) error {
	if err := a.only("create", []string{"--region", "--ttl", "--name", "--out", "--cors-origin", "--cors-method", "--label"}, []string{"--json"}); err != nil {
		return err
	}
	v, err := a.singles("--region", "--ttl", "--name", "--out")
	if err != nil {
		return err
	}
	region, ttl, name, out := v[0], v[1], v[2], v[3]
	if region == "" || len(a.positional) != 0 {
		return usagef("usage: mason storage create --region <r> [--ttl <hours>] [--name <name>] [--cors-origin <o>... --cors-method <m>...] [--label <l>...] [--out <file>] [--json]")
	}
	body := map[string]any{"region": region}
	if labels := a.values["--label"]; len(labels) > 0 {
		body["labels"] = labels
	}
	cors, err := corsBody(a, "--cors-origin", "--cors-method")
	if err != nil {
		return err
	}
	if cors != nil {
		body["cors"] = cors
	}
	if ttl != "" {
		hours, err := strconv.Atoi(ttl)
		if err != nil {
			return usagef("--ttl takes a whole number of hours, not %s", ttl)
		}
		body["ttlHours"] = hours
	}
	if name != "" {
		body["name"] = name
	}
	// Ctrl-C or SIGTERM while the master makes the Space ends the wait, not
	// mason, so the deferred removal of an empty --out still runs. It is
	// caught from before --out is made until create returns.
	interrupt, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var outFile *os.File
	if out != "" {
		f, err := reserveOut(out)
		if err != nil {
			return err
		}
		outFile = f
		defer func() {
			if outFile != nil {
				outFile.Close()
				os.Remove(out)
			}
		}()
	}
	r, err := storageRemote(env, a)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(interrupt, createTimeout)
	defer cancel()
	var answer raw
	if err := r.https.JSON(ctx, "POST", testStoragePath, body, &answer); err != nil {
		if interrupt.Err() != nil {
			return cli.Exit(createInterrupted(name), 130)
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return cli.Exit(createTimedOut(name), 1)
		}
		return refusedExit(err)
	}
	var s testSpace
	if err := json.Unmarshal(answer, &s); err != nil || s.Name == "" {
		return fmt.Errorf("the test-storage answer is not a Space: %s", answer)
	}
	shown := answer
	if out != "" {
		f := outFile
		outFile = nil
		if err := writeIndented(f, answer); err != nil {
			os.Remove(out)
			return fmt.Errorf("the Space %s was made, but its secret could not be written: %w. Delete it with mason storage delete %s", s.Name, err, s.Name)
		}
		if shown, err = keepKeys(answer, func(k string) bool { return k != "secretAccessKey" }); err != nil {
			return err
		}
	}
	if a.flags["--json"] {
		return printIndented(env.Stdout, shown)
	}
	w := env.Stdout
	fmt.Fprintf(w, "Space %s in %s, until %s\n", s.Name, s.Region, utcMinute(s.ExpiresAt))
	fmt.Fprintf(w, "endpoint %s\nbucket url %s\nkey id %s\n", s.Endpoint, s.BucketURL, s.AccessKeyID)
	if s.Cors != nil {
		fmt.Fprintf(w, "cors %s\n", corsLine(s.Cors))
	}
	if len(s.Labels) > 0 {
		fmt.Fprintf(w, "labels %s\n", strings.Join(s.Labels, ", "))
	}
	if out != "" {
		_, err = fmt.Fprintf(w, "Secret written to %s\n", out)
		return err
	}
	_, err = fmt.Fprintf(w, "secret %s\nThe secret is shown once; keep it now.\n", s.SecretAccessKey)
	return err
}

// createTimedOut is what create says when the master has not answered in
// createTimeout: the Space may still be made.
func createTimedOut(name string) string {
	if name == "" {
		name = "<name>"
	}
	return fmt.Sprintf("No answer from the master in %s; the Space may still be made. Run mason storage list, and mason storage delete %s if it is there.", createTimeout, name)
}

// createInterrupted is what create says when Ctrl-C or SIGTERM ends the
// wait for the master's answer: the Space may still be made.
func createInterrupted(name string) string {
	if name == "" {
		name = "<name>"
	}
	return fmt.Sprintf("Interrupted before the master answered; the Space may still be made. Run mason storage list, and mason storage delete %s if it is there.", name)
}

// reserveOut creates create's --out file, empty, exclusively and
// owner-only, before anything is sent. A path that exists, whose directory
// is missing, or that cannot be written is refused there, before a Space
// is made whose secret would have nowhere to go.
func reserveOut(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrExist) {
		return nil, fmt.Errorf("%s already exists", path)
	}
	var pe *fs.PathError
	if errors.As(err, &pe) {
		err = pe.Err
	}
	if err != nil {
		return nil, fmt.Errorf("cannot write %s: %w", path, err)
	}
	return f, nil
}

// writeIndented writes a JSON answer, indented, to the file reserveOut
// made, and closes it.
func writeIndented(f *os.File, answer raw) error {
	var b bytes.Buffer
	err := printIndented(&b, answer)
	if err == nil {
		_, err = f.Write(b.Bytes())
	}
	if err == nil {
		err = f.Chmod(0o600)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

func storageList(env Env, a *args) error {
	if err := a.only("list", []string{"--label"}, []string{"--json", "--deleted"}); err != nil {
		return err
	}
	label, err := a.single("--label")
	if err != nil {
		return err
	}
	if len(a.positional) != 0 {
		return usagef("usage: mason storage list [--deleted] [--label <l>] [--json]")
	}
	r, err := storageRemote(env, a)
	if err != nil {
		return err
	}
	query := url.Values{}
	if a.flags["--deleted"] {
		query.Set("deleted", "1")
	}
	if label != "" {
		query.Set("label", label)
	}
	path := testStoragePath
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	var answer raw
	if err := r.json("GET", path, nil, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printIndented(env.Stdout, answer)
	}
	var list struct {
		Spaces []testSpace `json:"spaces"`
	}
	if err := json.Unmarshal(answer, &list); err != nil {
		return fmt.Errorf("the test-storage answer is not a list: %w", err)
	}
	if len(list.Spaces) == 0 {
		_, err := fmt.Fprintln(env.Stdout, "No test Spaces")
		return err
	}
	return spaceTable(env.Stdout, list.Spaces)
}

// spaceTable prints test Spaces as list's table: sizes in binary units,
// expiry in UTC.
func spaceTable(w io.Writer, spaces []testSpace) error {
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "NAME\tREGION\tSTATE\tSIZE\tEXPIRES\tOWNER\tLABELS")
	for _, s := range spaces {
		owner := s.OwnerLabel
		if owner == "" {
			owner = s.Owner
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n", s.Name, s.Region, s.State, binarySize(s.Bytes), utcMinute(s.ExpiresAt), owner, orDash(strings.Join(s.Labels, ",")))
	}
	return tw.Flush()
}

// binarySize is a byte count in binary units: 0 B, 812 B, 5.0 MiB.
func binarySize(n float64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", int64(n))
	}
	units := []string{"KiB", "MiB", "GiB", "TiB", "PiB"}
	i := 0
	for n /= 1024; n >= 1024 && i < len(units)-1; i++ {
		n /= 1024
	}
	return fmt.Sprintf("%.1f %s", n, units[i])
}

// utcMinute is a time in milliseconds as 2006-01-02 15:04Z, in UTC.
func utcMinute(ms float64) string {
	return time.UnixMilli(int64(ms)).UTC().Format("2006-01-02 15:04Z")
}

// storageCors changes a Space's CORS (--origin and --method) or clears it
// (--clear), and prints what the Space now allows.
func storageCors(env Env, a *args) error {
	if err := a.only("cors", []string{"--origin", "--method"}, []string{"--clear", "--json"}); err != nil {
		return err
	}
	const usage = "usage: mason storage cors <name> (--origin <o>... --method <m>... | --clear) [--json]"
	if len(a.positional) != 1 {
		return usagef(usage)
	}
	name := a.positional[0]
	body, err := corsBody(a, "--origin", "--method")
	if err != nil {
		return err
	}
	if (body == nil) == !a.flags["--clear"] {
		return usagef(usage)
	}
	if body == nil {
		body = map[string]any{"origins": []string{}}
	}
	r, err := storageRemote(env, a)
	if err != nil {
		return err
	}
	var answer raw
	if err := r.json("PUT", testStoragePath+"/"+url.PathEscape(name)+"/cors", body, &answer); err != nil {
		return err
	}
	if a.flags["--json"] {
		return printIndented(env.Stdout, answer)
	}
	var s testSpace
	if err := json.Unmarshal(answer, &s); err != nil || s.Name == "" {
		return fmt.Errorf("the test-storage answer is not a Space: %s", answer)
	}
	if s.Cors == nil {
		_, err = fmt.Fprintf(env.Stdout, "%s has no CORS\n", s.Name)
		return err
	}
	_, err = fmt.Fprintf(env.Stdout, "%s allows %s\n", s.Name, corsLine(s.Cors))
	return err
}

func storageDelete(env Env, a *args) error {
	if err := a.only("delete", nil, []string{"--no-wait"}); err != nil {
		return err
	}
	if len(a.positional) != 1 {
		return usagef("usage: mason storage delete <name> [--no-wait]")
	}
	name := a.positional[0]
	r, err := storageRemote(env, a)
	if err != nil {
		return err
	}
	path := testStoragePath + "/" + url.PathEscape(name)
	var s testSpace
	if err := r.json("DELETE", path, nil, &s); err != nil {
		return err
	}
	if a.flags["--no-wait"] {
		_, err := fmt.Fprintf(env.Stdout, "Deleting %s\n", name)
		return err
	}
	deadline := time.Now().Add(deleteTimeout)
	for s.State != "deleted" {
		if !time.Now().Before(deadline) {
			why := ""
			if s.Error != "" {
				why = ": " + s.Error
			}
			return cli.Exit(fmt.Sprintf("%s is still %s after %s%s", name, s.State, deleteTimeout, why), 1)
		}
		time.Sleep(pollInterval)
		s = testSpace{}
		if err := r.json("GET", path, nil, &s); err != nil {
			return err
		}
	}
	_, err = fmt.Fprintf(env.Stdout, "Deleted %s\n", name)
	return err
}
