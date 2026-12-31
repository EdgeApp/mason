package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The frames of a tab, with their URLs, read from the browser without
// running a script in any of them.
//
// Page.getFrameTree on the tab's session lists the frames that share the
// tab's process. A frame in a process of its own (site isolation) is a
// target of type iframe instead, which Target.getTargets lists, and the
// frames of that process are in the tree of its own session. frameIndex
// attaches one session to each such target for as long as a switchFrame
// step runs, and reads its tree again only after the session reports a
// change, so a poll costs two calls however many frames the tab has.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

const (
	// frameSessionWait is how long one read waits for the trees of sessions
	// it has just opened; a busy frame's comes with a later read.
	frameSessionWait = 250 * time.Millisecond
	// frameAttachWait bounds one attach to, or detach from, a frame's
	// target, which the browser answers itself.
	frameAttachWait = 5 * time.Second
)

// errSilent is a session that left an earlier lookup without an answer.
var errSilent = errors.New("the frame does not answer")

// asker is call or ask.
type asker func(session string, req proto.Request, res any) error

// frameInfo is one frame of the tab.
type frameInfo struct {
	id, parent proto.PageFrameID
	url        string
	// host is the session of the process that holds the frame's document:
	// nil for the tab's.
	host *frameSession
}

// frameSession is the index's session on one separate-process frame. The
// index's mu guards every field but target.
type frameSession struct {
	target proto.TargetTargetID
	id     string // the session, "" until attached
	tree   *proto.PageFrameTree
	busy   bool // a read is on its way
	stale  bool // the tree changed since the last read was sent
	lost   bool // the session ended
}

// frameIndex reads the frames of tab; see the file comment.
type frameIndex struct {
	browser *rod.Browser
	tab     *rod.Page
	ctx     context.Context // ends with the step
	cancel  context.CancelFunc
	wg      sync.WaitGroup
	news    chan struct{} // a session's read finished

	frames map[proto.PageFrameID]*frameInfo // of the last read, without the tab's own

	// orders counts the times order was worked out; orderKey and sorted are
	// the last one (tests count it).
	orders   int
	orderKey []proto.PageFrameID
	sorted   []*frameInfo
	// found is the parent of each target an old Chrome gave none for, and
	// elsewhere the sessions that answered they do not hold one.
	found     map[proto.TargetTargetID]proto.PageFrameID
	elsewhere map[string]bool

	// partial is that the last read lacks the frames inside a session that did
	// not answer in time.
	partial bool
	// Of the last read, by session: ready are those whose frames are all in
	// it, silent those that left a lookup without an answer, and documents
	// the frames by their document, read once a lookup needs them.
	ready     map[string]bool
	silent    map[string]bool
	documents map[string]map[proto.DOMBackendNodeID]proto.PageFrameID

	mu       sync.Mutex
	sessions map[proto.TargetTargetID]*frameSession
}

// frameTarget is Target.TargetInfo with the field go-rod's type lacks.
type frameTarget struct {
	proto.TargetTargetInfo
	ParentFrameID proto.PageFrameID `json:"parentFrameId"`
}

func newFrameIndex(ctx context.Context, browser *rod.Browser, tab *rod.Page) *frameIndex {
	ctx, cancel := context.WithCancel(ctx)
	x := &frameIndex{
		browser: browser, tab: tab, ctx: ctx, cancel: cancel, news: make(chan struct{}, 1),
		sessions: map[proto.TargetTargetID]*frameSession{}, found: map[proto.TargetTargetID]proto.PageFrameID{}, elsewhere: map[string]bool{},
	}
	events := browser.Context(ctx).Event()
	x.wg.Add(1)
	go func() {
		defer x.wg.Done()
		for msg := range events {
			x.note(msg)
		}
	}()
	return x
}

// note marks the session an event changes.
func (x *frameIndex) note(msg *rod.Message) {
	switch msg.Method {
	case "Page.frameAttached", "Page.frameNavigated", "Page.frameDetached", "Page.navigatedWithinDocument":
		x.mark(string(msg.SessionID), func(s *frameSession) { s.stale = true })
	case "Target.detachedFromTarget":
		var e proto.TargetDetachedFromTarget
		if msg.Load(&e) {
			x.mark(string(e.SessionID), func(s *frameSession) { s.lost = true })
		}
	}
}

func (x *frameIndex) mark(session string, change func(*frameSession)) {
	if session == "" {
		return
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	for _, s := range x.sessions {
		if s.id == session {
			change(s)
		}
	}
}

// close ends the index's calls and detaches every session it opened.
func (x *frameIndex) close() {
	x.cancel()
	x.wg.Wait()
	for _, s := range x.sessions {
		x.detach(s)
	}
	x.sessions = nil
}

func (x *frameIndex) detach(s *frameSession) {
	x.mu.Lock()
	id, lost := s.id, s.lost
	x.mu.Unlock()
	if id != "" && !lost {
		detachSession(x.browser, proto.TargetSessionID(id))
	}
}

// detachSession ends one session; one that has already ended is no error.
func detachSession(browser *rod.Browser, id proto.TargetSessionID) {
	ctx, cancel := context.WithTimeout(browser.GetContext(), frameAttachWait)
	defer cancel()
	_ = proto.TargetDetachFromTarget{SessionID: id}.Call(browser.Context(ctx))
}

// read reads the tab's frames into x.frames.
func (x *frameIndex) read() error {
	tree, err := proto.PageGetFrameTree{}.Call(x.tab.Context(x.ctx))
	if err != nil {
		return err
	}
	var all struct {
		TargetInfos []*frameTarget `json:"targetInfos"`
	}
	if err := x.call("", proto.TargetGetTargets{}, &all); err != nil {
		return err
	}

	top := tree.FrameTree.Frame.ID
	frames := map[proto.PageFrameID]*frameInfo{top: {id: top}}
	addTree(frames, tree.FrameTree, nil)
	x.ready, x.silent = map[string]bool{string(x.tab.SessionID): true}, map[string]bool{}
	x.documents = map[string]map[proto.DOMBackendNodeID]proto.PageFrameID{}

	// A target's parent can be a frame of another target's process, so
	// placing goes on until a pass places none.
	waiting := slices.DeleteFunc(all.TargetInfos, func(t *frameTarget) bool { return t.Type != "iframe" })
	present := map[proto.TargetTargetID]bool{}
	timer := time.NewTimer(frameSessionWait)
	defer timer.Stop()
	timeUp, partial := false, false
	for {
		var placed []*frameSession
		waiting = slices.DeleteFunc(waiting, func(t *frameTarget) bool {
			parent, ok := x.parentOf(t, frames)
			if !ok {
				return false
			}
			s := x.session(t.TargetID)
			present[t.TargetID] = true
			placed = append(placed, s)
			id := proto.PageFrameID(t.TargetID)
			frames[id] = &frameInfo{id: id, parent: parent, url: t.URL, host: s}
			return true
		})
		if len(placed) == 0 {
			break
		}
		for !timeUp && !x.settled(placed) {
			select {
			case <-x.news:
			case <-timer.C:
				timeUp = true
			case <-x.ctx.Done():
				return x.ctx.Err()
			}
		}
		x.mu.Lock()
		for _, s := range placed {
			partial = partial || s.tree == nil || s.busy || s.stale
			if s.tree != nil {
				addTree(frames, s.tree, s)
				x.ready[s.id] = !s.busy && !s.stale
			}
		}
		x.mu.Unlock()
	}
	x.dropAbsent(present)
	delete(frames, top)
	x.frames, x.partial = frames, partial
	return nil
}

// addTree adds the frames below tree's root, which is in frames already.
func addTree(frames map[proto.PageFrameID]*frameInfo, tree *proto.PageFrameTree, host *frameSession) {
	for _, child := range tree.ChildFrames {
		f := child.Frame
		if frames[f.ID] == nil { // a frame that just moved is its target's
			frames[f.ID] = &frameInfo{id: f.ID, parent: tree.Frame.ID, url: f.URL + f.URLFragment, host: host}
		}
		addTree(frames, child, host)
	}
}

// parentOf is the frame that holds target t, when it is one of frames.
func (x *frameIndex) parentOf(t *frameTarget, frames map[proto.PageFrameID]*frameInfo) (proto.PageFrameID, bool) {
	parent := t.ParentFrameID
	if parent == "" {
		// An older Chrome does not say, so it is looked up, once.
		if parent = x.found[t.TargetID]; frames[parent] == nil {
			parent = x.findParent(proto.PageFrameID(t.TargetID), frames)
			x.found[t.TargetID] = parent
		}
	}
	return parent, frames[parent] != nil
}

// findParent looks for the frame whose document holds frame id's element,
// "" when no session of the tab says so in this read. The tab's is asked
// first, and one that answered that it does not hold the frame never again.
func (x *frameIndex) findParent(id proto.PageFrameID, frames map[proto.PageFrameID]*frameInfo) proto.PageFrameID {
	bySession := map[string][]*frameInfo{}
	for _, f := range frames {
		if session := x.sessionID(f.host); x.ready[session] {
			bySession[session] = append(bySession[session], f)
		}
	}
	tab := string(x.tab.SessionID)
	sessions := slices.SortedFunc(maps.Keys(bySession), func(a, b string) int {
		if a == tab || b != tab && a < b {
			return -1
		}
		return 1
	})
	for _, session := range sessions {
		key := session + " " + string(id)
		if x.elsewhere[key] {
			continue
		}
		node, err := x.owner(x.ask, session, id)
		if err != nil {
			if unknownFrame(err) {
				x.elsewhere[key] = true
			}
			continue
		}
		document, err := x.ownerDocument(session, node)
		if err != nil {
			return ""
		}
		root, documents := x.documentsOf(session, bySession[session])
		if parent, ok := documents[document]; ok {
			return parent
		}
		if x.silent[session] {
			return "" // the document may be one that was not read
		}
		return root
	}
	return ""
}

// documentsOf are the frames among inside, the frames of session, by their
// document, and the one the session is on, which has no element there.
func (x *frameIndex) documentsOf(session string, inside []*frameInfo) (root proto.PageFrameID, documents map[proto.DOMBackendNodeID]proto.PageFrameID) {
	documents = x.documents[session]
	read := documents != nil
	if !read {
		documents = map[proto.DOMBackendNodeID]proto.PageFrameID{}
		x.documents[session] = documents
	}
	for _, f := range inside {
		if f.parent == "" || proto.PageFrameID(targetOf(f)) == f.id {
			root = f.id
			continue
		}
		if read {
			continue
		}
		if el, err := x.owner(x.ask, session, f.id); err == nil {
			if n, err := x.describe(x.ask, session, proto.DOMDescribeNode{BackendNodeID: el, Pierce: true}); err == nil && n.ContentDocument != nil {
				documents[n.ContentDocument.BackendNodeID] = f.id
			}
		}
	}
	return root, documents
}

// targetOf is the target f's session is on, "" for the tab's.
func targetOf(f *frameInfo) proto.TargetTargetID {
	if f.host == nil {
		return ""
	}
	return f.host.target
}

// ownerDocument is the document node is in.
func (x *frameIndex) ownerDocument(session string, node proto.DOMBackendNodeID) (proto.DOMBackendNodeID, error) {
	object, err := x.resolve(x.ask, session, node)
	if err != nil {
		return 0, err
	}
	var res proto.RuntimeCallFunctionOnResult
	if err := x.ask(session, proto.RuntimeCallFunctionOn{ObjectID: object, FunctionDeclaration: `function() { return this.ownerDocument }`}, &res); err != nil {
		return 0, err
	}
	n, err := x.describe(x.ask, session, proto.DOMDescribeNode{ObjectID: res.Result.ObjectID})
	if err != nil {
		return 0, err
	}
	return n.BackendNodeID, nil
}

// call makes one call on session within the step's time.
func (x *frameIndex) call(session string, req proto.Request, res any) error {
	raw, err := x.browser.Call(x.ctx, session, req.ProtoReq(), req)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, res)
}

// ask is call for a lookup in a session that may be busy: one that does not
// answer within frameSessionWait is not asked again in this read.
func (x *frameIndex) ask(session string, req proto.Request, res any) error {
	if x.silent[session] {
		return errSilent
	}
	ctx, cancel := context.WithTimeout(x.ctx, frameSessionWait)
	defer cancel()
	raw, err := x.browser.Call(ctx, session, req.ProtoReq(), req)
	if err != nil {
		x.silent[session] = ctx.Err() != nil
		return err
	}
	return json.Unmarshal(raw, res)
}

// owner is the <iframe> element of frame id, asked of the session that
// holds the document it is in.
func (x *frameIndex) owner(call asker, session string, id proto.PageFrameID) (proto.DOMBackendNodeID, error) {
	var res proto.DOMGetFrameOwnerResult
	err := call(session, proto.DOMGetFrameOwner{FrameID: id}, &res)
	return res.BackendNodeID, err
}

func (x *frameIndex) resolve(call asker, session string, node proto.DOMBackendNodeID) (proto.RuntimeRemoteObjectID, error) {
	var res proto.DOMResolveNodeResult
	if err := call(session, proto.DOMResolveNode{BackendNodeID: node}, &res); err != nil {
		return "", err
	}
	return res.Object.ObjectID, nil
}

func (x *frameIndex) describe(call asker, session string, req proto.DOMDescribeNode) (*proto.DOMNode, error) {
	var res proto.DOMDescribeNodeResult
	err := call(session, req, &res)
	return res.Node, err
}

// wake scrolls to f's element when it is lazy and names a URL that fits.
func (x *frameIndex) wake(f *frameInfo, fits func(src string) bool) (lazy, scrolled bool, err error) {
	var host *frameSession
	if p := x.frames[f.parent]; p != nil {
		host = p.host
	}
	session := x.sessionID(host)
	if session == "" {
		return false, false, errSilent
	}
	node, err := x.owner(x.ask, session, f.id)
	if err != nil {
		return false, false, err
	}
	object, err := x.resolve(x.ask, session, node)
	if err != nil {
		return false, false, err
	}
	var res proto.RuntimeCallFunctionOnResult
	if err := x.ask(session, proto.RuntimeCallFunctionOn{ObjectID: object, ReturnByValue: true,
		FunctionDeclaration: `function() { return this.loading !== 'lazy' ? null : this.hasAttribute('srcdoc') ? 'about:srcdoc' : this.getAttribute('src') ? this.src : '' }`}, &res); err != nil {
		return false, false, err
	}
	if res.Result.Value.Nil() {
		return false, false, nil
	}
	if src := res.Result.Value.Str(); src == "" || !fits(src) {
		return true, false, nil
	}
	return true, true, x.ask(session, proto.RuntimeCallFunctionOn{ObjectID: object, FunctionDeclaration: `function() { this.scrollIntoView({ block: 'center' }) }`}, &res)
}

// sessionID is the session of host, the tab's when host is nil, and "" when
// it has not attached yet.
func (x *frameIndex) sessionID(host *frameSession) string {
	if host == nil {
		return string(x.tab.SessionID)
	}
	x.mu.Lock()
	defer x.mu.Unlock()
	return host.id
}

// session is the session on target, opened, or its tree read again, when
// that is due.
func (x *frameIndex) session(target proto.TargetTargetID) *frameSession {
	x.mu.Lock()
	defer x.mu.Unlock()
	s := x.sessions[target]
	if s != nil && s.lost && !s.busy {
		s = nil // the target was replaced by one with the same id
	}
	if s == nil {
		s = &frameSession{target: target, stale: true}
		x.sessions[target] = s
	}
	if s.stale && !s.busy {
		s.stale, s.busy = false, true
		x.wg.Add(1)
		go x.refresh(s)
	}
	return s
}

// refresh attaches s on its first run and reads its tree.
func (x *frameIndex) refresh(s *frameSession) {
	defer x.wg.Done()
	tree, err := x.fetch(s)
	x.mu.Lock()
	s.busy = false
	switch {
	case err == nil:
		s.tree = tree
	case x.ctx.Err() == nil && s.id == "":
		s.lost = true
	case x.ctx.Err() == nil:
		s.stale = true // asked again by the next read
	}
	x.mu.Unlock()
	select {
	case x.news <- struct{}{}:
	default:
	}
}

func (x *frameIndex) fetch(s *frameSession) (*proto.PageFrameTree, error) {
	id := x.sessionID(s)
	if id == "" {
		// Not on the step's context: an attach cut short would leave a
		// session nobody knows of.
		ctx, cancel := context.WithTimeout(x.browser.GetContext(), frameAttachWait)
		defer cancel()
		res, err := proto.TargetAttachToTarget{TargetID: s.target, Flatten: true}.Call(x.browser.Context(ctx))
		if err != nil {
			return nil, err
		}
		id = string(res.SessionID)
		x.mu.Lock()
		s.id = id
		x.mu.Unlock()
		if _, err := x.browser.Call(x.ctx, id, proto.PageEnable{}.ProtoReq(), proto.PageEnable{}); err != nil {
			return nil, err
		}
	}
	var res proto.PageGetFrameTreeResult
	if err := x.call(id, proto.PageGetFrameTree{}, &res); err != nil {
		return nil, err
	}
	return res.FrameTree, nil
}

// settled reports whether no read of sessions is on its way.
func (x *frameIndex) settled(sessions []*frameSession) bool {
	x.mu.Lock()
	defer x.mu.Unlock()
	return !slices.ContainsFunc(sessions, func(s *frameSession) bool { return s.busy })
}

// dropAbsent ends the sessions whose target is no longer one of the tab's.
func (x *frameIndex) dropAbsent(present map[proto.TargetTargetID]bool) {
	var gone []*frameSession
	x.mu.Lock()
	for id, s := range x.sessions {
		if !present[id] && !s.busy {
			gone = append(gone, s)
			delete(x.sessions, id)
		}
	}
	x.mu.Unlock()
	for _, s := range gone {
		x.detach(s)
	}
}

// path is the ids from the outermost frame down to id.
func (x *frameIndex) path(id proto.PageFrameID) []proto.PageFrameID {
	var ids []proto.PageFrameID
	for f := x.frames[id]; f != nil && len(ids) <= len(x.frames); f = x.frames[f.parent] {
		ids = append(ids, f.id)
	}
	slices.Reverse(ids)
	return ids
}

// order puts matches in document order, depth first: a frame comes before
// the frames inside it. The last order is kept until the set of matches
// changes.
func (x *frameIndex) order(matches []*frameInfo) ([]*frameInfo, error) {
	key := make([]proto.PageFrameID, len(matches))
	for i, f := range matches {
		key[i] = f.id
	}
	slices.Sort(key)
	if !slices.Equal(key, x.orderKey) {
		x.orders++
		sorted, err := x.sort(matches)
		if err != nil {
			return nil, err
		}
		x.orderKey, x.sorted = key, make([]*frameInfo, len(sorted))
		copy(x.sorted, sorted)
		return sorted, nil
	}
	for i, f := range x.sorted {
		x.sorted[i] = x.frames[f.id] // this read's
	}
	return x.sorted, nil
}

// documentOrderJS gives the places its elements hold among themselves in
// document order; an element in a shadow root comes where its host is,
// before the host's children. A document's host may be a form of that name.
const documentOrderJS = `function(...els) {
	const chain = (n) => {
		const c = [n];
		for (let r = n.getRootNode(); r.nodeType === 11 && r.host; r = r.host.getRootNode()) c.unshift(r.host);
		return c;
	};
	const items = els.map((el, i) => ({ i, c: chain(el) }));
	items.sort((a, b) => {
		let k = 0;
		while (k < a.c.length && a.c[k] === b.c[k]) k++;
		if (!a.c[k] || !b.c[k]) return a.c.length - b.c.length;
		return a.c[k].compareDocumentPosition(b.c[k]) & 4 ? -1 : 1;
	});
	const ranks = [];
	items.forEach((item, rank) => { ranks[item.i] = rank; });
	return ranks;
}`

// sort is order's work: the place of each match, and of each frame around
// one, among those that share its parent document.
func (x *frameIndex) sort(matches []*frameInfo) ([]*frameInfo, error) {
	paths := map[proto.PageFrameID][]proto.PageFrameID{}
	siblings := map[proto.PageFrameID][]proto.PageFrameID{} // by parent
	seen := map[proto.PageFrameID]bool{}
	for _, m := range matches {
		paths[m.id] = x.path(m.id)
		for _, id := range paths[m.id] {
			if !seen[id] {
				seen[id] = true
				parent := x.frames[id].parent
				siblings[parent] = append(siblings[parent], id)
			}
		}
	}
	rank := map[proto.PageFrameID]int{}
	for parent, ids := range siblings {
		if len(ids) < 2 {
			continue
		}
		var host *frameSession
		if p := x.frames[parent]; p != nil {
			host = p.host
		}
		session := x.sessionID(host)
		if session == "" {
			return nil, errors.New("a frame around them does not answer")
		}
		ranks, err := x.rank(session, ids)
		if err != nil {
			return nil, err
		}
		for i, id := range ids {
			rank[id] = ranks[i]
		}
	}
	sorted := slices.Clone(matches)
	slices.SortFunc(sorted, func(a, b *frameInfo) int {
		return slices.CompareFunc(paths[a.id], paths[b.id], func(p, q proto.PageFrameID) int { return rank[p] - rank[q] })
	})
	return sorted, nil
}

// rank is the place of each frame's element in the one document they share.
func (x *frameIndex) rank(session string, ids []proto.PageFrameID) ([]int, error) {
	req := proto.RuntimeCallFunctionOn{FunctionDeclaration: documentOrderJS, ReturnByValue: true}
	for _, id := range ids {
		node, err := x.owner(x.call, session, id)
		if err != nil {
			return nil, err
		}
		object, err := x.resolve(x.call, session, node)
		if err != nil {
			return nil, err
		}
		req.Arguments = append(req.Arguments, &proto.RuntimeCallArgument{ObjectID: object})
	}
	req.ObjectID = req.Arguments[0].ObjectID
	var res struct {
		Result struct {
			Value []int `json:"value"`
		} `json:"result"`
	}
	if err := x.call(session, req, &res); err != nil {
		return nil, err
	}
	if len(res.Result.Value) != len(ids) {
		return nil, fmt.Errorf("the page placed %d of %d frames", len(res.Result.Value), len(ids))
	}
	return res.Result.Value, nil
}
