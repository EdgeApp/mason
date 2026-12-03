package cmds

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"text/tabwriter"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

const machineUsage = `mason machine platforms [<os>@<range>] [--min-cores <n>] [--min-memory <gb>] [--min-disk <gb>] [--lts] [--public-ip] [--address-pair] [--snapshot] [--json]
   (with --target <name>, or --url <origin> with --key-file)`

// machineLine is the one-line usage a usage error prints.
const machineLine = "mason machine platforms [<os>@<range>] [--min-cores <n>] [--min-memory <gb>] [--min-disk <gb>] [--lts] [--public-ip] [--address-pair] [--snapshot] [--json]"

func machineCommand(version string) *cli.Command {
	return command("machine", "Ask a master for test machines by platform", machineUsage+`

Test machines are asked for by platform and version range, never by
provider: the master resolves a request against its providers' catalog.
platforms lists every platform the providers offer, with the capabilities
(publicIp, addressPair, snapshot) some region of it has. Given
<os>@<range> (ubuntu@'>=24.04 <26', debian@12, rockylinux@^9) and the
minimums and flags, it prints what the request resolves to: the exact
version, the provider, region and size, and its hourly price; a request
nothing satisfies exits 1 with the reason. A provider that did not answer
is named on stderr. Over HTTPS only (--target, else MASON_TARGET, else the
builds default): a control socket is refused.`, func(c *cli.Context, argv []string) error {
		return machine(envOf(c, version), argv)
	})
}

// machineCapabilities is a platform's or a region's capability flags.
type machineCapabilities struct {
	PublicIP    bool `json:"publicIp"`
	AddressPair bool `json:"addressPair"`
	Snapshot    bool `json:"snapshot"`
}

// words is the flags that hold, as show prints them, or "-".
func (c machineCapabilities) words() string {
	var out []string
	if c.PublicIP {
		out = append(out, "publicIp")
	}
	if c.AddressPair {
		out = append(out, "addressPair")
	}
	if c.Snapshot {
		out = append(out, "snapshot")
	}
	if len(out) == 0 {
		return "-"
	}
	return strings.Join(out, " ")
}

// machinePlatforms is the platforms route's answer (src/shared/api/testMachines.ts).
type machinePlatforms struct {
	Platforms []struct {
		OS           string              `json:"os"`
		Version      string              `json:"version"`
		Arch         string              `json:"arch"`
		LTS          bool                `json:"lts"`
		Capabilities machineCapabilities `json:"capabilities"`
		Providers    []string            `json:"providers"`
	} `json:"platforms"`
	Skipped    int              `json:"skipped"`
	Failed     []machineFailure `json:"failed"`
	Resolution *struct {
		Version      string              `json:"version"`
		Provider     string              `json:"provider"`
		Region       string              `json:"region"`
		Size         string              `json:"size"`
		Cores        float64             `json:"cores"`
		MemoryGb     float64             `json:"memoryGb"`
		DiskGb       float64             `json:"diskGb"`
		PriceHourly  float64             `json:"priceHourly"`
		Capabilities machineCapabilities `json:"capabilities"`
	} `json:"resolution"`
}

// machineFailure is a provider that did not answer.
type machineFailure struct {
	Provider string `json:"provider"`
	Account  string `json:"account"`
	Reason   string `json:"reason"`
}

func (f machineFailure) label() string {
	if f.Account == "" {
		return f.Provider
	}
	return f.Provider + " " + f.Account
}

// number prints a count or a size as JavaScript would: 4, 0.5.
func number(x float64) string { return strconv.FormatFloat(x, 'f', -1, 64) }

// machineRemote resolves a machine command's endpoint: HTTPS only.
func machineRemote(env Env, a *args) (*remote, error) {
	ep, err := resolve(env, a)
	if err != nil {
		return nil, err
	}
	if !ep.HTTPS() {
		return nil, usagef("mason machine needs an HTTPS target: test machines are the master's. Use --target, or sign in with mason login.")
	}
	return open(env, ep)
}

func machine(env Env, argv []string) error {
	if len(argv) == 0 {
		return machineUsageError()
	}
	action, rest := argv[0], argv[1:]
	switch action {
	case "platforms":
		a, err := parseArgs(rest, valued("--min-cores", "--min-memory", "--min-disk"),
			[]string{"--json", "--lts", "--public-ip", "--address-pair", "--snapshot"})
		if err != nil {
			return err
		}
		if len(a.positional) <= 1 {
			return machinePlatformsCommand(env, a)
		}
	}
	return machineUsageError()
}

func machineUsageError() error {
	return usagef("usage: %s (see `mason machine --help`)", machineLine)
}

// machineMinimums is --min-cores, --min-memory and --min-disk, 0 when not
// given: a positive whole number each.
func machineMinimums(a *args) ([3]int, error) {
	var out [3]int
	for i, name := range []string{"--min-cores", "--min-memory", "--min-disk"} {
		v, err := a.single(name)
		if err != nil {
			return out, err
		}
		if v == "" {
			continue
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return out, usagef("%s is a positive whole number", name)
		}
		out[i] = n
	}
	return out, nil
}

// machineCall is one request to a test-machine route. A refusal is
// returned as it is (exit 1), and a 422's or 502's providers that did not
// answer are named on stderr first.
func machineCall(env Env, r *remote, method, path string, body, out any) error {
	err := r.json(method, path, body, out)
	var refused *client.StatusError
	if errors.As(err, &refused) {
		var answer struct {
			Failed []machineFailure `json:"failed"`
		}
		if json.Unmarshal(refused.Body, &answer) == nil {
			printFailed(env, answer.Failed)
		}
	}
	return err
}

// machinePlatformsCommand is mason machine platforms.
func machinePlatformsCommand(env Env, a *args) error {
	query := url.Values{}
	if len(a.positional) == 1 {
		query.Set("request", a.positional[0])
	}
	minimums, err := machineMinimums(a)
	if err != nil {
		return err
	}
	for i, name := range []string{"minCores", "minMemoryGb", "minDiskGb"} {
		if minimums[i] != 0 {
			query.Set(name, strconv.Itoa(minimums[i]))
		}
	}
	for _, f := range [][2]string{{"--lts", "lts"}, {"--public-ip", "publicIp"}, {"--address-pair", "addressPair"}, {"--snapshot", "snapshot"}} {
		if a.flags[f[0]] {
			query.Set(f[1], "true")
		}
	}
	if len(a.positional) == 0 && len(query) != 0 {
		return usagef("the minimums and flags need <os>@<range>: %s", machineLine)
	}
	r, err := machineRemote(env, a)
	if err != nil {
		return err
	}
	path := "/api/v2/test-machines/platforms"
	if len(query) != 0 {
		path += "?" + query.Encode()
	}
	var answer raw
	if err := machineCall(env, r, "GET", path, nil, &answer); err != nil {
		return err
	}
	var p machinePlatforms
	if err := json.Unmarshal(answer, &p); err != nil {
		return fmt.Errorf("the platforms answer is not the JSON expected: %w", err)
	}
	printFailed(env, p.Failed)
	if a.flags["--json"] {
		return printCompact(env.Stdout, answer)
	}
	if res := p.Resolution; res != nil {
		name, arch := a.positional[0], "x64"
		if at := strings.IndexByte(name, '@'); at != -1 {
			name = name[:at]
		}
		fmt.Fprintf(env.Stdout, "%s %s %s on %s: %s in %s\n", name, res.Version, arch, res.Provider, res.Size, res.Region)
		fmt.Fprintf(env.Stdout, "  %s cores, %s GB memory, %s GB disk, $%s an hour\n", number(res.Cores), number(res.MemoryGb), number(res.DiskGb), number(res.PriceHourly))
		fmt.Fprintf(env.Stdout, "  capabilities: %s\n", res.Capabilities.words())
		return nil
	}
	w := tabwriter.NewWriter(env.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "PLATFORM\tARCH\tLTS\tCAPABILITIES\tPROVIDERS")
	for _, pl := range p.Platforms {
		lts := "-"
		if pl.LTS {
			lts = "lts"
		}
		fmt.Fprintf(w, "%s %s\t%s\t%s\t%s\t%s\n", pl.OS, pl.Version, pl.Arch, lts, pl.Capabilities.words(), strings.Join(pl.Providers, ", "))
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if p.Skipped > 0 {
		fmt.Fprintf(env.Stdout, "%d provider images are not a platform\n", p.Skipped)
	}
	return nil
}

// printFailed names each provider that did not answer, on stderr.
func printFailed(env Env, failed []machineFailure) {
	for _, f := range failed {
		fmt.Fprintf(env.Stderr, "mason: provider %s did not answer: %s\n", f.label(), f.Reason)
	}
}
