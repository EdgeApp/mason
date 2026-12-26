package client

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// maxSocketPath is src/node/control.ts's limit: a Unix socket path is
// about 104 bytes at most.
const maxSocketPath = 100

// ControlTimeout is how long a control request waits for its answer.
const ControlTimeout = 30 * time.Second

// SocketPath is the control socket of the data directory dir, as
// src/node/control.ts's controlSocketPath names it: <dir>/control.sock, or,
// when that is longer than 100 bytes, a per-directory socket in
// <realpath /tmp>/mason-control-<uid of dir's owner>.
func SocketPath(dir string) string {
	tmp, err := filepath.EvalSymlinks("/tmp")
	if err != nil {
		tmp = "/tmp"
	}
	return socketPath(dir, ownerOf, tmp)
}

// ownerOf is dir's owner, or this process's uid when dir is missing.
func ownerOf(dir string) int {
	if st, err := os.Stat(dir); err == nil {
		if sys, ok := st.Sys().(*syscall.Stat_t); ok {
			return int(sys.Uid)
		}
	}
	return os.Getuid()
}

func socketPath(dir string, owner func(string) int, tmp string) string {
	inside := filepath.Join(dir, "control.sock")
	if len(inside) <= maxSocketPath {
		return inside
	}
	sum := sha256.Sum256([]byte(dir))
	name := hex.EncodeToString(sum[:])[:24]
	return filepath.Join(tmp, fmt.Sprintf("mason-control-%d", owner(dir)), name+".sock")
}

// NotRunning is a data directory with no node answering on its socket.
type NotRunning struct{ Dir string }

func (e *NotRunning) Error() string { return "No Mason node is running at " + e.Dir }

// ControlError is a node's ok:false answer.
type ControlError struct{ Message string }

func (e *ControlError) Error() string { return e.Message }

// Control sends commands to the node at one data directory.
type Control struct {
	// Dir is the data directory, absolute.
	Dir string
	// Version is this CLI's version, sent with each command.
	Version string
	Timeout time.Duration
}

// unknownCommand is the whole answer of a node on Mason 2.14 or earlier to
// a command it does not have; a later one names the command and both versions.
const unknownCommand = "Unknown control command"

// NewControl is the control client, of a mason CLI of version, of the data
// directory dir.
func NewControl(dir, version string) (*Control, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	return &Control{Dir: abs, Version: version, Timeout: ControlTimeout}, nil
}

// Request sends one command, {"command","args","version"} on one line,
// reads the answer to EOF and returns its result: {"ok":true,"result"} or
// {"ok":false,"error"}, which is a *ControlError. The refusal of a command
// the node does not have names the command and both versions.
func (c *Control) Request(command string, args any, result any) error {
	err := c.send(command, args, result)
	var refused *ControlError
	if !errors.As(err, &refused) || refused.Message != unknownCommand {
		return err
	}
	var status struct {
		Version string `json:"version"`
	}
	node := ""
	if c.send("status", nil, &status) == nil && daemon.ReadMasonVersion(status.Version) != "" {
		node = "this node runs Mason " + status.Version + "; "
	}
	return &ControlError{fmt.Sprintf("%s %q (%sthis mason CLI is %s)", unknownCommand, command, node, c.Version)}
}

func (c *Control) send(command string, args any, result any) error {
	if args == nil {
		args = map[string]any{}
	}
	line, err := json.Marshal(struct {
		Command string `json:"command"`
		Args    any    `json:"args"`
		Version string `json:"version,omitempty"`
	}{command, args, c.Version})
	if err != nil {
		return err
	}
	timeout := c.Timeout
	if timeout == 0 {
		timeout = ControlTimeout
	}
	conn, err := net.DialTimeout("unix", SocketPath(c.Dir), timeout)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED) {
			return &NotRunning{c.Dir}
		}
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(timeout))
	if _, err := conn.Write(append(line, '\n')); err != nil {
		return err
	}
	data, err := io.ReadAll(conn)
	if err != nil {
		var ne net.Error
		if errors.As(err, &ne) && ne.Timeout() {
			return fmt.Errorf("the node at %s did not answer within %s", c.Dir, timeout)
		}
		return err
	}
	var reply struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result"`
		Error  string          `json:"error"`
	}
	if err := json.Unmarshal(data, &reply); err != nil {
		return errors.New("Invalid control reply") //nolint:staticcheck // the node's own words
	}
	if !reply.OK {
		if reply.Error == "" {
			reply.Error = "Command failed"
		}
		return &ControlError{reply.Error}
	}
	if result == nil {
		return nil
	}
	return json.Unmarshal(reply.Result, result)
}
