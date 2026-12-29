package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The <iframe>s around the frame switchFrame selected.

import (
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// ownerFrame is an <iframe> between the tab's document and an element's.
type ownerFrame struct {
	page *rod.Page              // the document the <iframe> is in
	node proto.DOMBackendNodeID // the <iframe>, or elem
	elem *rod.Element
	own  bool // its document has a session, so a viewport, of its own
	// inside is its document, nil when elem's contentWindow is the way to it.
	inside *rod.Page
}

// levelOwners are the <iframe>s of the selection, outermost first.
func (d *Driver) levelOwners() []ownerFrame {
	owners := make([]ownerFrame, len(d.frame.levels))
	for i, l := range d.frame.levels {
		owners[i] = ownerFrame{page: l.parent, node: l.owner, own: l.document == 0, inside: l.page}
	}
	return owners
}
