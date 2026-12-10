package coredevice

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

// fakeCaller answers each request with the next of replies, recording what
// was sent.
type fakeCaller struct {
	mu      sync.Mutex
	sent    []map[string]any
	ids     []uint64
	replies []xpcMessage
	sendErr error
	readErr error
	nextID  uint64
}

func (f *fakeCaller) send(body map[string]any) (uint64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return 0, f.sendErr
	}
	f.nextID += 2
	if f.nextID == 2 {
		f.nextID = 1
	}
	f.sent = append(f.sent, body)
	f.ids = append(f.ids, f.nextID)
	return f.nextID, nil
}

func (f *fakeCaller) readMessage(timeout time.Duration) (xpcMessage, error) {
	f.mu.Lock()
	if f.readErr != nil {
		defer f.mu.Unlock()
		return xpcMessage{}, f.readErr
	}
	if len(f.replies) == 0 {
		f.mu.Unlock()
		time.Sleep(timeout)
		return xpcMessage{}, errors.New("no RemoteXPC message")
	}
	m := f.replies[0]
	f.replies = f.replies[1:]
	if m.ID == 0 {
		m.ID = f.ids[len(f.ids)-1]
	}
	f.mu.Unlock()
	return m, nil
}

func replyFixture(t *testing.T, name string) xpcMessage {
	m := fixture(t, name)
	m.ID = 0 // answer whatever id the request got
	return m
}

func TestRequestShape(t *testing.T) {
	f := &fakeCaller{replies: []xpcMessage{replyFixture(t, "support-info.xpc")}}
	c := &controller{c: f}
	if _, err := c.supportInfo(); err != nil {
		t.Fatal(err)
	}
	req := f.sent[0]
	if req["CoreDevice.featureIdentifier"] != featureSupportInfo || req["CoreDevice.actionIdentifier"] != actionSupportInfo {
		t.Fatalf("feature/action %v / %v", req["CoreDevice.featureIdentifier"], req["CoreDevice.actionIdentifier"])
	}
	for _, k := range []string{"CoreDevice.deviceIdentifier", "CoreDevice.invocationIdentifier"} {
		if _, err := uuid.Parse(req[k].(string)); err != nil {
			t.Errorf("%s: %v", k, err)
		}
	}
	if req["CoreDevice.CoreDeviceDDIProtocolVersion"] != int64(2) {
		t.Errorf("DDI protocol %v", req["CoreDevice.CoreDeviceDDIProtocolVersion"])
	}
	if v := req["CoreDevice.coreDeviceVersion"].(map[string]any); v["stringValue"] != "629.3" {
		t.Errorf("version %v", v)
	}
}

func TestSupportInfoFixtures(t *testing.T) {
	c := &controller{c: &fakeCaller{replies: []xpcMessage{replyFixture(t, "support-info.xpc")}}}
	info, err := c.supportInfo()
	if err != nil {
		t.Fatal(err)
	}
	if !info.Mirrored() || info.Features == 0 || info.AVCVersion == "" {
		t.Fatalf("iOS 27: %+v", info)
	}
	c = &controller{c: &fakeCaller{replies: []xpcMessage{replyFixture(t, "support-info-too-old.xpc")}}}
	info, err = c.supportInfo()
	if err != nil {
		t.Fatal(err)
	}
	if info.Mirrored() || info.Features != 0 {
		t.Fatalf("iOS 26: %+v", info)
	}
}

func TestStartTooOldFixture(t *testing.T) {
	c := &controller{c: &fakeCaller{replies: []xpcMessage{replyFixture(t, "start-too-old.xpc")}}}
	_, err := c.start(startRequest{Offer: []byte("x"), ClientSessionID: uuid.New(), DisplayID: 1})
	var ce *controlError
	if !errors.As(err, &ce) || ce.Code != codeTooOld {
		t.Fatalf("error %v", err)
	}
	if !strings.Contains(ce.Message, "iOS 27.0 or later") || !strings.Contains(err.Error(), "below iOS 27") {
		t.Fatalf("error %q", err)
	}
}

func TestControlErrors(t *testing.T) {
	for _, tc := range []struct {
		body map[string]any
		code int64
		text string
	}{
		{map[string]any{"CoreDevice.error": map[string]any{"code": int64(9022), "userInfo": map[string]any{"NSLocalizedDescription": "busy"}}}, codeMediaInUse, "camera or microphone is in use"},
		{map[string]any{"CoreDevice.error": map[string]any{"code": uint64(4), "domain": "com.apple.dt.CoreDeviceError"}}, 4, "com.apple.dt.CoreDeviceError"},
	} {
		_, err := replyOutput(tc.body)
		var ce *controlError
		if !errors.As(err, &ce) || ce.Code != tc.code || !strings.Contains(err.Error(), tc.text) {
			t.Errorf("%v: %v", tc.body, err)
		}
	}
	if _, err := replyOutput(map[string]any{"other": 1}); err == nil || !strings.Contains(err.Error(), "neither output nor error") {
		t.Errorf("empty reply: %v", err)
	}
}

func TestStatusFixtures(t *testing.T) {
	const ours = 0x4D41534F
	c := &controller{c: &fakeCaller{replies: []xpcMessage{replyFixture(t, "status-ours.xpc"), replyFixture(t, "status-replaced.xpc")}}}
	st, err := c.status()
	if err != nil {
		t.Fatal(err)
	}
	if o, other := st.find(ours); !o || other || !st.Running {
		t.Fatalf("ours: %+v", st)
	}
	if st.Sessions[0].ClientSessionID != "0b5e7c6a-1d2f-4a3b-9c8d-7e6f5a4b3c2d" || !st.Sessions[0].Video {
		t.Fatalf("session %+v", st.Sessions[0])
	}
	st, err = c.status()
	if err != nil {
		t.Fatal(err)
	}
	if o, other := st.find(ours); o || !other {
		t.Fatalf("replaced: %+v", st)
	}
}

func TestParseStatusShapes(t *testing.T) {
	st := parseStatus(map[string]any{
		"running": true,
		"sessions": []any{
			"junk",
			map[string]any{},
			map[string]any{"connection": map[string]any{"type": "audio", "streamConfig": map[string]any{"RemoteSSRC": uint64(7)},
				"options": map[string]any{"avcMediaStreamOptionClientSessionID": map[string]any{"uuid": uuid.MustParse("0B5E7C6A-1D2F-4A3B-9C8D-7E6F5A4B3C2D")}}}},
			map[string]any{"connection": map[string]any{"streamConfig": map[string]any{"RemoteSSRC": uint64(8), "VideoStreamMode": int64(1)}}},
		},
	})
	if len(st.Sessions) != 2 {
		t.Fatalf("%+v", st)
	}
	if st.Sessions[0].Video || st.Sessions[0].ClientSessionID != "0b5e7c6a-1d2f-4a3b-9c8d-7e6f5a4b3c2d" {
		t.Errorf("audio session %+v", st.Sessions[0])
	}
	if !st.Sessions[1].Video || st.Sessions[1].ClientSessionID != "" {
		t.Errorf("video session %+v", st.Sessions[1])
	}
	if ours, other := st.find(7); !ours || !other {
		t.Errorf("find 7: %v %v", ours, other)
	}
}

func TestStartRequestAndAnswer(t *testing.T) {
	f := &fakeCaller{replies: []xpcMessage{replyFixture(t, "start-video.xpc")}}
	c := &controller{c: f}
	client := uuid.MustParse("0b5e7c6a-1d2f-4a3b-9c8d-7e6f5a4b3c2d")
	a, err := c.start(startRequest{Offer: []byte("offer"), ClientSessionID: client, DisplayID: 1,
		ReceiverIP: "fd5b:8668:d90e::2", ReceiverPort: 51684, SenderIP: tunnelA})
	if err != nil {
		t.Fatal(err)
	}
	if a.SSRC != 0x4D41534F || a.PayloadType != payloadTypeAVC || a.ClientSessionID != client.String() {
		t.Fatalf("answer %+v", a)
	}
	req := f.sent[0]
	in := req["CoreDevice.input"].(map[string]any)
	if req["CoreDevice.featureIdentifier"] != featureStart || req["CoreDevice.actionIdentifier"] != actionStart {
		t.Fatalf("feature/action %v", req)
	}
	if in["type"] != "video" || in["receiverIP"] != "fd5b:8668:d90e::2" || in["receiverPort"] != uint64(51684) || in["senderIP"] != tunnelA || string(in["negotiatorOffer"].([]byte)) != "offer" {
		t.Fatalf("input %v", in)
	}
	opts := in["options"].(map[string]any)
	if opts["avcMediaStreamOptionClientSessionID"].(map[string]any)["uuid"] != client {
		t.Errorf("session uuid %v", opts["avcMediaStreamOptionClientSessionID"])
	}
	if opts["VideoStreamForDisplayID"].(map[string]any)["int"] != int64(1) || opts["CoreDeviceVideoDisplayMode"].(map[string]any)["string"] != "DisplayByID" {
		t.Errorf("display options %v", opts)
	}

	// An audio start names no display.
	f = &fakeCaller{replies: []xpcMessage{{Body: map[string]any{"CoreDevice.output": map[string]any{}}}}}
	if _, err := (&controller{c: f}).start(startRequest{Audio: true, ClientSessionID: client}); err == nil {
		t.Fatal("an empty audio answer parsed")
	}
	in = f.sent[0]["CoreDevice.input"].(map[string]any)
	if in["type"] != "audio" {
		t.Errorf("type %v", in["type"])
	}
	if _, ok := in["options"].(map[string]any)["VideoStreamForDisplayID"]; ok {
		t.Error("audio start names a display")
	}
}

func TestStopFixture(t *testing.T) {
	f := &fakeCaller{replies: []xpcMessage{replyFixture(t, "stop.xpc")}}
	stopped, err := (&controller{c: f}).stop(0x4F544852)
	if err != nil {
		t.Fatal(err)
	}
	if len(stopped) != 1 || stopped[0] != 0x4F544852 {
		t.Fatalf("stopped %v", stopped)
	}
	in := f.sent[0]["CoreDevice.input"].(map[string]any)
	if in["stopAll"] != false {
		t.Errorf("stopAll %v", in["stopAll"])
	}
	if ids := in["identifiers"].([]any); len(ids) != 1 || ids[0] != uint64(0x4F544852) {
		t.Errorf("identifiers %v", ids)
	}
	if f.sent[0]["CoreDevice.actionIdentifier"] != actionStop {
		t.Errorf("action %v", f.sent[0]["CoreDevice.actionIdentifier"])
	}
}

func TestCallErrors(t *testing.T) {
	c := &controller{c: &fakeCaller{sendErr: errors.New("broken pipe")}}
	if _, err := c.status(); err == nil || !strings.Contains(err.Error(), "broken pipe") || !strings.Contains(err.Error(), actionStatus) {
		t.Errorf("send: %v", err)
	}
	c = &controller{c: &fakeCaller{readErr: errClosed}}
	if _, err := c.stop(1); !errors.Is(err, errClosed) {
		t.Errorf("read: %v", err)
	}
	c = &controller{c: &fakeCaller{readErr: errClosed}}
	if _, err := c.supportInfo(); !errors.Is(err, errClosed) {
		t.Errorf("support info: %v", err)
	}
	c = &controller{c: &fakeCaller{readErr: errClosed}}
	if _, err := c.start(startRequest{}); !errors.Is(err, errClosed) {
		t.Errorf("start: %v", err)
	}
}

func TestCallSkipsOtherReplies(t *testing.T) {
	f := &fakeCaller{replies: []xpcMessage{
		{ID: 99, Body: map[string]any{"CoreDevice.output": map[string]any{"running": false}}},
		{Body: map[string]any{}},
		{Body: map[string]any{"CoreDevice.output": map[string]any{"running": true}}},
	}}
	st, err := (&controller{c: f}).status()
	if err != nil || !st.Running {
		t.Fatalf("%+v %v", st, err)
	}
}

func TestCallTimeout(t *testing.T) {
	old := callTimeout
	callTimeout = 30 * time.Millisecond
	defer func() { callTimeout = old }()
	f := &fakeCaller{replies: []xpcMessage{{ID: 99, Body: map[string]any{"x": 1}}}}
	_, err := (&controller{c: f}).status()
	if err == nil {
		t.Fatal("no error")
	}
}

// A connection closed mid-request returns an error at once, not after the
// call timeout.
func TestCallConnectionClosedMidRequest(t *testing.T) {
	client, server := tcpPair(t)
	dev := serveFake(t, server, nil, func(xpcMessage) []xpcMessage {
		go func() { _ = server.Close() }()
		return nil
	})
	x, err := newXPCConn(client)
	if err != nil {
		t.Fatal(err)
	}
	defer x.Close()
	t0 := time.Now()
	_, err = (&controller{c: x}).status()
	if err == nil {
		t.Fatal("no error")
	}
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatalf("took %v", d)
	}
	<-dev.done
}

// The display service answers several requests on one connection, each
// under an odd id.
func TestControllerOverXPCConn(t *testing.T) {
	client, server := tcpPair(t)
	support := fixture(t, "support-info.xpc").Body
	status := fixture(t, "status-ours.xpc").Body
	dev := serveFake(t, server, nil, func(req xpcMessage) []xpcMessage {
		if req.Body["CoreDevice.featureIdentifier"] == featureSupportInfo {
			return []xpcMessage{{Body: support}}
		}
		return []xpcMessage{{Body: status}}
	})
	x, err := newXPCConn(client)
	if err != nil {
		t.Fatal(err)
	}
	defer x.Close()
	c := &controller{c: x}
	if _, err := c.supportInfo(); err != nil {
		t.Fatal(err)
	}
	st, err := c.status()
	if err != nil {
		t.Fatal(err)
	}
	if ours, _ := st.find(0x4D41534F); !ours {
		t.Fatalf("%+v", st)
	}
	reqs := dev.requests()
	if len(reqs) != 2 || reqs[0].ID != 1 || reqs[1].ID != 3 {
		t.Fatalf("request ids %v", []uint64{reqs[0].ID, reqs[1].ID})
	}
	if reqs[0].Flags != flagAlwaysSet|flagData|flagWantingReply {
		t.Fatalf("flags %#x", reqs[0].Flags)
	}
}

func TestAsInt(t *testing.T) {
	for _, v := range []any{int64(5), uint64(5), 5, float64(5), uint32(5), int32(5)} {
		if asInt(v) != 5 {
			t.Errorf("%T", v)
		}
	}
	if asInt("5") != 0 {
		t.Error("string")
	}
}
