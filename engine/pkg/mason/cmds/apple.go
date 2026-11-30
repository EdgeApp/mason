package cmds

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/urfave/cli/v2"
)

const appleUsage = `mason apple sign-in [--apple-id <id>] [--password-stdin] | status [--json] | sign-out
   (each with --data <dir>: on the master, over its control socket)`

// appleLine is the one-line usage a usage error prints.
const appleLine = "mason apple sign-in [--apple-id <id>] [--password-stdin] | status [--json] | sign-out"

// prompt asks on the terminal; tests swap it.
var prompt = terminalPrompt

func appleCommand(version string) *cli.Command {
	return command("apple", "Sign a master in to Apple, for builds that sign and upload", appleUsage+`

sign-in stores the Apple ID and password on the master and signs in,
then asks for Apple's two-factor code. The password and the code are read
from the terminal without echo, or the password from stdin with
--password-stdin. The Apple ID is --apple-id, else the one stored, else
asked. status shows the Apple ID and the session's state; sign-out
deletes the stored password and session. sign-in exits 1 unless it ends
signed in.`, func(c *cli.Context, argv []string) error {
		return apple(envOf(c, version), argv)
	})
}

// appleStatus is the master's apple.status, apple.signIn and apple.code
// answer.
type appleStatus struct {
	AppleID, State, Notice, CodeVia raw
}

func apple(env Env, argv []string) error {
	action, rest := "", []string{}
	if len(argv) > 0 {
		action, rest = argv[0], argv[1:]
	}
	a, err := parseArgs(rest, valued("--apple-id"), []string{"--password-stdin", "--json"})
	if err != nil {
		return err
	}
	if (action != "status" && action != "sign-in" && action != "sign-out") || len(a.positional) != 0 {
		return usagef("usage: %s (see `mason apple --help`)", appleLine)
	}
	appleID, err := a.single("--apple-id")
	if err != nil {
		return err
	}
	ctl, err := controlOnly(env, a, "mason apple "+action)
	if err != nil {
		return err
	}
	show := func(answer raw) error {
		if a.flags["--json"] {
			return printCompact(env.Stdout, answer)
		}
		var s appleStatus
		if err := json.Unmarshal(answer, &s); err != nil {
			return fmt.Errorf("the Apple status is not an object: %w", err)
		}
		fmt.Fprintf(env.Stdout, "Apple ID: %s\n", textOr(s.AppleID, "(none)"))
		fmt.Fprintf(env.Stdout, "State: %s\n", text(s.State))
		if !nullish(s.Notice) {
			fmt.Fprintf(env.Stdout, "Notice: %s\n", text(s.Notice))
		}
		return nil
	}
	switch action {
	case "status":
		var answer raw
		if err := ctl.Request("apple.status", nil, &answer); err != nil {
			return err
		}
		return show(answer)
	case "sign-out":
		if err := ctl.Request("apple.signOut", nil, nil); err != nil {
			return err
		}
		_, err := fmt.Fprintln(env.Stdout, "Signed out; the stored password and session are deleted.")
		return err
	}
	var current appleStatus
	if err := ctl.Request("apple.status", nil, &current); err != nil {
		return err
	}
	if _, given := a.values["--apple-id"]; !given {
		if !nullish(current.AppleID) {
			appleID = text(current.AppleID)
		} else if appleID, err = prompt("Apple ID: ", false); err != nil {
			return err
		}
	}
	var password string
	if a.flags["--password-stdin"] {
		if password, err = readPassword(env.Stdin); err != nil {
			return err
		}
	} else if password, err = prompt("Password for "+appleID+": ", true); err != nil {
		return err
	}
	var answer raw
	if err := ctl.Request("apple.signIn", map[string]string{"appleId": appleID, "password": password}, &answer); err != nil {
		return err
	}
	for attempt := 0; attempt < 3; attempt++ {
		var s appleStatus
		if json.Unmarshal(answer, &s) != nil || !isString(s.State, "needsCode") {
			break
		}
		code, err := prompt(fmt.Sprintf("Two-factor code (sent to %s): ", textOr(s.CodeVia, "a trusted device")), true)
		if err != nil {
			return err
		}
		var next raw
		if err := ctl.Request("apple.code", map[string]string{"code": code}, &next); err != nil {
			fmt.Fprintln(env.Stderr, err.Error())
			continue
		}
		answer = next
	}
	if err := show(answer); err != nil {
		return err
	}
	var s appleStatus
	if json.Unmarshal(answer, &s) != nil || !isString(s.State, "signedIn") {
		return cli.Exit("", 1)
	}
	return nil
}

// readPassword reads stdin whole, less one trailing line end, as
// lib/cli.js's --password-stdin.
func readPassword(stdin io.Reader) (string, error) {
	if stdin == nil {
		return "", nil
	}
	data, err := io.ReadAll(stdin)
	if err != nil {
		return "", fmt.Errorf("reading the password from stdin: %w", err)
	}
	s := strings.TrimSuffix(string(data), "\n")
	if len(s) < len(data) {
		s = strings.TrimSuffix(s, "\r")
	}
	return s, nil
}
