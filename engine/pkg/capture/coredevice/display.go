package coredevice

import (
	"errors"
	"sync"
)

// The device-info service and its display-info feature, which reports each
// display's native size and how it is turned.
const (
	deviceInfoService  = "com.apple.coredevice.deviceinfo"
	featureDisplayInfo = "com.apple.coredevice.feature.getdisplayinfo"
)

// streamDisplayID is the display the source streams: the primary one.
const streamDisplayID = 1

// displayRotation is how far display id is turned, as the clockwise
// degrees that show its frames upright, from a getdisplayinfo output:
// its currentOrientation, "rot0", "rot90", "rot180" or "rot270". A
// missing display or an unknown value is 0.
func displayRotation(out map[string]any, id int64) int {
	displays, _ := out["displays"].([]any)
	for _, d := range displays {
		m, ok := d.(map[string]any)
		if !ok || asInt(m["displayId"]) != id {
			continue
		}
		switch o, _ := m["currentOrientation"].(string); o {
		case "rot90":
			return 90
		case "rot180":
			return 180
		case "rot270":
			return 270
		}
		return 0
	}
	return 0
}

// displayState is what the source needs of the streamed display: its turn
// in clockwise degrees, and its panel's native (portrait) size in pixels,
// 0 when unknown.
type displayState struct {
	rotation      int
	width, height int
}

// displayPanel is display id's native size from a getdisplayinfo output:
// its nativeSize, [width, height]. A missing display or field is 0x0.
func displayPanel(out map[string]any, id int64) (width, height int) {
	displays, _ := out["displays"].([]any)
	for _, d := range displays {
		m, ok := d.(map[string]any)
		if !ok || asInt(m["displayId"]) != id {
			continue
		}
		if size, ok := m["nativeSize"].([]any); ok && len(size) == 2 {
			return int(asInt(size[0])), int(asInt(size[1]))
		}
	}
	return 0, 0
}

// orientation reads the streamed display's state through the device-info
// service, on its own connection: opened on first use, and again after a
// failure.
type orientation struct {
	open func() (xpcCaller, func(), error)

	mu     sync.Mutex
	ctl    *controller
	closer func()
}

// read is the display's turn and panel size.
func (o *orientation) read() (displayState, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.ctl == nil {
		c, closer, err := o.open()
		if err != nil {
			return displayState{}, err
		}
		o.ctl, o.closer = &controller{c: c}, closer
	}
	out, err := o.ctl.call(featureDisplayInfo, "", map[string]any{})
	if err != nil {
		var refused *controlError
		if !errors.As(err, &refused) {
			o.closeLocked() // the connection may be broken: open a new one next time
		}
		return displayState{}, err
	}
	w, h := displayPanel(out, streamDisplayID)
	return displayState{rotation: displayRotation(out, streamDisplayID), width: w, height: h}, nil
}

func (o *orientation) close() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.closeLocked()
}

func (o *orientation) closeLocked() {
	if o.closer != nil {
		o.closer()
	}
	o.ctl, o.closer = nil, nil
}
