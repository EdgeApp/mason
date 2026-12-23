package cdp

// maestro-d: the file choosers a page opens. Headless Chromium cancels a
// file chooser as soon as it opens, so a page whose upload button calls
// input.click() saw "cancel" before uploadFile could answer it. Each tab
// therefore intercepts its choosers (CDP Page.setInterceptFileChooserDialog)
// from when it is set up, and Page.fileChooserOpened is kept for uploadFile
// to fill (DOM.setFileInputFiles on the chooser's input).

import (
	"sync"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// pageChoosers is one tab's file choosers.
type pageChoosers struct {
	watched bool
	seq     int                          // choosers opened so far
	last    *proto.PageFileChooserOpened // the latest, until uploadFile fills it
	opened  chan struct{}                // closed (and replaced) when one opens
}

// fileChooserTracker is the driver's file chooser state, by tab.
type fileChooserTracker struct {
	mu    sync.Mutex
	pages map[proto.TargetTargetID]*pageChoosers
}

func (t *fileChooserTracker) pageLocked(page *rod.Page) *pageChoosers {
	if t.pages == nil {
		t.pages = make(map[proto.TargetTargetID]*pageChoosers)
	}
	pc := t.pages[page.TargetID]
	if pc == nil {
		pc = &pageChoosers{opened: make(chan struct{})}
		t.pages[page.TargetID] = pc
	}
	return pc
}

// watchFileChoosers intercepts page's file choosers and keeps each one it
// opens, once per page.
func (d *Driver) watchFileChoosers(page *rod.Page) {
	if page == nil {
		return
	}
	t := &d.choosers
	t.mu.Lock()
	pc := t.pageLocked(page)
	if pc.watched {
		t.mu.Unlock()
		return
	}
	pc.watched = true
	t.mu.Unlock()
	if err := (proto.PageSetInterceptFileChooserDialog{Enabled: true}).Call(page); err != nil {
		logger.Warn("[browser] cannot intercept the file chooser on %s: %v", page.TargetID, err)
	}
	wait := page.EachEvent(func(e *proto.PageFileChooserOpened) bool {
		t.mu.Lock()
		pc := t.pageLocked(page)
		pc.seq++
		pc.last = e
		close(pc.opened)
		pc.opened = make(chan struct{})
		t.mu.Unlock()
		return false
	})
	go wait()
}

// sessionPage is the page whose session the selected frame's document is in:
// the frame's own, that of the nearest frame above it with one, or the tab.
func (d *Driver) sessionPage() *rod.Page {
	if page := d.frameSessions[d.doc().TargetID]; page != nil {
		return page
	}
	return d.page
}

// forgetFileChoosers drops the state of a session that ended.
func (d *Driver) forgetFileChoosers(id proto.TargetTargetID) {
	d.choosers.mu.Lock()
	defer d.choosers.mu.Unlock()
	delete(d.choosers.pages, id)
}

// chooserMark is how many choosers page has opened, for awaitChooser.
func (d *Driver) chooserMark(page *rod.Page) int {
	t := &d.choosers
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.pageLocked(page).seq
}

// awaitChooser waits up to timeout for a chooser page opened after mark,
// takes it and returns it; nil when none opened. With mark < 0 a chooser
// already open and not yet filled is taken at once.
func (d *Driver) awaitChooser(page *rod.Page, mark int, timeout time.Duration) *proto.PageFileChooserOpened {
	t := &d.choosers
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	for {
		t.mu.Lock()
		pc := t.pageLocked(page)
		if pc.last != nil && (mark < 0 || pc.seq > mark) {
			e := pc.last
			pc.last = nil
			t.mu.Unlock()
			return e
		}
		opened := pc.opened
		t.mu.Unlock()
		select {
		case <-opened:
		case <-deadline.C:
			return nil
		}
	}
}
