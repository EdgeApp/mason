package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// A crashed tab. Its renderer is gone, and Chrome holds most commands sent to
// the tab until a navigation brings a new one, so each would wait for ever.
// What must answer on such a tab (the reads for a failed step's artifacts, a
// navigation, a browser script) looks here first and is ended by a crash that
// comes meanwhile: Chrome can tell of one seconds late. The screencast's start
// and stop do not: Chrome answers them on a crashed tab too.
// The network log learns of crashes and of the navigations that end them.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// pageReadTimeout bounds a read that runs outside the stall watchdog, past the
// wait of its own: a page that hangs must not hold its session for ever.
var pageReadTimeout = defaultStallTimeout

// layoutRestoreWait bounds putting the page's layout back after such a read.
const layoutRestoreWait = 5 * time.Second

// errClearCrashed is clearState's answer on a crashed tab, alone or in
// launchApp: the storage is cleared by the page, and none is there.
var errClearCrashed = fmt.Errorf("%w: open a page in it first (openLink), then clear its state", errTabCrashed)

// crashWatch is one tab as it was when crashes was called.
type crashWatch struct {
	log     *networkLog
	tab     *netTab
	crashed bool
	next    <-chan struct{} // closed by the tab's next crash; nil for a tab not known
}

func (l *networkLog) crashes(target proto.TargetTargetID) crashWatch {
	if l == nil {
		return crashWatch{}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	t := l.tabs[string(target)]
	if t == nil {
		return crashWatch{}
	}
	return crashWatch{log: l, tab: t, crashed: t.crashed, next: t.crash}
}

// until is ctx, also ended by the tab's next crash.
func (w crashWatch) until(ctx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(ctx)
	if w.next != nil {
		go func() {
			select {
			case <-w.next:
				cancel()
			case <-ctx.Done():
			}
		}()
	}
	return ctx, cancel
}

// again says whether the tab crashed since w was taken.
func (w crashWatch) again() bool {
	select {
	case <-w.next:
		return true
	default:
		return false
	}
}

// explain is err, or errTabCrashed when it is the end a crash put to a call.
func (w crashWatch) explain(err error) error {
	if errors.Is(err, context.Canceled) && w.again() {
		return errTabCrashed
	}
	return err
}

// whileAlive runs call on page until the tab crashes. On a tab that crashed
// before it runs nothing.
func (l *networkLog) whileAlive(page *rod.Page, call func(*rod.Page) error) error {
	watch := l.crashes(page.TargetID)
	if watch.crashed {
		return errTabCrashed
	}
	ctx, cancel := watch.until(page.GetContext())
	defer cancel()
	return watch.explain(call(page.Context(ctx)))
}

// evalScript runs a browser script, which the stall watchdog does not end when
// it names no timeout (ownRunTime).
func (d *Driver) evalScript(js string) (obj *proto.RuntimeRemoteObject, err error) {
	err = d.netlog.whileAlive(d.page, func(page *rod.Page) (err error) {
		obj, err = page.Eval(js)
		return err
	})
	return obj, err
}

// navigated notes that a navigation of the crashed tab went through, unless
// the page it went to crashed too.
func (w crashWatch) navigated() {
	w.log.mu.Lock()
	defer w.log.mu.Unlock()
	if !w.again() {
		w.tab.crashed = false
	}
}
