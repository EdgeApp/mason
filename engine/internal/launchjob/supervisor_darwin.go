package launchjob

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// hiddenArg makes this executable a job's supervisor:
// <executable> __launch-job <socket path> <launchd target of the job>.
const hiddenArg = "__launch-job"

const exitUsage = 64 // EX_USAGE

// requestWait bounds the supervisor's wait for the caller's request.
const requestWait = 10 * time.Second

// The caller and the supervisor talk over a unix socket. The supervisor says
// hello; the caller answers with one byte that carries the file descriptors,
// then the request; the supervisor answers with the command's pid or an
// error, and at the end, unless it was itself ended, with exited. The
// connection stays open meanwhile, so each side sees the other end.

// The strings travel as bytes, because JSON would change one that is not
// UTF-8.
type request struct {
	Path   []byte
	Args   [][]byte
	Env    [][]byte
	Dir    []byte
	Files  int    // descriptors sent: the output, then the extra files
	NoFile uint64 // open-file limit
	Umask  int
}

type reply struct {
	Supervisor int    `json:",omitempty"` // hello: the supervisor's pid
	PID        int    `json:",omitempty"` // the command's pid
	Exited     bool   `json:",omitempty"`
	Err        string `json:",omitempty"` // the command was not started
	// Errno is set when the command itself could not be started; Err alone
	// means that the supervisor could not start any.
	Errno syscall.Errno `json:",omitempty"`
	NoDir bool          `json:",omitempty"` // Errno is about its directory
}

// Main serves the hidden argument and exits, in a process that launchd
// started as a job's supervisor. In any other it records that this
// executable can be one, and returns. It is the first line of main: reading
// the umask sets it for a moment, which no other goroutine may see.
func Main() {
	umask = syscall.Umask(0o077)
	syscall.Umask(umask)
	hooked.Store(true)
	if len(os.Args) > 1 && os.Args[1] == hiddenArg {
		os.Exit(serve(os.Args[2:]))
	}
}

// serve is the supervisor's whole life. Its answer is the exit status.
func serve(args []string) int {
	if len(args) != 2 {
		return exitUsage
	}
	socket, target := args[0], args[1]
	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, syscall.SIGTERM)
	defer signal.Stop(sigs)

	conn, err := net.Dial("unix", socket)
	if err != nil {
		bootOutSelf(target, sigs)
		return 1
	}
	defer conn.Close()
	if supervise(conn.(*net.UnixConn), sigs) {
		bootOutSelf(target, sigs)
	}
	return 0
}

// bootOutSelf takes the supervisor's own job out of launchd, which answers
// with a SIGTERM and waits for the supervisor to end.
func bootOutSelf(target string, sigs <-chan os.Signal) {
	done := make(chan struct{})
	go func() {
		bootOut(target)
		close(done)
	}()
	select {
	case <-done:
	case <-sigs:
	}
}

// supervise runs the caller's command to its end, and reports whether the
// job is then the supervisor's to boot out. It is not after a SIGTERM:
// launchd is ending the job, or the caller boots it out when it sees the
// connection close with no report.
func supervise(conn *net.UnixConn, sigs <-chan os.Signal) bool {
	_ = conn.SetDeadline(time.Now().Add(requestWait))
	replies := json.NewEncoder(conn)
	if err := replies.Encode(reply{Supervisor: os.Getpid()}); err != nil {
		return true
	}
	req, files, err := receive(conn)
	if err != nil {
		_ = replies.Encode(reply{Err: err.Error()})
		return true
	}
	_ = conn.SetDeadline(time.Time{})

	pid, err := startCommand(req, files)
	closeAll(files)
	if err != nil {
		r := reply{Err: err.Error()}
		var pathErr *fs.PathError
		if errors.As(err, &pathErr) {
			errors.As(err, &r.Errno)
			r.NoDir = pathErr.Op == "chdir"
		}
		_ = replies.Encode(r)
		return true
	}
	command, _ := os.FindProcess(pid) // never fails on Unix
	exited := make(chan struct{})
	go func() {
		_, _ = command.Wait()
		close(exited)
	}()
	ownerGone := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, conn)
		close(ownerGone)
	}()
	// A caller that is gone already is seen as ownerGone.
	_ = replies.Encode(reply{PID: pid})

	select {
	case <-exited:
		_ = replies.Encode(reply{Exited: true})
		return true
	case <-ownerGone:
		_ = command.Kill()
		<-exited
		return true
	case <-sigs:
		_ = command.Kill()
		<-exited
		return false
	}
}

// receive reads the caller's descriptors, which are close-on-exec at once,
// and its request.
func receive(conn *net.UnixConn) (request, []int, error) {
	var req request
	first, oob := make([]byte, 1), make([]byte, 4096)
	n, oobn, flags, _, err := conn.ReadMsgUnix(first, oob)
	if err != nil {
		return req, nil, err
	}
	if n == 0 {
		return req, nil, io.EOF
	}
	var files []int
	messages, err := syscall.ParseSocketControlMessage(oob[:oobn])
	for i := 0; err == nil && i < len(messages); i++ {
		var fds []int
		fds, err = syscall.ParseUnixRights(&messages[i])
		files = append(files, fds...)
	}
	if err == nil {
		err = json.NewDecoder(conn).Decode(&req)
	}
	if err == nil && (flags&syscall.MSG_CTRUNC != 0 || len(files) != req.Files || len(files) == 0) {
		err = fmt.Errorf("%d of %d file descriptors arrived", len(files), req.Files)
	}
	if err != nil {
		closeAll(files)
		return req, nil, err
	}
	return req, files, nil
}

// startCommand starts the request's command with the received descriptors:
// the first is its output, the rest are 3 and up.
func startCommand(req request, files []int) (int, error) {
	null, err := syscall.Open(os.DevNull, syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return 0, fmt.Errorf("open %s: %v", os.DevNull, err)
	}
	defer syscall.Close(null)
	syscall.Umask(req.Umask) // the command inherits it
	fds := append([]int{null, files[0]}, files...)
	return spawn(string(req.Path), toStrings(req.Args), toStrings(req.Env), string(req.Dir), fds, req.NoFile)
}

func toBytes(in []string) [][]byte {
	out := make([][]byte, len(in))
	for i, s := range in {
		out[i] = []byte(s)
	}
	return out
}

func toStrings(in [][]byte) []string {
	out := make([]string, len(in))
	for i, b := range in {
		out[i] = string(b)
	}
	return out
}

func closeAll(fds []int) {
	for _, fd := range fds {
		_ = syscall.Close(fd)
	}
}
