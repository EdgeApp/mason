package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Acting in the frame switchFrame selected.

import (
	"context"
	"time"

	"github.com/go-rod/rod/lib/proto"
)

const (
	// frameAliveWait is how long the tab may take to answer that it is there.
	frameAliveWait = 2 * time.Second
)

// Variables, so that a test which sits one of them out can shorten it.
var (
	// answerWait is how long a call has for its answer once the document it
	// was for has ended.
	answerWait = time.Second
)

// watchFrame is a context that ends once the selected frame is gone: when its
// session ends, when the page removes it or a frame around it, or when one of
// those or the tab gets another document; and, if navigated, when the frame
// itself does. It makes no call.
func (d *Driver) watchFrame(navigated bool) (present context.Context, stop context.CancelFunc) {
	around := map[proto.PageFrameID]bool{proto.PageFrameID(d.page.TargetID): true}
	for _, id := range d.frame.ids() {
		around[id] = true
	}
	own := d.frame.last().id
	ctx, cancel := context.WithCancel(d.doc().GetContext())
	events := d.browser.Context(ctx).Event()
	go func() {
		defer cancel()
		for msg := range events {
			var shows proto.PageFrameNavigated
			var leaves proto.PageFrameDetached
			switch {
			case msg.Load(&shows):
				if around[shows.Frame.ID] && (navigated || shows.Frame.ID != own) {
					return
				}
			case msg.Load(&leaves):
				// Its document goes to another process with a navigation.
				moves := leaves.Reason == proto.PageFrameDetachedReasonSwap
				if around[leaves.FrameID] && (navigated || !moves) {
					return
				}
			}
		}
	}()
	return ctx, cancel
}

// outlive is ctx for a call that document may answer: it ends with why once
// document has been over for answerWait.
func outlive(ctx, document context.Context, why error) (bounded context.Context, stop func()) {
	ctx, cancel := context.WithCancelCause(ctx)
	wait := answerWait
	ends := context.AfterFunc(document, func() { time.AfterFunc(wait, func() { cancel(why) }) })
	return ctx, func() { ends(); cancel(nil) }
}
