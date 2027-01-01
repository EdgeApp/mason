//go:build linux && amd64

package cdp

import (
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/launcher"
	"github.com/go-rod/rod/lib/launcher/flags"
	"github.com/go-rod/rod/lib/proto"
)

// A page's process that crashes ends without the stack trace Chromium's signal
// handler writes on Linux: it looks up the name of every frame first, for many
// seconds on a slow machine, and nobody is told of the crash meanwhile. Without
// the flag Chromium does write one.
func TestCrashedPageWritesNoSignalTrace(t *testing.T) {
	useBrowserDir()
	bin, err := chromiumBin(chromiumDownload())
	if err != nil {
		t.Fatal(err)
	}
	launch := func() *launcher.Launcher {
		return browserLauncher(Config{Headless: true, UserDataDir: t.TempDir()}, bin)
	}
	if out := outputOfACrash(t, launch()); strings.Contains(out, crashTrace) {
		t.Errorf("the signal handler of the crashed page wrote a stack trace:\n%s", out)
	}
	if out := outputOfACrash(t, launch().Delete(flags.Flag(noCrashTrace))); !strings.Contains(out, crashTrace) {
		t.Errorf("without --%s Chromium wrote no stack trace, so this test sees none:\n%s", noCrashTrace, out)
	}
}

// crashTrace begins the trace of Chromium's signal handler.
const crashTrace = "Received signal"

// outputOfACrash is what l's browser prints until it tells of the crash of a
// page or has begun a trace, which can take it many seconds to end.
func outputOfACrash(t *testing.T, l *launcher.Launcher) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), launchTimeout+crashTold)
	defer cancel()
	printed, out := launcher.NewURLParser().Context(ctx), &tailBuffer{max: 1 << 20}
	p, err := startProcess(ctx, l, false, io.MultiWriter(out, printed))
	if err != nil {
		t.Fatal(err)
	}
	defer p.Kill()
	controlURL, err := p.controlURL(ctx, printed)
	if err != nil {
		t.Fatal(err)
	}
	b := rod.New().Context(ctx).ControlURL(controlURL)
	if err := b.Connect(); err != nil {
		t.Fatal(err)
	}
	page, err := b.Page(proto.TargetCreateTarget{URL: "about:blank"})
	if err != nil {
		t.Fatal(err)
	}
	wait, told := b.WaitEvent(&proto.TargetTargetCrashed{}), make(chan struct{})
	go func() { wait(); close(told) }()
	go func() { _ = proto.PageCrash{}.Call(page) }() // gets no answer
	for ended := false; !ended && !strings.Contains(out.String(), crashTrace); {
		select {
		case <-told:
			ended = true
		case <-time.After(20 * time.Millisecond):
		}
	}
	if ctx.Err() != nil {
		t.Fatal("the browser did not tell of the crash")
	}
	p.Kill()
	if !p.exitsWithin(cleanupWait) {
		t.Fatal("the killed browser's output did not end")
	}
	return out.String()
}
