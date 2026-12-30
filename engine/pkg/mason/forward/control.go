package forward

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"slices"
	"syscall"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
)

// The control protocol: a caller connects to the broker's socket, writes
// one Request as a JSON line and reads one Response line.

// Ops a Request names.
const (
	OpAdd = "add"
	// OpAddToDevice adds a forward toward the device. It is an op of its
	// own because an older broker ignores the fields it does not know: it
	// would take an add with a target for a forward toward the agent.
	OpAddToDevice = "addToDevice"
	OpList        = "ls"
	OpRemove      = "rm"
	OpStatus      = "status"
)

// Request is one call to the broker.
type Request struct {
	Op string `json:"op"`
	// add, addToDevice: the forward's device, lease, local address, owner
	// and label. The local address is what an add's connections reach, and
	// what an addToDevice listens on (DefaultListen when empty).
	Device   string `json:"device,omitempty"`
	Lease    string `json:"lease,omitempty"`
	Local    string `json:"local,omitempty"`
	OwnerPid int    `json:"ownerPid,omitempty"`
	Label    string `json:"label,omitempty"`
	// addToDevice: what the forward connects to on the device
	// (daemon.ParseForwardTarget).
	Target string `json:"target,omitempty"`
	// rm: the forward.
	Forward string `json:"forward,omitempty"`
}

// Info is one forward the broker carries.
type Info struct {
	Forward string `json:"forward"`
	Device  string `json:"device"`
	Lease   string `json:"lease"`
	Label   string `json:"label,omitempty"`
	// Direction is daemon.ForwardToAgent or daemon.ForwardToDevice. Empty
	// is an older broker's, which has only the first.
	Direction string `json:"direction"`
	// DeviceHost and DevicePort are where the device reaches a forward
	// toward the agent; Target is what one toward the device connects to.
	DeviceHost string `json:"deviceHost,omitempty"`
	DevicePort int    `json:"devicePort,omitempty"`
	Target     string `json:"target,omitempty"`
	// Local is the address on this machine: what a forward toward the
	// agent reaches, or where the broker listens for one toward the device.
	Local      string `json:"local"`
	OwnerPid   int    `json:"ownerPid"`
	OwnerAlive bool   `json:"ownerAlive"`
	AddedAt    string `json:"addedAt"`
	// Attached is true while the forward's stream is open.
	Attached bool `json:"attached"`
	// Removing is a forward that is to go, but that its node has not
	// deleted yet.
	Removing bool `json:"removing,omitempty"`
}

// Status is the broker's state.
type Status struct {
	Running   bool   `json:"running"`
	Pid       int    `json:"pid,omitempty"`
	UptimeSec int    `json:"uptimeSec,omitempty"`
	Forwards  int    `json:"forwards"`
	Master    string `json:"master,omitempty"`
	// Connection is the WebSocket's state: connecting, connected or
	// reconnecting.
	Connection string `json:"connection,omitempty"`
	// LastError is why the WebSocket last failed, when it did.
	LastError string `json:"lastError,omitempty"`
}

// Response answers a Request.
type Response struct {
	OK       bool              `json:"ok"`
	Error    *daemon.ErrorBody `json:"error,omitempty"`
	Forward  *Info             `json:"forward,omitempty"`
	Forwards []Info            `json:"forwards,omitempty"`
	Status   *Status           `json:"status,omitempty"`
	// Exiting is a refusal by a broker that is on its way out and did
	// nothing: a new one can take the call.
	Exiting bool `json:"exiting,omitempty"`
}

// Err is the response's error, nil when it is OK.
func (r *Response) Err() error {
	if r.OK {
		return nil
	}
	if r.Error == nil {
		return daemon.Errorf(daemon.CodeInternal, "the forward broker failed without saying why")
	}
	return &daemon.Error{ErrorBody: *r.Error}
}

// ErrNotRunning is a call that found no broker on the socket.
var ErrNotRunning = errors.New("no forward broker is running")

// Call sends req to the broker on p's socket and waits up to timeout for
// its answer. ErrNotRunning when nothing listens there.
func Call(p Paths, req Request, timeout time.Duration) (*Response, error) {
	c, err := net.DialTimeout("unix", p.Sock, time.Second)
	if err != nil {
		return nil, ErrNotRunning
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(timeout))
	data, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	if _, err := c.Write(append(data, '\n')); err != nil {
		return nil, fmt.Errorf("forward broker: %w", err)
	}
	line, err := bufio.NewReaderSize(c, 64<<10).ReadBytes('\n')
	if err != nil {
		return nil, fmt.Errorf("forward broker: no answer: %w", err)
	}
	var res Response
	if err := json.Unmarshal(line, &res); err != nil {
		return nil, fmt.Errorf("forward broker: %w", err)
	}
	return &res, nil
}

// errOldBroker is an addToDevice that reached a broker an older mason
// started, which does not know the op.
var errOldBroker = daemon.Errorf(daemon.CodeCapabilityUnavailable,
	"the running forward broker is older than this mason and cannot forward toward a device; it exits after its last forward ends")

// unknownOp is the refusal of an op this broker does not know. A newer
// mason reads it (Add), so its code and wording stay.
func unknownOp(op string) *daemon.Error {
	return daemon.Errorf(daemon.CodeUsage, "forward broker: unknown op %q", op)
}

// Add has the broker on p's socket add req's forward, toward the device
// when it names a target, starting a broker with spawn when none runs, and
// starting the next when the one it reached was just exiting.
func Add(p Paths, spawn Spawner, req Request, timeout time.Duration) (*Response, error) {
	req.Op = OpAdd
	if req.Target != "" {
		req.Op = OpAddToDevice
	}
	for try := 1; ; try++ {
		if err := Ensure(p, spawn, StartWait); err != nil {
			return nil, err
		}
		res, err := Call(p, req, timeout)
		if exited := errors.Is(err, ErrNotRunning) || err == nil && res.Exiting; exited && try < 3 {
			continue
		}
		if unknown := unknownOp(OpAddToDevice); err == nil && req.Op == OpAddToDevice && res.Error != nil &&
			res.Error.Code == unknown.Code && res.Error.Message == unknown.Message {
			return nil, errOldBroker
		}
		return res, err
	}
}

// StartWait is how long Ensure waits for a broker it started to answer.
const StartWait = 5 * time.Second

// LockFDEnv names the descriptor a starting broker inherits its lock on
// (the starter took it, so no other broker can start in between).
const LockFDEnv = "MASON_FORWARD_LOCK_FD"

// Spawner starts a broker detached, handing it lock (the broker's lock,
// held), and returns once it is started.
type Spawner func(lock *os.File) error

// Ensure makes sure a broker answers on p's socket: when none does, it
// takes the lock, asks again, and when still nobody answers it starts one
// with spawn, handing it the lock, and waits up to wait for its socket.
// Callers that run at once start one broker: the lock is held from the
// check to the broker's exit.
func Ensure(p Paths, spawn Spawner, wait time.Duration) error {
	if ping(p) {
		return nil
	}
	if err := p.ensureDir(); err != nil {
		return err
	}
	deadline := time.Now().Add(wait)
	for {
		lock, err := fsage.TryLockFile(p.Lock)
		switch {
		case err == nil:
			if ping(p) {
				fsage.UnlockFile(lock)
				return nil
			}
			err = spawn(lock)
			// The broker holds the lock through its own descriptor;
			// closing ours leaves it held (flock locks the open file).
			_ = lock.Close()
			if err != nil {
				return fmt.Errorf("starting the forward broker: %w", err)
			}
			return waitSocket(p, deadline)
		case !errors.Is(err, fsage.ErrLocked):
			return err
		}
		// A broker (or a caller starting one) holds the lock.
		if ping(p) {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("the forward broker did not answer on %s within %s (see %s)", p.Sock, wait, p.Log)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func waitSocket(p Paths, deadline time.Time) error {
	for {
		if ping(p) {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("the forward broker did not answer on %s in time (see %s)", p.Sock, p.Log)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// ping reports a broker answering status on p's socket.
func ping(p Paths) bool {
	res, err := Call(p, Request{Op: OpStatus}, 2*time.Second)
	return err == nil && res.OK
}

// SpawnCommand is a Spawner that runs exe with args, detached in its own
// session, its output appended to the broker's log, the lock passed as
// descriptor 3. It runs in the broker's own directory: it serves every
// caller, so it must not hold the first one's, which a cleanup of that
// directory's processes would then end. args and env name no relative
// path.
func SpawnCommand(p Paths, exe string, args, env []string) Spawner {
	return func(lock *os.File) error {
		logf, err := os.OpenFile(p.Log, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return err
		}
		defer logf.Close()
		null, err := os.Open(os.DevNull)
		if err != nil {
			return err
		}
		defer null.Close()
		cmd := exec.Command(exe, args...)
		cmd.Dir = p.Dir
		cmd.Env = append(slices.Clone(env), LockFDEnv+"=3")
		cmd.Stdin, cmd.Stdout, cmd.Stderr = null, logf, logf
		cmd.ExtraFiles = []*os.File{lock}
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := cmd.Start(); err != nil {
			return err
		}
		// Reap it if it exits while this caller still runs; otherwise
		// it outlives the caller.
		go func() { _ = cmd.Wait() }()
		return nil
	}
}

// InheritedLock is the lock a starter handed this broker (LockFDEnv), or
// nil.
func InheritedLock(getenv func(string) string) *os.File {
	if getenv(LockFDEnv) != "3" {
		return nil
	}
	f := os.NewFile(3, "forward.lock")
	if f == nil {
		return nil
	}
	if _, err := f.Stat(); err != nil {
		return nil
	}
	return f
}
