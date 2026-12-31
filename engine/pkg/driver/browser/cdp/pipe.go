package cdp

// pipe.go (maestro-d): a web-only browser speaks CDP over a pipe, not a
// TCP port. go-rod's launcher starts Chrome with --remote-debugging-port,
// a DevTools HTTP and WebSocket server on 127.0.0.1 that answers any page
// loaded from its own origin: a page there could open a file: tab or set
// the download directory to anywhere the engine user can write. With
// --remote-debugging-pipe Chrome reads commands from fd 3 and writes
// replies and events to fd 4, NUL-terminated, and opens no port at all.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/launcher/flags"
)

// pipeBrowser is a Chrome started with --remote-debugging-pipe. It is the
// profileLauncher of a web-only Driver and the transport (cdp.WebSocketable)
// of its CDP client.
type pipeBrowser struct {
	*browserProcess

	in  *os.File // our end of Chrome's fd 3
	out *os.File // our end of Chrome's fd 4
	br  *bufio.Reader

	sendMu sync.Mutex
}

// pipeReadyID is the id of the first call startPipeBrowser makes itself,
// far above the ids go-rod's client counts up from 1.
const pipeReadyID = 1 << 30

// startPipeBrowser starts the browser l describes with a CDP pipe in place
// of its DevTools port, in a launchd job when inJob is set, and waits, up to
// ctx, for it to answer Browser.getVersion. On any error the browser it
// started is killed; its profile is left to the caller.
func startPipeBrowser(ctx context.Context, l *launcher.Launcher, inJob bool) (*pipeBrowser, error) {
	l = l.Delete(flags.RemoteDebuggingPort).Set("remote-debugging-pipe")

	// Chrome reads fd 3 and writes fd 4.
	chromeIn, ourIn, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	ourOut, chromeOut, err := os.Pipe()
	if err != nil {
		_ = chromeIn.Close()
		_ = ourIn.Close()
		return nil, err
	}
	// The tail of what Chrome prints goes into a failed start's error: its
	// own reason (a sandbox or zygote failure, a missing library, a flag it
	// rejects), as go-rod's port launch reports it.
	output := &tailBuffer{max: pipeOutputTail}
	proc, err := startProcess(ctx, l, inJob, output, chromeIn, chromeOut)
	// Chrome holds its own copies now; ours would keep the pipe open
	// after it exits.
	_ = chromeIn.Close()
	_ = chromeOut.Close()
	if err != nil {
		_ = ourIn.Close()
		_ = ourOut.Close()
		return nil, err
	}
	p := &pipeBrowser{browserProcess: proc, in: ourIn, out: ourOut, br: bufio.NewReader(ourOut)}
	if err := p.ready(ctx); err != nil {
		// Only of a browser that ended by itself, not of one killed here. It
		// closes its pipe a moment before it is gone.
		if ctx.Err() == nil {
			select {
			case <-p.gone:
				if p.ended != "" {
					err = fmt.Errorf("%w; the browser ended with %s", err, p.ended)
				}
			case <-time.After(lastOutputWait):
			}
		}
		p.Kill()
		if p.exitsWithin(cleanupWait) {
			if msg := strings.TrimSpace(output.String()); msg != "" {
				err = fmt.Errorf("%w; the browser printed: %s", err, msg)
			}
		}
		return nil, err
	}
	return p, nil
}

// pipeOutputTail is how much of a pipe browser's output a failed start
// keeps for its error.
const pipeOutputTail = 2048

// ready sends Browser.getVersion and reads replies until its own arrives.
// A browser that has not answered when ctx ends is left for the caller to
// kill, which also ends the read.
func (p *pipeBrowser) ready(ctx context.Context) error {
	req := fmt.Sprintf(`{"id":%d,"method":"Browser.getVersion"}`, pipeReadyID)
	if err := p.Send([]byte(req)); err != nil {
		return fmt.Errorf("the browser exited before it answered on its DevTools pipe: %w", err)
	}
	done := make(chan error, 1)
	go func() {
		for {
			msg, err := p.Read()
			if err != nil {
				done <- fmt.Errorf("the browser exited before it answered on its DevTools pipe: %w", err)
				return
			}
			var res struct {
				ID int `json:"id"`
			}
			if json.Unmarshal(msg, &res) == nil && res.ID == pipeReadyID {
				done <- nil
				return
			}
		}
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Send writes one message and its NUL terminator.
func (p *pipeBrowser) Send(data []byte) error {
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	buf := make([]byte, 0, len(data)+1)
	buf = append(append(buf, data...), 0)
	_, err := p.in.Write(buf)
	return err
}

// Read returns the next message, without its NUL terminator.
func (p *pipeBrowser) Read() ([]byte, error) {
	msg, err := p.br.ReadBytes(0)
	if err != nil {
		return nil, err
	}
	return msg[:len(msg)-1], nil
}

// Kill kills the browser and its helpers, and closes our ends of the pipe,
// which ends a pending Read.
func (p *pipeBrowser) Kill() {
	p.browserProcess.Kill()
	_ = p.in.Close()
	_ = p.out.Close()
}

// Cleanup waits for the browser to exit and removes its profile directory.
func (p *pipeBrowser) Cleanup() {
	p.browserProcess.Cleanup()
	_ = p.in.Close()
	_ = p.out.Close()
}

// launchPipeBrowser is launchBrowser for a web-only browser.
func launchPipeBrowser(newLauncher func() *launcher.Launcher, ownsProfile bool) (*pipeBrowser, error) {
	if !pipeSupported {
		return nil, errors.New("a web-only browser (a remote caller's browser device) runs on macOS and Linux only: it needs a DevTools pipe, which this engine does not open on this system")
	}
	var p *pipeBrowser
	err := launchRetrying(newLauncher, ownsProfile, "answer on its DevTools pipe", func(ctx context.Context, l *launcher.Launcher, inJob bool) (err error) {
		p, err = startPipeBrowser(ctx, l, inJob)
		return err
	})
	if err != nil {
		return nil, err
	}
	return p, nil
}

// tailBuffer keeps the last max bytes written to it.
type tailBuffer struct {
	mu  sync.Mutex
	max int
	b   []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.b = append(t.b, p...)
	if len(t.b) > t.max {
		t.b = t.b[len(t.b)-t.max:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.b)
}
