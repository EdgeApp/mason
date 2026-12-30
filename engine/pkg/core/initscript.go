package core

// maestro-d: init scripts, which a browser runs before every document's own
// scripts. Only the browser driver has them: the executor asks for this
// interface and answers UNSUPPORTED for any other driver.

import (
	"errors"
	"fmt"
	"io"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// The limits of a session's init scripts. Sizes are bytes of UTF-8.
const (
	MaxInitScriptBytes  = 4 << 20  // one script
	MaxInitScriptsBytes = 16 << 20 // all of a session's
	MaxInitScripts      = 32
	maxInitScriptName   = 128 // characters
)

// InitScript is a script the browser runs in each new document before the
// document's own.
type InitScript struct {
	// Name is what removes or replaces the script. It may be empty.
	Name   string
	Source string
	// AllFrames runs the script in every frame, not only in a tab's top
	// document.
	AllFrames bool
}

// InitScripter is a driver that runs init scripts. Both steps take effect
// from each tab's next document.
type InitScripter interface {
	// AddInitScript adds script after the others, in place of the one that
	// has its name.
	AddInitScript(step *flow.AddInitScriptStep, script InitScript) *CommandResult
	RemoveInitScript(step *flow.RemoveInitScriptStep) *CommandResult
}

// ErrInitScriptLimit marks a script that would take its session past
// MaxInitScripts or MaxInitScriptsBytes.
var ErrInitScriptLimit = errors.New("too many init scripts")

// CheckInitScript refuses a script the browser is not to be given. No error
// quotes the script.
func CheckInitScript(s InitScript) error {
	switch {
	case s.Source == "":
		return errors.New("the init script is empty")
	case len(s.Source) > MaxInitScriptBytes:
		return tooLargeInitScript(int64(len(s.Source)))
	case !utf8.ValidString(s.Source):
		return errors.New("the init script is not UTF-8 text")
	case utf8.RuneCountInString(s.Name) > maxInitScriptName:
		return fmt.Errorf("the init script's name is over %d characters", maxInitScriptName)
	}
	return nil
}

func tooLargeInitScript(size int64) error {
	return fmt.Errorf("the init script has %d bytes; the most is %d", size, MaxInitScriptBytes)
}

// CheckInitScriptTotal refuses a session's scripts when they are more than
// MaxInitScripts, or than MaxInitScriptsBytes together.
func CheckInitScriptTotal(count, bytes int) error {
	if count > MaxInitScripts {
		return fmt.Errorf("%w: a session has at most %d", ErrInitScriptLimit, MaxInitScripts)
	}
	if bytes > MaxInitScriptsBytes {
		return fmt.Errorf("%w: together they would have %d bytes; the most is %d", ErrInitScriptLimit, bytes, MaxInitScriptsBytes)
	}
	return nil
}

// CheckInitScripts refuses the scripts a session is to start with when one
// is refused, two share a name, or they pass a limit.
func CheckInitScripts(scripts []InitScript) error {
	names, bytes := map[string]bool{}, 0
	for i, s := range scripts {
		if err := CheckInitScript(s); err != nil {
			return fmt.Errorf("init script %d: %w", i+1, err)
		}
		if s.Name != "" && names[s.Name] {
			return fmt.Errorf("two init scripts are named %q", s.Name)
		}
		names[s.Name] = true
		bytes += len(s.Source)
	}
	return CheckInitScriptTotal(len(scripts), bytes)
}

// ReadInitScript reads a script's file. One over MaxInitScriptBytes is
// refused by its size, unread.
func ReadInitScript(path string) (string, error) {
	f, info, err := OpenRegular(path)
	if err != nil {
		return "", fmt.Errorf("read the init script: %w", err)
	}
	defer f.Close()
	if info.Size() > MaxInitScriptBytes {
		return "", tooLargeInitScript(info.Size())
	}
	data, err := io.ReadAll(io.LimitReader(f, MaxInitScriptBytes+1))
	if err != nil {
		return "", fmt.Errorf("read the init script: %w", err)
	}
	return string(data), nil
}
