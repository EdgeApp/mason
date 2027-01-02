package coredevice

import (
	"errors"
	"net"
	"strconv"
	"strings"
	"testing"
)

func TestDisplayRotationFixture(t *testing.T) {
	out, err := replyOutput(fixture(t, "display-info.xpc").Body)
	if err != nil {
		t.Fatal(err)
	}
	// P27 with Safari held in landscape; its other displays (TV out,
	// wireless) are not turned.
	if got := displayRotation(out, 1); got != 270 {
		t.Fatalf("display 1 turned %d", got)
	}
	if got := displayRotation(out, 2); got != 0 {
		t.Fatalf("display 2 turned %d", got)
	}
	// The iPhone 15's panel, which its stream pads to 1184x2576.
	if w, h := displayPanel(out, 1); w != 1179 || h != 2556 {
		t.Fatalf("display 1 is %dx%d", w, h)
	}
}

func TestDisplayPanelValues(t *testing.T) {
	out := map[string]any{"displays": []any{
		"not a display",
		map[string]any{"displayId": int64(1), "nativeSize": []any{int64(1)}},
		map[string]any{"displayId": int64(2), "nativeSize": "1x2"},
		map[string]any{"displayId": uint64(3), "nativeSize": []any{uint64(1179), int64(2556)}},
	}}
	for id, want := range map[int64][2]int{1: {}, 2: {}, 3: {1179, 2556}, 4: {}} {
		if w, h := displayPanel(out, id); w != want[0] || h != want[1] {
			t.Errorf("display %d: %dx%d, want %v", id, w, h, want)
		}
	}
}

func TestDisplayRotationValues(t *testing.T) {
	one := func(o any) map[string]any {
		return map[string]any{"displays": []any{
			"not a display",
			map[string]any{"displayId": int64(2), "currentOrientation": "rot90"},
			map[string]any{"displayId": uint64(1), "currentOrientation": o},
		}}
	}
	for o, want := range map[any]int{"rot0": 0, "rot90": 90, "rot180": 180, "rot270": 270, "rot45": 0, int64(90): 0} {
		if got := displayRotation(one(o), 1); got != want {
			t.Errorf("%v: %d, want %d", o, got, want)
		}
	}
	if got := displayRotation(map[string]any{}, 1); got != 0 {
		t.Errorf("no displays: %d", got)
	}
	if got := displayRotation(one("rot90"), 3); got != 0 {
		t.Errorf("missing display: %d", got)
	}
}

// The reader opens its connection on first use and keeps it; a broken
// connection is closed and opened again next time, while the device's own
// refusal keeps it.
func TestOrientationReader(t *testing.T) {
	info := replyFixture(t, "display-info.xpc")
	refusal := xpcMessage{Body: map[string]any{"CoreDevice.error": map[string]any{"code": int64(4)}}}
	queued := [][]xpcMessage{{info, refusal}, {info}} // each connection's replies
	var callers []*fakeCaller
	closes := 0
	o := &orientation{open: func() (xpcCaller, func(), error) {
		c := &fakeCaller{replies: queued[len(callers)]}
		callers = append(callers, c)
		return c, func() { closes++ }, nil
	}}
	if got, err := o.read(); err != nil || got != (displayState{rotation: 270, width: 1179, height: 2556}) {
		t.Fatalf("display %+v, %v", got, err)
	}
	sent := callers[0].sent[0]
	if sent["CoreDevice.featureIdentifier"] != featureDisplayInfo {
		t.Fatalf("request %v", sent)
	}
	if _, ok := sent["CoreDevice.actionIdentifier"]; ok {
		t.Fatal("the request names an action")
	}
	// A refusal keeps the connection.
	if _, err := o.read(); err == nil || len(callers) != 1 || closes != 0 {
		t.Fatalf("refusal: %v, %d opens, %d closes", err, len(callers), closes)
	}
	// A transport failure closes it; the next call opens another.
	callers[0].readErr = errClosed
	if _, err := o.read(); !errors.Is(err, errClosed) || closes != 1 {
		t.Fatalf("closed: %v, %d closes", err, closes)
	}
	if got, err := o.read(); err != nil || got.rotation != 270 || len(callers) != 2 {
		t.Fatalf("reopened: %+v, %v", got, err)
	}
	o.close()
	o.close()
	if closes != 2 {
		t.Fatalf("%d closes", closes)
	}
}

func TestOrientationOpenFails(t *testing.T) {
	o := &orientation{open: func() (xpcCaller, func(), error) { return nil, nil, errors.New("dial refused") }}
	if _, err := o.read(); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("error %v", err)
	}
}

// A service opens the device's other services by name from its directory.
func TestServiceOpensDeviceInfo(t *testing.T) {
	d := &fakeDialer{t: t}
	serveDirectory(t, d, "["+tunnelA+"]:54527", handshakeFor(t, fakeUDID, "49282"))
	d.on("["+tunnelA+"]:49282", func(c net.Conn) { serveFake(t, c, nil, nil) })
	svc, err := dialService(t.Context(), d, endpoints("["+tunnelA+"]:54527"), fakeUDID)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	// The recorded directory lists the device-info service.
	port := svc.dir.services[deviceInfoService]
	if port == 0 {
		t.Fatal("no device-info service in the directory")
	}
	addr := "[" + tunnelA + "]:" + strconv.Itoa(port)
	if _, err := svc.open(t.Context(), deviceInfoService); err == nil || !strings.Contains(err.Error(), addr) {
		t.Fatalf("error %v", err)
	}
	if _, err := svc.open(t.Context(), "com.apple.example"); err == nil || !strings.Contains(err.Error(), "does not offer com.apple.example") {
		t.Fatalf("error %v", err)
	}
	d.on(addr, func(c net.Conn) {
		serveFake(t, c, nil, answerWith(fixture(t, "display-info.xpc").Body))
	})
	c, err := svc.open(t.Context(), deviceInfoService)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	out, err := (&controller{c: c}).call(featureDisplayInfo, "", map[string]any{})
	if err != nil || displayRotation(out, 1) != 270 {
		t.Fatalf("display info %v", err)
	}
}
