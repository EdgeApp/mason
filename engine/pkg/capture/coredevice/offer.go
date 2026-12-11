package coredevice

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"fmt"
	"net"
	"strings"
	"time"

	"howett.net/plist"
)

// The negotiator offer is a binary property list of four keys. Its media
// blob is a zlib-compressed protobuf capability record (AVConference's
// VCMediaNegotiationBlob). The field numbers come from Xcode 27's own
// offers; nothing here is documented by Apple.

// Negotiator modes.
const (
	modeVideo = 5
	modeAudio = 6
)

// The codec bank a video offer carries. Xcode offers two banks, and the
// device picks HEVC from them; this bank alone (payload type 123, codec
// id 1) makes it answer with H.264, which the capture core carries as it
// is.
const (
	payloadTypeAVC = 123
	codecIDAVC     = 1
	avcResEntries  = 4
)

// payloadTypeAACELD is the payload type the device sends AAC-ELD audio
// with.
const payloadTypeAACELD = 101

const (
	decoderName   = "Viceroy 1.7.0"
	avcFeatures   = "FLS;SW:1;"
	resEntryCapID = 50115
	// offerTimestamp is the clock value Xcode's captured offers carry.
	// The device does not check it.
	videoTimestamp uint64 = 17137042128614416384
	audioTimestamp uint64 = 17137179377605574656
)

// The bitrate tiers of Xcode's offers (field 9 of the top-level record):
// kind, bits per second, and an optional buffer size (0 for none).
var (
	videoTiers = [][3]uint64{
		{4074, 0, 16384}, {0, 75_000_000, 524288}, {0, 40_000_000, 12288},
		{16, 4100, 0}, {0, 20_000_000, 98304}, {4, 6500, 0},
		{0, 6_000_000, 131072}, {0, 100_000_000, 1048576},
		{0, 60_000_000, 262144}, {1, 299, 0},
	}
	audioTiers = [][3]uint64{
		{4074, 0, 16384}, {1, 299, 0}, {0, 60_000_000, 262144},
		{4, 6500, 0}, {0, 20_000_000, 98304}, {0, 100_000_000, 1048576},
		{0, 40_000_000, 12288}, {0, 6_000_000, 131072}, {16, 4100, 0},
		{0, 75_000_000, 524288},
	}
)

// pb is a protobuf message being written: varint and length-delimited
// fields only, which is all the offer needs.
type pb []byte

func appendVarint(b []byte, v uint64) []byte { return binary.AppendUvarint(b, v) }

func (m pb) tag(field, wire int) pb { return appendVarint(m, uint64(field)<<3|uint64(wire)) }

// varint appends field as a varint.
func (m pb) varint(field int, v uint64) pb { return appendVarint(m.tag(field, 0), v) }

// bytes appends field as a length-delimited value.
func (m pb) bytes(field int, v []byte) pb {
	m = appendVarint(m.tag(field, 2), uint64(len(v)))
	return append(m, v...)
}

// paddedVarint appends field as a varint stretched to width bytes with
// redundant continuation bytes, as Xcode writes the session id.
func (m pb) paddedVarint(field int, v uint64, width int) pb {
	m = m.tag(field, 0)
	raw := appendVarint(nil, v)
	for len(raw) < width {
		raw[len(raw)-1] |= 0x80
		raw = append(raw, 0)
	}
	return append(m, raw...)
}

// resEntry is one codec-capability entry of a codec bank.
func resEntry(pair uint64) pb {
	return pb(nil).varint(1, 1).varint(2, pair).varint(3, resEntryCapID).varint(4, 0)
}

// avcBank is the AVC codec bank: its payload type, two capability
// entries, the feature list and the codec id.
func avcBank() pb {
	m := pb(nil).varint(1, payloadTypeAVC)
	for i := uint64(0); i < avcResEntries; i++ {
		m = m.bytes(2, resEntry(1+i%2))
	}
	return m.bytes(3, []byte(avcFeatures)).varint(4, codecIDAVC)
}

func topLevel(settingsField int, settings pb, tiers [][3]uint64, timestamp uint64) pb {
	m := pb(nil).varint(1, 1).varint(2, 1).bytes(settingsField, settings).
		bytes(6, []byte(decoderName)).varint(8, 0)
	for _, t := range tiers {
		tier := pb(nil).varint(1, t[0]).varint(2, t[1])
		if t[2] != 0 {
			tier = tier.varint(3, t[2])
		}
		m = m.bytes(9, tier)
	}
	return m.varint(13, timestamp).varint(14, 2).varint(16, 0).varint(18, 1)
}

// videoBlob is the video capability record: session id (the SSRC we
// receive on), no RTCP feedback flag, the AVC bank, long-term reference
// pictures off, the pixel formats, and black frames on a cleared screen.
func videoBlob(ssrc uint32) []byte {
	settings := pb(nil).paddedVarint(1, uint64(ssrc), 5).varint(2, 0).
		bytes(3, avcBank()).varint(7, 0).varint(8, 63).varint(12, 1)
	return topLevel(5, settings, videoTiers, videoTimestamp)
}

// audioBlob is the audio capability record Xcode sends.
func audioBlob(ssrc uint32) []byte {
	settings := pb(nil).paddedVarint(1, uint64(ssrc), 5).varint(2, 0).
		varint(3, 0).varint(4, 24191).varint(5, 0).varint(6, 0)
	return topLevel(3, settings, audioTiers, audioTimestamp)
}

// endpointInfo describes the host to the device. It is the identity
// Xcode's offers send.
func endpointInfo() []byte {
	return pb(nil).varint(1, 0).varint(2, 1).bytes(3, []byte("Mac15,9")).
		bytes(4, []byte("2205.3.1")).bytes(5, []byte("25F80"))
}

// zlibBest compresses b at level 9: the device refuses other levels'
// output as an invalid parameter.
func zlibBest(b []byte) []byte {
	var out bytes.Buffer
	w, _ := zlib.NewWriterLevel(&out, zlib.BestCompression)
	_, _ = w.Write(b)
	_ = w.Close()
	return out.Bytes()
}

// buildOffer returns the negotiator offer for a video (audio false) or
// audio stream: callID is the offer's call UUID string and ssrc the
// session id written into its capability record.
func buildOffer(callID string, ssrc uint32, audio bool) ([]byte, error) {
	mode, blob := modeVideo, videoBlob(ssrc)
	if audio {
		mode, blob = modeAudio, audioBlob(ssrc)
	}
	return plist.Marshal(map[string]any{
		"avcMediaStreamOptionRemoteEndpointInfo": endpointInfo(),
		"avcMediaStreamNegotiatorMode":           mode,
		"avcMediaStreamNegotiatorMediaBlob":      zlibBest(blob),
		"avcMediaStreamOptionCallID":             strings.ToUpper(callID),
	}, plist.BinaryFormat)
}

// answer is what the device's start reply negotiated.
type answer struct {
	// Sender is the device's RTP/RTCP endpoint, where reports go.
	Sender *net.UDPAddr
	// ReceiverPort is the host port the device sends to.
	ReceiverPort int
	PayloadType  int
	// DeviceSSRC is the SSRC the device sends with; SSRC the one the offer
	// set, which reports and stop use.
	DeviceSSRC, SSRC uint32
	Width, Height    int
	FPS              int
	// RTCPTimeout is how long the device keeps a session that gets no
	// report.
	RTCPTimeout time.Duration
	// ClientSessionID is the session UUID the reply echoes.
	ClientSessionID string
	// AudioMode is an audio stream's AudioStreamMode: which audio format
	// the device sends.
	AudioMode int
}

// parseAnswer reads a start reply's output: the endpoints, SSRCs and
// stream settings from its connection's streamConfig. It refuses an
// encrypted stream, and a video stream on any payload type but the AVC
// bank's.
func parseAnswer(out map[string]any, audio bool) (answer, error) {
	conn, _ := out["connection"].(map[string]any)
	cfg, _ := conn["streamConfig"].(map[string]any)
	if cfg == nil {
		return answer{}, fmt.Errorf("the start reply has no streamConfig (keys %v)", keys(out))
	}
	for _, k := range []string{"SRTPCipherSuite", "SRTCPCipherSuite"} {
		if v, ok := cfg[k]; ok && asInt(v) != 0 {
			return answer{}, fmt.Errorf("the device negotiated %s %d; only unencrypted RTP (0) is supported", k, asInt(v))
		}
	}
	a := answer{
		ReceiverPort:    int(asInt(cfg["DestPort"])),
		PayloadType:     int(asInt(cfg["TxPayloadType"])),
		DeviceSSRC:      uint32(asInt(cfg["LocalSSRC"])),
		SSRC:            uint32(asInt(cfg["RemoteSSRC"])),
		Width:           int(asInt(cfg["CustomWidth"])),
		Height:          int(asInt(cfg["CustomHeight"])),
		FPS:             int(asInt(cfg["Framerate"])),
		RTCPTimeout:     time.Duration(asInt(cfg["RTCPTimeoutInterval"])) * time.Second,
		ClientSessionID: clientSessionID(conn),
		AudioMode:       int(asInt(cfg["AudioStreamMode"])),
	}
	ip, _ := cfg["SourceIP"].(string)
	port := int(asInt(cfg["SourcePort"]))
	if sender, ok := conn["sender"].(map[string]any); ok {
		if s, ok := sender["ipv6Address"].(string); ok && s != "" {
			ip = s
		}
		if p := int(asInt(sender["port"])); p != 0 {
			port = p
		}
	}
	if net.ParseIP(ip) == nil || port <= 0 || port > 65535 {
		return answer{}, fmt.Errorf("the start reply names no sender endpoint (%q port %d)", ip, port)
	}
	a.Sender = &net.UDPAddr{IP: net.ParseIP(ip), Port: port}
	if a.DeviceSSRC == 0 || a.SSRC == 0 {
		return answer{}, fmt.Errorf("the start reply names no SSRCs (device %d, ours %d)", a.DeviceSSRC, a.SSRC)
	}
	want := payloadTypeAVC
	if audio {
		want = payloadTypeAACELD
	}
	if a.PayloadType != want {
		return answer{}, fmt.Errorf("the device answered payload type %d, not %d", a.PayloadType, want)
	}
	if a.RTCPTimeout <= 0 {
		a.RTCPTimeout = 20 * time.Second
	}
	return a, nil
}
