package cmds

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
)

// terminal is where a prompt asks its question: /dev/tty, so stdin and
// stdout stay the command's own. hide turns the echo of what is typed off
// and returns what turns it back on.
type terminal struct {
	rw    io.ReadWriter
	hide  func() (restore func(), err error)
	close func() error
}

// openTerminal opens the controlling terminal; tests swap it for a fake.
var openTerminal = func() (*terminal, error) {
	f, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		return nil, err
	}
	return &terminal{rw: f, hide: func() (func(), error) { return hideInput(f.Fd()) }, close: f.Close}, nil
}

// raise sends a signal to mason itself; tests swap it.
var raise = func(sig syscall.Signal) { _ = syscall.Kill(os.Getpid(), sig) }

// errNoAnswer is a prompt the terminal closed (Ctrl-D) before a line.
var errNoAnswer = errors.New("No answer was typed") //nolint:staticcheck // lib/cli.js's words

// terminalPrompt asks question on the terminal and reads one line, trimmed.
// A hidden answer is not echoed. A fresh read of the terminal per prompt
// reads one line and nothing after it, so the two-factor code typed after
// the password is the next prompt's.
func terminalPrompt(question string, hidden bool) (string, error) {
	t, err := openTerminal()
	if err != nil {
		return "", fmt.Errorf("there is no terminal to ask %q on (%v); give it as an option or on stdin", strings.TrimSpace(question), err)
	}
	defer func() { _ = t.close() }()
	// The echo goes off before the question shows, so nothing typed once it
	// shows is echoed.
	if hidden {
		restore, err := t.hide()
		if err != nil {
			return "", err
		}
		// Ctrl-C ends the prompt with the echo back on, then stops mason
		// as it would have.
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
		done := make(chan struct{})
		go func() {
			select {
			case sig := <-signals:
				restore()
				_, _ = io.WriteString(t.rw, "\n")
				signal.Stop(signals)
				if s, ok := sig.(syscall.Signal); ok {
					raise(s)
				}
			case <-done:
			}
		}()
		defer func() {
			close(done)
			signal.Stop(signals)
			restore()
			_, _ = io.WriteString(t.rw, "\n")
		}()
	}
	if _, err := io.WriteString(t.rw, question); err != nil {
		return "", err
	}
	return readLine(t.rw)
}

// readLine reads up to a newline, one byte at a time: nothing is read
// past it.
func readLine(r io.Reader) (string, error) {
	var line []byte
	b := make([]byte, 1)
	for {
		n, err := r.Read(b)
		if n == 1 {
			if b[0] == '\n' {
				return strings.TrimSpace(string(line)), nil
			}
			line = append(line, b[0])
		}
		if errors.Is(err, io.EOF) {
			return "", errNoAnswer
		}
		if err != nil {
			return "", err
		}
	}
}

// hideInput turns the terminal's echo off, and returns what turns it
// back on.
func hideInput(fd uintptr) (func(), error) {
	old, err := getTermios(fd)
	if err != nil {
		return nil, fmt.Errorf("the terminal's echo cannot be turned off: %w", err)
	}
	quiet := *old
	quiet.Lflag &^= syscall.ECHO
	quiet.Lflag |= syscall.ICANON | syscall.ISIG
	if err := setTermios(fd, &quiet); err != nil {
		return nil, fmt.Errorf("the terminal's echo cannot be turned off: %w", err)
	}
	return func() { _ = setTermios(fd, old) }, nil
}
