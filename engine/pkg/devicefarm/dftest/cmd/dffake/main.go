// Command dffake serves the dftest fake of AWS Device Farm on its own, for
// end-to-end runs that point a separate process at it with
// MAESTRO_D_DEVICEFARM_ENDPOINT:
//
//	dffake --listen 127.0.0.1:19710 [--require-access-key AKID…]
//
// It prints its URL, then one line per Device Farm operation with the access
// key id it was signed with, and runs until it is interrupted. It is a test
// tool: it holds no real credential and reaches no AWS.
package main

import (
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/devicefarm/dftest"
)

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr, interrupted())) }

// interrupted is closed on SIGINT or SIGTERM.
func interrupted() <-chan struct{} {
	done := make(chan struct{})
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sig
		close(done)
	}()
	return done
}

func run(args []string, stdout, stderr io.Writer, stop <-chan struct{}) int {
	fs := flag.NewFlagSet("dffake", flag.ContinueOnError)
	fs.SetOutput(stderr)
	listen := fs.String("listen", "127.0.0.1:0", "HOST:PORT to serve the fake on")
	key := fs.String("require-access-key", "", "the only access key id the fake accepts")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(stderr, "dffake takes no arguments, got %q\n", fs.Arg(0))
		return 2
	}
	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		fmt.Fprintf(stderr, "dffake: %v\n", err)
		return 1
	}
	f := dftest.NewServerOn(ln)
	defer f.Close()
	f.RequireAccessKey(*key)
	f.SetLog(func(r dftest.Request) {
		key := r.KeyID
		if key == "" {
			key = "-"
		}
		fmt.Fprintf(stdout, "%s %s key=%s\n", r.At.UTC().Format(time.RFC3339Nano), r.Op, key)
	})
	fmt.Fprintf(stdout, "dffake listening on %s\n", f.URL())
	<-stop
	return 0
}
