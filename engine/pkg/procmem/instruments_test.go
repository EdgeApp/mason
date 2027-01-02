package procmem

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios/nskeyedarchiver"
	"howett.net/plist"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// archive is v as the device writes it. go-ios's archiver writes no number
// keys, which the process table has, so this one does.
func archive(t *testing.T, v any) []byte {
	t.Helper()
	objects := []any{"$null"}
	var add func(any) plist.UID
	object := func(o any) plist.UID {
		objects = append(objects, o)
		return plist.UID(len(objects) - 1)
	}
	class := func(name string) plist.UID { return object(map[string]any{"$classname": name}) }
	add = func(v any) plist.UID {
		switch v := v.(type) {
		case nil:
			return 0
		case []any:
			items := []any{}
			for _, x := range v {
				items = append(items, add(x))
			}
			return object(map[string]any{"$class": class("NSArray"), "NS.objects": items})
		case map[int]any:
			keys, values := []any{}, []any{}
			for k, x := range v {
				keys, values = append(keys, add(k)), append(values, add(x))
			}
			return object(map[string]any{"$class": class("NSDictionary"), "NS.keys": keys, "NS.objects": values})
		case map[string]any:
			keys, values := []any{}, []any{}
			for k, x := range v {
				keys, values = append(keys, add(k)), append(values, add(x))
			}
			return object(map[string]any{"$class": class("NSDictionary"), "NS.keys": keys, "NS.objects": values})
		}
		return object(v)
	}
	root := add(v)
	b, err := plist.Marshal(map[string]any{"$archiver": "NSKeyedArchiver", "$version": 100000, "$objects": objects, "$top": map[string]any{"root": root}}, plist.BinaryFormat)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// dtxBytes is a message from the device, in parts when split.
func dtxBytes(id, conversation uint32, channel int32, kind uint32, payload []byte, wantsAck, split bool) []byte {
	le := binary.LittleEndian
	body := make([]byte, 16, 16+len(payload))
	le.PutUint32(body, kind)
	le.PutUint64(body[8:], uint64(len(payload)))
	body = append(body, payload...)
	part := func(i, n uint16, size int) []byte {
		h := make([]byte, dtxHeaderLen)
		le.PutUint32(h, dtxMagic)
		le.PutUint32(h[4:], dtxHeaderLen)
		le.PutUint16(h[8:], i)
		le.PutUint16(h[10:], n)
		le.PutUint32(h[12:], uint32(size))
		le.PutUint32(h[16:], id)
		le.PutUint32(h[20:], conversation)
		le.PutUint32(h[24:], uint32(channel))
		if wantsAck {
			le.PutUint32(h[28:], 1)
		}
		return h
	}
	if !split {
		return append(part(0, 1, len(body)), body...)
	}
	half := len(body) / 2
	out := part(0, 3, len(body))
	out = append(append(out, part(1, 3, half)...), body[:half]...)
	return append(append(out, part(2, 3, len(body)-half)...), body[half:]...)
}

// fakePhone is a dtservicehub. Tests send its process table themselves.
type fakePhone struct {
	t    *testing.T
	apps []any // what runningProcesses answers

	mu      sync.Mutex
	conn    net.Conn
	dials   int
	calls   []string
	started chan struct{} // gets one token per start
	refuse  string        // the selector answered with an error
	silent  string        // the selector not answered
}

func newFakePhone(t *testing.T) (*fakePhone, *instruments) {
	p := &fakePhone{t: t, started: make(chan struct{}, 10)}
	s := newInstruments(func(context.Context, bool) (net.Conn, error) {
		mine, theirs := net.Pipe()
		p.mu.Lock()
		p.conn = theirs
		p.dials++
		p.mu.Unlock()
		go p.serve(theirs)
		return mine, nil
	}, func() func() {
		p.note("hold")
		return func() { p.note("release") }
	})
	t.Cleanup(func() { _ = s.Close() })
	return p, s
}

func (p *fakePhone) serve(c net.Conn) {
	le := binary.LittleEndian
	for {
		h := make([]byte, dtxHeaderLen)
		if _, err := io.ReadFull(c, h); err != nil {
			return
		}
		body := make([]byte, le.Uint32(h[12:]))
		if _, err := io.ReadFull(c, body); err != nil {
			return
		}
		if le.Uint32(h[20:]) > 0 {
			p.note("ack")
			continue
		}
		v, err := unarchive(body[16+le.Uint32(body[4:]):])
		selector, _ := v.(string)
		if err != nil {
			p.t.Errorf("request: %v", err)
		}
		if selector == "setConfig:" && !bytes.Contains(body, []byte("vmFreeCount")) {
			p.t.Error("setConfig: with no system value")
		}
		p.note(selector)
		p.mu.Lock()
		refuse, silent := p.refuse == selector, p.silent == selector
		p.mu.Unlock()
		var answer []byte
		kind := uint32(3)
		switch {
		case silent:
			continue
		case refuse:
			kind, answer = dtxErrorReply, archive(p.t, map[string]any{"NSLocalizedDescription": "no such thing"})
		case selector == "runningProcesses":
			p.mu.Lock()
			answer = archive(p.t, p.apps)
			p.mu.Unlock()
		}
		if le.Uint32(h[28:]) == 1 {
			p.write(c, dtxBytes(le.Uint32(h[16:]), 1, int32(le.Uint32(h[24:])), kind, answer, false, false))
		}
		if selector == "start" {
			p.started <- struct{}{}
		}
	}
}

func (p *fakePhone) write(c net.Conn, b []byte) { _, _ = c.Write(b) }

func (p *fakePhone) note(s string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls = append(p.calls, s)
}

func (p *fakePhone) count(s string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := 0
	for _, c := range p.calls {
		if c == s {
			n++
		}
	}
	return n
}

// row is a process in the order of procAttrs.
func row(pid int, name string, mb, coalition, priority, started int) []any {
	return []any{pid, name, mb << 20, coalition, priority, started}
}

// table sends the process table, or what changed of it.
func (p *fakePhone) table(dead []any, rows ...[]any) {
	procs := map[int]any{}
	for _, r := range rows {
		procs[r[0].(int)] = r
	}
	part := map[string]any{"Processes": procs}
	if dead != nil {
		part["DeadProcesses"] = dead
	}
	p.mu.Lock()
	c := p.conn
	p.mu.Unlock()
	p.write(c, dtxBytes(77, 0, -sysmonChannel, 1, archive(p.t, []any{map[string]any{"System": []any{1}}, part}), true, true))
}

func app(pid int, id string) any {
	return map[string]any{"pid": pid, "bundleIdentifier": id, "name": "x"}
}

const webContent = "com.apple.WebKit.WebContent"

var (
	safari     = Target{AppID: "com.apple.mobilesafari"}
	safariPage = Target{AppID: "com.apple.mobilesafari", Process: webContent}
	allPages   = Target{Process: webContent}
	myApp      = Target{AppID: "com.example.app"}
)

func firstTable(p *fakePhone) {
	p.mu.Lock()
	p.apps = []any{app(10, "com.apple.mobilesafari"), app(20, "com.example.app"), map[string]any{"pid": 1, "name": "launchd"}}
	p.mu.Unlock()
	go func() {
		<-p.started
		p.table(nil, row(1, "launchd", 5, 0, 31, 1), row(10, "MobileSafari", 100, 7, 4, 1), row(11, webContent, 300, 7, 4, 1),
			row(12, webContent, 90, 7, 31, 1), row(20, "Example", 50, 8, 31, 1), row(21, webContent, 20, 8, 4, 1))
	}()
}

func TestInstruments_TheProcessTable(t *testing.T) {
	p, s := newFakePhone(t)
	firstTable(p)
	u := read(t, s, safari, safariPage, allPages, myApp, Target{AppID: "com.gone"}, Target{Process: "launchd"})
	if u[0].Bytes != 490<<20 || len(u[0].Processes) != 3 {
		t.Errorf("app: %+v", u[0])
	}
	// The page in front comes first, though another process is larger.
	if page := u[1].Processes; len(page) != 2 || page[0].PID != 12 || !*page[0].Foreground || *page[1].Foreground || page[0].AppID != safari.AppID {
		t.Errorf("page: %+v", u[1])
	}
	if u[2].Bytes != 410<<20 || u[2].Processes[2].AppID != myApp.AppID {
		t.Errorf("every page: %+v", u[2])
	}
	if u[3].Bytes != 70<<20 || u[4].Running() || u[5].Processes[0].AppID != "" {
		t.Errorf("%+v", u[3:])
	}
	// A change holds only what changed; process 11 ended.
	go p.table([]any{11}, row(12, webContent, 120, 7, 31, 1))
	u = read(t, s, safari, safariPage)
	if u[0].Bytes != 220<<20 || u[1].Bytes != 120<<20 {
		t.Errorf("after a change: %+v", u)
	}
	if p.count("runningProcesses") != 1 || p.count("setConfig:") != 1 || p.dials != 1 {
		t.Errorf("calls %v", p.calls)
	}
	if s.Measure() != MeasureFootprint {
		t.Error("measure")
	}
	if err := s.Close(); err != nil || s.Close() != nil {
		t.Error("close")
	}
}

// An app that is started again is found by a list, asked for when a
// process with its name appears, and no more than that.
func TestInstruments_AnAppComesBack(t *testing.T) {
	old := listEvery
	listEvery = 0
	defer func() { listEvery = old }()
	p, s := newFakePhone(t)
	firstTable(p)
	read(t, s, myApp)
	go p.table([]any{20, 21}, row(30, "other", 1, 9, 4, 1))
	if u := read(t, s, myApp); u[0].Running() {
		t.Errorf("killed: %+v", u)
	}
	if n := p.count("runningProcesses"); n != 1 {
		t.Errorf("%d lists for another process", n)
	}
	p.mu.Lock()
	p.apps = []any{app(40, "com.example.app")}
	p.mu.Unlock()
	go p.table(nil, row(40, "Example", 60, 10, 31, 2))
	if u := read(t, s, myApp); u[0].Bytes != 60<<20 {
		t.Errorf("back: %+v", u)
	}
	// An app never seen has no name to go by: any unanswered process may be it.
	go p.table(nil, row(41, "New", 1, 11, 4, 3))
	read(t, s, Target{AppID: "com.new"})
	go p.table(nil, row(41, "New", 2, 11, 4, 3))
	read(t, s, Target{AppID: "com.new"})
	if n := p.count("runningProcesses"); n != 3 {
		t.Errorf("%d lists", n)
	}
	// The same pid, another process.
	go p.table(nil, row(40, "other", 9, 12, 4, 9))
	if u := read(t, s, myApp); u[0].Running() {
		t.Errorf("reused pid: %+v", u)
	}
}

func TestInstruments_StallsAndLosses(t *testing.T) {
	old := newValuesWait
	newValuesWait = 50 * time.Millisecond
	defer func() { newValuesWait = old }()
	p, s := newFakePhone(t)
	firstTable(p)
	read(t, s, myApp)
	if _, err := s.Read(context.Background(), []Target{myApp}); err == nil || !strings.Contains(err.Error(), "no new values") {
		t.Fatalf("stall: %v", err)
	}
	// The next reading connects again, with a table of its own.
	firstTable(p)
	if u := read(t, s, myApp); u[0].Bytes != 70<<20 || p.dials != 2 {
		t.Errorf("again: %+v, %d dials", u, p.dials)
	}
	newValuesWait = 5 * time.Second
	_ = p.conn.Close()
	if _, err := s.Read(context.Background(), []Target{myApp}); err == nil || !strings.Contains(err.Error(), "stream ended") {
		t.Fatalf("lost: %v", err)
	}
	// Nothing comes within the caller's time.
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := s.Read(ctx, []Target{myApp}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("late: %v", err)
	}
}

// A stream that starts and sends nothing is started once more, on a new
// connection, and not a third time.
func TestInstruments_SilentStart(t *testing.T) {
	old := firstValuesWait
	firstValuesWait = 50 * time.Millisecond
	defer func() { firstValuesWait = old }()
	p, s := newFakePhone(t)
	go func() {
		<-p.started
		firstTable(p)
	}()
	if u := read(t, s, myApp); !u[0].Running() || p.dials != 2 {
		t.Errorf("%+v, %d dials", u, p.dials)
	}
	p, s = newFakePhone(t)
	if _, err := s.Read(context.Background(), []Target{myApp}); !errors.Is(err, errNoValues) || p.dials != 2 {
		t.Errorf("%v, %d dials", err, p.dials)
	}
}

func TestInstruments_Refusals(t *testing.T) {
	for _, selector := range []string{"_requestChannelWithCode:identifier:", "setConfig:", "runningProcesses"} {
		p, s := newFakePhone(t)
		firstTable(p)
		p.refuse = selector
		if _, err := s.Read(context.Background(), []Target{myApp}); err == nil || !strings.Contains(err.Error(), selector+": the device answered") || !strings.Contains(err.Error(), "no such thing") {
			t.Errorf("%s: %v", selector, err)
		}
		p, s = newFakePhone(t)
		firstTable(p)
		p.silent = selector
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		if _, err := s.Read(ctx, []Target{myApp}); err == nil || !strings.Contains(err.Error(), selector+": no answer") {
			t.Errorf("%s: %v", selector, err)
		}
		cancel()
	}
	_, s := newFakePhone(t)
	s.dial = func(context.Context, bool) (net.Conn, error) { return nil, errors.New("no tunnel") }
	if _, err := s.Read(context.Background(), nil); err == nil || err.Error() != "no tunnel" {
		t.Errorf("dial: %v", err)
	}
}

func TestDTX_BadMessages(t *testing.T) {
	le := binary.LittleEndian
	good := dtxBytes(1, 0, -1, 1, archive(t, "x"), false, false)
	edit := func(f func(b []byte)) []byte { b := bytes.Clone(good); f(b); return b }
	for want, b := range map[string][]byte{
		"not a DTX message":  edit(func(b []byte) { b[0] = 0 }),
		"a DTX message of":   edit(func(b []byte) { le.PutUint32(b[12:], dtxMaxMessage+1) }),
		"short DTX payload":  append(edit(func(b []byte) { le.PutUint32(b[12:], 4) })[:dtxHeaderLen], 1, 2, 3, 4),
		"arguments longer":   edit(func(b []byte) { le.PutUint32(b[dtxHeaderLen+4:], 1<<30) }),
		"keyed archive":      dtxBytes(1, 0, -1, 1, []byte("bplist00 garbage"), false, false),
		"unexpected EOF":     good[:len(good)-3],
		"EOF":                nil,
		"a DTX message of o": tooLong(good),
	} {
		mine, theirs := net.Pipe()
		go func() { _, _ = theirs.Write(b); _ = theirs.Close() }()
		if _, err := newDTX(mine).read(); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", want, err)
		}
		_ = mine.Close()
	}
}

// tooLong is a message whose parts add up to too much.
func tooLong(good []byte) []byte {
	le := binary.LittleEndian
	part := func(i uint16, size uint32) []byte {
		h := bytes.Clone(good[:dtxHeaderLen])
		le.PutUint16(h[8:], i)
		le.PutUint16(h[10:], 3)
		le.PutUint32(h[12:], size)
		return h
	}
	out := part(0, 1)
	out = append(append(out, part(1, dtxMaxMessage)...), make([]byte, dtxMaxMessage)...)
	return append(append(out, part(2, 8)...), make([]byte, 8)...)
}

func TestDTX_CallAfterTheEnd(t *testing.T) {
	mine, theirs := net.Pipe()
	c := newDTX(mine)
	_ = theirs.Close()
	if err := c.serve(nil); err == nil {
		t.Fatal("served a closed connection")
	}
	if _, err := c.call(context.Background(), 1, "x"); !errors.Is(err, io.EOF) {
		t.Errorf("%v", err)
	}
}

func TestUnarchive(t *testing.T) {
	// go-ios's own archives read back.
	b, err := nskeyedarchiver.ArchiveBin(map[string]any{"a": []any{"b", 2}})
	if err != nil {
		t.Fatal(err)
	}
	v, err := unarchive(b)
	m, _ := v.(map[string]any)
	if l, _ := m["a"].([]any); err != nil || len(l) != 2 || l[0] != "b" || number(l[1]) != 2 {
		t.Errorf("%#v %v", v, err)
	}
	raw := func(objects ...any) (any, error) {
		b, err := plist.Marshal(map[string]any{"$objects": objects, "$top": map[string]any{"root": plist.UID(1)}}, plist.BinaryFormat)
		if err != nil {
			t.Fatal(err)
		}
		return unarchive(b)
	}
	v, err = raw("$null", map[string]any{"$class": plist.UID(2), "k": uint64(1024), "n": plist.UID(0)}, map[string]any{"$classname": "DTSysmonTapMessage"})
	if m, _ := v.(map[string]any); err != nil || m["$class"] != "DTSysmonTapMessage" || number(m["k"]) != 1024 || m["n"] != nil {
		t.Errorf("object: %#v %v", v, err)
	}
	if v, err := raw("$null", map[string]any{"NS.string": "s"}); v != "s" || err != nil {
		t.Errorf("string: %#v %v", v, err)
	}
	for name, objects := range map[string][]any{
		"itself":          {"$null", map[string]any{"NS.objects": []any{plist.UID(1)}}},
		"nowhere":         {"$null", map[string]any{"NS.objects": []any{plist.UID(9)}}},
		"keys, no values": {"$null", map[string]any{"NS.keys": []any{plist.UID(0)}, "NS.objects": []any{}}},
	} {
		if v, err := raw(objects...); err == nil {
			t.Errorf("%s: %v", name, v)
		}
	}
	if number(1.5) != 1 || number("x") != 0 || number(int64(-3)) != -3 {
		t.Error("number")
	}
}

func TestForApple(t *testing.T) {
	var unsupported *core.UnsupportedError
	if _, err := ForApple(&core.PlatformInfo{OSVersion: "16.7.1"}, "U"); !errors.As(err, &unsupported) || !strings.Contains(err.Error(), "16.7.1") {
		t.Errorf("old: %v", err)
	}
	if s, err := ForApple(&core.PlatformInfo{IsSimulator: true, OSVersion: "16.0"}, "U"); err != nil || *s.(*simulator) != (simulator{"U"}) {
		t.Errorf("simulator: %v", err)
	}
	for _, info := range []*core.PlatformInfo{nil, {OSVersion: "26.6"}, {}} {
		if s, err := ForApple(info, "U"); err != nil || s.(*instruments).conn != nil {
			t.Errorf("%v: %v", info, err)
		}
	}
}

// answerApps sets what the next lists of the apps answer.
func (p *fakePhone) answerApps(apps ...any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.apps = apps
}

// An app launched right after a list is found by the next reading.
func TestInstruments_AnAppLaunchedAfterAList(t *testing.T) {
	p, s := newFakePhone(t)
	firstTable(p)
	launched := Target{AppID: "com.new"}
	if u := read(t, s, launched); u[0].Running() {
		t.Fatalf("before the launch: %+v", u)
	}
	p.answerApps(app(50, "com.new"))
	go p.table(nil, row(50, "New", 70, 9, 31, 2))
	if u := read(t, s, launched); u[0].Bytes != 70<<20 {
		t.Errorf("just launched: %+v", u)
	}
}

// An app that a list names before the table has its process is still found
// when it is killed and started again.
func TestInstruments_ListedBeforeItsProcess(t *testing.T) {
	p, s := newFakePhone(t)
	firstTable(p)
	launched := Target{AppID: "com.new"}
	p.answerApps(app(50, "com.new"))
	read(t, s, launched)
	go p.table(nil, row(50, "New", 70, 9, 31, 2))
	if u := read(t, s, launched); u[0].Bytes != 70<<20 {
		t.Errorf("first run: %+v", u)
	}
	p.answerApps(app(51, "com.new"))
	go p.table([]any{50}, row(51, "New", 80, 9, 31, 3))
	if u := read(t, s, launched); u[0].Bytes != 80<<20 {
		t.Errorf("second run: %+v", u)
	}
}

// launchd's xpcproxy becomes the app under the same pid, which a list may
// have answered before that.
func TestInstruments_AProcessBecomesTheApp(t *testing.T) {
	p, s := newFakePhone(t)
	firstTable(p)
	read(t, s, myApp)
	p.answerApps()
	go p.table([]any{20, 21}, row(60, "xpcproxy", 1, 9, 31, 2))
	read(t, s, myApp, Target{AppID: "com.never"}) // a list that answers 60 without an app
	p.answerApps(app(60, myApp.AppID))
	go p.table(nil, row(60, "Example", 55, 9, 31, 2))
	if u := read(t, s, myApp); u[0].Bytes != 55<<20 {
		t.Errorf("%+v", u)
	}
	// One that has the app's name already is asked about again, but not at once.
	p.answerApps()
	go p.table([]any{60}, row(61, "Example", 56, 9, 31, 3))
	if u := read(t, s, myApp); u[0].Running() {
		t.Errorf("answered without an app: %+v", u)
	}
	p.answerApps(app(61, myApp.AppID))
	lists := p.count("runningProcesses")
	go p.table(nil, row(61, "Example", 57, 9, 31, 3))
	if u := read(t, s, myApp); u[0].Running() || p.count("runningProcesses") != lists {
		t.Errorf("asked again at once: %+v", u)
	}
	s.lastList = s.lastList.Add(-listEvery)
	go p.table(nil, row(61, "Example", 58, 9, 31, 3))
	if u := read(t, s, myApp); u[0].Bytes != 58<<20 {
		t.Errorf("later: %+v", u)
	}
}

// Values that come while the apps are listed are this reading's, not the
// next one's too.
func TestInstruments_ValuesDuringAList(t *testing.T) {
	old := newValuesWait
	newValuesWait = 50 * time.Millisecond
	defer func() { newValuesWait = old }()
	p, s := newFakePhone(t)
	firstTable(p)
	read(t, s, myApp)
	s.take(dtxMessage{channel: -sysmonChannel, payload: []any{map[string]any{"Processes": map[string]any{}}}})
	if r := s.measure([]Target{myApp}); !r.Usages[0].Running() {
		t.Errorf("%+v", r)
	}
	if _, err := s.Read(context.Background(), []Target{myApp}); !errors.Is(err, errNoValues) {
		t.Errorf("the same values were read twice: %v", err)
	}
}

// Every process is in memory already, so none is left out.
func TestInstruments_ManyProcesses(t *testing.T) {
	p, s := newFakePhone(t)
	p.answerApps(app(100, "com.example.app"))
	go func() {
		<-p.started
		rows := [][]any{row(100, "Example", 50, 8, 4, 1)}
		for i := range 40 {
			priority := 4
			if i == 39 {
				priority = 31
			}
			rows = append(rows, row(10+i, webContent, 1, 7, priority, 1))
		}
		p.table(nil, rows...)
	}()
	u := read(t, s, allPages, myApp)
	if pages := u[0]; len(pages.Processes) != 40 || pages.More != 0 || pages.Processes[0].PID != 49 {
		t.Errorf("%d processes, %d more", len(pages.Processes), pages.More)
	}
	if u[1].Bytes != 50<<20 || u[1].More != 0 {
		t.Errorf("the second target: %+v", u[1])
	}
}

// A reply and a message of the device may have one id, and their parts may
// come mixed.
func TestDTX_MixedParts(t *testing.T) {
	reply := dtxBytes(5, 1, 1, 3, archive(t, "reply"), false, true)
	message := dtxBytes(5, 0, -1, 1, archive(t, "message"), false, true)
	mine, theirs := net.Pipe()
	defer mine.Close()
	// Each is a header, then two halves with a header of their own.
	parts := func(b []byte) [3][]byte {
		n := dtxHeaderLen + int(binary.LittleEndian.Uint32(b[dtxHeaderLen+12:]))
		return [3][]byte{b[:dtxHeaderLen], b[dtxHeaderLen : dtxHeaderLen+n], b[dtxHeaderLen+n:]}
	}
	a, b := parts(reply), parts(message)
	go func() {
		for i := range a {
			_, _ = theirs.Write(a[i])
			_, _ = theirs.Write(b[i])
		}
	}()
	c := newDTX(mine)
	for _, want := range []string{"reply", "message"} {
		m, err := c.read()
		if err != nil || m.payload != want {
			t.Fatalf("%s: %+v, %v", want, m, err)
		}
	}
}
