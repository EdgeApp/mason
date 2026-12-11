package coredevice

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

// The display service's features and actions.
const (
	featureSupportInfo = "com.apple.coredevice.feature.getmediasupportinfo"
	actionSupportInfo  = "com.apple.coredevice.action.mediastreamgetsupportinfo"
	featureStatus      = "com.apple.coredevice.feature.getmediastreamserverstatus"
	actionStatus       = "com.apple.coredevice.action.mediastreamstatus"
	featureStart       = "com.apple.coredevice.feature.startmediastream"
	actionStart        = "com.apple.coredevice.action.mediastreamstart"
	featureStop        = "com.apple.coredevice.feature.stopmediastream"
	actionStop         = "com.apple.coredevice.action.mediastreamstop"
)

// CoreDevice error codes the display service answers with.
const (
	// codeTooOld: "Remote control requires iOS 27.0 or later".
	codeTooOld = 9021
	// codeMediaInUse: a foreground app holds the camera or microphone.
	codeMediaInUse = 9022
)

// callTimeout bounds one request and its reply. Tests shorten it.
var callTimeout = 5 * time.Second

// coreDeviceVersion is the CoreDevice version requests claim to come
// from.
var coreDeviceVersion = map[string]any{
	"components":              []any{uint64(629), uint64(3)},
	"originalComponentsCount": int64(2),
	"stringValue":             "629.3",
}

// controlError is a CoreDevice error reply.
type controlError struct {
	Code    int64
	Message string
}

func (e *controlError) Error() string {
	name := ""
	switch e.Code {
	case codeTooOld:
		name = " (the device is below iOS 27)"
	case codeMediaInUse:
		name = " (the device's camera or microphone is in use)"
	}
	return fmt.Sprintf("CoreDevice error %d%s: %s", e.Code, name, e.Message)
}

// supportInfo is the display service's capabilities.
type supportInfo struct {
	Features    uint64
	Description string
	AVCVersion  string
}

// mirrored is the capability a capture needs: the primary display's
// mirrored video stream.
const mirroredCapability = "Primary video display mirrored output stream"

// Mirrored reports whether the device offers the primary display's
// mirrored stream.
func (s supportInfo) Mirrored() bool { return strings.Contains(s.Description, mirroredCapability) }

// session is one media session the device's status lists.
type session struct {
	ClientSessionID string
	Video           bool
	// SSRC is the receiver's SSRC: the id the offer set, and the one stop
	// takes.
	SSRC uint32
}

// serverStatus is the device's media-stream server state.
type serverStatus struct {
	Running  bool
	Sessions []session
}

// find reports whether the status lists a session receiving on ssrc, and
// whether it lists another client's video session.
func (s serverStatus) find(ssrc uint32) (ours, otherVideo bool) {
	for _, x := range s.Sessions {
		if x.SSRC == ssrc {
			ours = true
		} else if x.Video {
			otherVideo = true
		}
	}
	return ours, otherVideo
}

// xpcCaller is the request side of a RemoteXPC connection.
type xpcCaller interface {
	send(body map[string]any) (uint64, error)
	readMessage(timeout time.Duration) (xpcMessage, error)
}

// controller makes the display service's requests, one at a time.
type controller struct {
	mu   sync.Mutex
	c    xpcCaller
	udid string
}

func (c *controller) call(feature, action string, input map[string]any) (map[string]any, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	req := map[string]any{
		"CoreDevice.CoreDeviceDDIProtocolVersion": int64(2),
		"CoreDevice.coreDeviceVersion":            coreDeviceVersion,
		"CoreDevice.deviceIdentifier":             uuid.New().String(),
		"CoreDevice.featureIdentifier":            feature,
		"CoreDevice.action":                       map[string]any{},
		"CoreDevice.input":                        input,
		"CoreDevice.invocationIdentifier":         uuid.New().String(),
	}
	name := feature
	if action != "" {
		req["CoreDevice.actionIdentifier"] = action
		name = action
	}
	id, err := c.c.send(req)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	deadline := time.Now().Add(callTimeout)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			return nil, fmt.Errorf("%s: no reply within %v", name, callTimeout)
		}
		m, err := c.c.readMessage(left)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		if len(m.Body) == 0 || (m.ID != 0 && m.ID != id) {
			continue
		}
		return replyOutput(m.Body)
	}
}

// replyOutput is a reply's CoreDevice.output, or its CoreDevice.error as
// a *controlError.
func replyOutput(body map[string]any) (map[string]any, error) {
	if out, ok := body["CoreDevice.output"].(map[string]any); ok {
		return out, nil
	}
	if e, ok := body["CoreDevice.error"].(map[string]any); ok {
		ce := &controlError{Code: asInt(e["code"])}
		if info, ok := e["userInfo"].(map[string]any); ok {
			ce.Message, _ = info["NSLocalizedDescription"].(string)
		}
		if ce.Message == "" {
			ce.Message, _ = e["domain"].(string)
		}
		return nil, ce
	}
	return nil, fmt.Errorf("a reply with neither output nor error (keys %v)", keys(body))
}

func (c *controller) supportInfo() (supportInfo, error) {
	out, err := c.call(featureSupportInfo, actionSupportInfo, map[string]any{})
	if err != nil {
		return supportInfo{}, err
	}
	s := supportInfo{Features: uint64(asInt(out["supportedFeatures"]))}
	s.Description, _ = out["supportedFeaturesDescription"].(string)
	s.AVCVersion, _ = out["avcFrameworkVersion"].(string)
	return s, nil
}

func (c *controller) status() (serverStatus, error) {
	out, err := c.call(featureStatus, actionStatus, map[string]any{})
	if err != nil {
		return serverStatus{}, err
	}
	return parseStatus(out), nil
}

func parseStatus(out map[string]any) serverStatus {
	st := serverStatus{}
	st.Running, _ = out["running"].(bool)
	list, _ := out["sessions"].([]any)
	for _, v := range list {
		entry, _ := v.(map[string]any)
		conn, _ := entry["connection"].(map[string]any)
		if conn == nil {
			continue
		}
		cfg, _ := conn["streamConfig"].(map[string]any)
		x := session{
			ClientSessionID: clientSessionID(conn),
			SSRC:            uint32(asInt(cfg["RemoteSSRC"])),
		}
		typ, _ := conn["type"].(string)
		source, _ := conn["source"].(map[string]any)
		_, fromDisplay := source["videoFromDisplayID"]
		x.Video = typ == "video" || fromDisplay || asInt(cfg["VideoStreamMode"]) != 0
		st.Sessions = append(st.Sessions, x)
	}
	return st
}

func clientSessionID(conn map[string]any) string {
	opts, _ := conn["options"].(map[string]any)
	wrapped, _ := opts["avcMediaStreamOptionClientSessionID"].(map[string]any)
	switch v := wrapped["uuid"].(type) {
	case string:
		return strings.ToLower(v)
	case fmt.Stringer:
		return strings.ToLower(v.String())
	}
	return ""
}

// startRequest is a startmediastream request's inputs.
type startRequest struct {
	Audio           bool
	Offer           []byte
	ClientSessionID uuid.UUID
	DisplayID       int64
	ReceiverIP      string
	ReceiverPort    int
	SenderIP        string
}

func (c *controller) start(r startRequest) (answer, error) {
	options := map[string]any{
		"AVCMediaStreamNegotiatorAccessNetworkType":     map[string]any{"int": int64(1)},
		"AVCMediaStreamNegotiatorTransportProtocolType": map[string]any{"int": int64(2)},
		"avcMediaStreamOptionClientSessionID":           map[string]any{"uuid": r.ClientSessionID},
	}
	typ := "audio"
	if !r.Audio {
		typ = "video"
		options["CoreDeviceVideoDisplayMode"] = map[string]any{"string": "DisplayByID"}
		options["VideoStreamForDisplayID"] = map[string]any{"int": r.DisplayID}
	}
	out, err := c.call(featureStart, actionStart, map[string]any{
		"clientSupportedFeatures": uint64(140),
		"direction":               "output",
		"negotiatorOffer":         r.Offer,
		"options":                 options,
		"receiverIP":              r.ReceiverIP,
		"receiverPort":            uint64(r.ReceiverPort),
		"senderIP":                r.SenderIP,
		"timeout":                 uint64(20),
		"type":                    typ,
	})
	if err != nil {
		return answer{}, err
	}
	return parseAnswer(out, r.Audio)
}

// stop stops the sessions receiving on ssrcs. It never stops another
// client's session.
func (c *controller) stop(ssrcs ...uint32) ([]uint32, error) {
	ids := make([]any, len(ssrcs))
	for i, s := range ssrcs {
		ids[i] = uint64(s)
	}
	out, err := c.call(featureStop, actionStop, map[string]any{"stopAll": false, "identifiers": ids})
	if err != nil {
		return nil, err
	}
	var stopped []uint32
	list, _ := out["stoppedStreams"].([]any)
	for _, v := range list {
		stopped = append(stopped, uint32(asInt(v)))
	}
	return stopped, nil
}

func asInt(v any) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case uint64:
		return int64(n)
	case int:
		return int64(n)
	case float64:
		return int64(n)
	case uint32:
		return int64(n)
	case int32:
		return int64(n)
	}
	return 0
}

func keys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
