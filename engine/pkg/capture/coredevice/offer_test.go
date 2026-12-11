package coredevice

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"io"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"howett.net/plist"
)

// The live test's offer inputs, which produced testdata/offer-video.bplist.
const (
	liveCallID = "6F1C2E8A-3B4D-4E5F-8A9B-0C1D2E3F4A5B"
	liveSSRC   = 0x4D41534F
)

func TestBuildOfferMatchesRecording(t *testing.T) {
	want, err := os.ReadFile("testdata/offer-video.bplist")
	if err != nil {
		t.Fatal(err)
	}
	got, err := buildOffer(strings.ToLower(liveCallID), liveSSRC, false)
	if err != nil {
		t.Fatal(err)
	}
	// The compressed bytes depend on the Go release's compress/flate, so
	// the blob is compared decompressed, plus its zlib header, which names
	// the compression level the device insists on.
	gotMap, gotBlob := decodeOffer(t, got)
	wantMap, wantBlob := decodeOffer(t, want)
	gotZ := gotMap["avcMediaStreamNegotiatorMediaBlob"].([]byte)
	wantZ := wantMap["avcMediaStreamNegotiatorMediaBlob"].([]byte)
	if !bytes.Equal(gotZ[:2], wantZ[:2]) {
		t.Errorf("zlib header %x, want %x", gotZ[:2], wantZ[:2])
	}
	if !bytes.Equal(gotBlob, wantBlob) {
		t.Errorf("capability record differs from the recording (%d vs %d bytes)", len(gotBlob), len(wantBlob))
	}
	delete(gotMap, "avcMediaStreamNegotiatorMediaBlob")
	delete(wantMap, "avcMediaStreamNegotiatorMediaBlob")
	if !reflect.DeepEqual(gotMap, wantMap) {
		t.Errorf("offer %v, want %v", gotMap, wantMap)
	}
}

func decodeOffer(t *testing.T, b []byte) (map[string]any, []byte) {
	t.Helper()
	var m map[string]any
	if _, err := plist.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	r, err := zlib.NewReader(bytes.NewReader(m["avcMediaStreamNegotiatorMediaBlob"].([]byte)))
	if err != nil {
		t.Fatal(err)
	}
	blob, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return m, blob
}

func TestOfferContents(t *testing.T) {
	for _, audio := range []bool{false, true} {
		b, err := buildOffer(liveCallID, liveSSRC, audio)
		if err != nil {
			t.Fatal(err)
		}
		m, blob := decodeOffer(t, b)
		mode, field := modeVideo, 5
		if audio {
			mode, field = modeAudio, 3
		}
		if asInt(m["avcMediaStreamNegotiatorMode"]) != int64(mode) || m["avcMediaStreamOptionCallID"] != liveCallID {
			t.Fatalf("audio=%v: %v", audio, m)
		}
		fields := readPB(t, blob)
		settings := readPB(t, fields[field][0].([]byte))
		if got := settings[1][0].(uint64); got != liveSSRC {
			t.Fatalf("audio=%v: session id %d", audio, got)
		}
		if !audio {
			bank := readPB(t, settings[3][0].([]byte))
			if bank[1][0].(uint64) != payloadTypeAVC || bank[4][0].(uint64) != codecIDAVC || len(bank[2]) != avcResEntries {
				t.Fatalf("bank %v", bank)
			}
		}
		if string(fields[6][0].([]byte)) != decoderName {
			t.Fatalf("decoder %q", fields[6][0])
		}
	}
}

// readPB parses varint and length-delimited fields.
func readPB(t *testing.T, b []byte) map[int][]any {
	t.Helper()
	out := map[int][]any{}
	for len(b) > 0 {
		key, n := binary.Uvarint(b)
		if n <= 0 {
			t.Fatalf("bad key at %x", b)
		}
		b = b[n:]
		field, wire := int(key>>3), key&7
		switch wire {
		case 0:
			v, n := binary.Uvarint(b)
			if n <= 0 {
				t.Fatalf("bad varint at %x", b)
			}
			b = b[n:]
			out[field] = append(out[field], v)
		case 2:
			l, n := binary.Uvarint(b)
			if n <= 0 || int(l) > len(b)-n {
				t.Fatalf("bad length at %x", b)
			}
			out[field] = append(out[field], b[n:n+int(l)])
			b = b[n+int(l):]
		default:
			t.Fatalf("wire type %d", wire)
		}
	}
	return out
}

func TestProtobufWriter(t *testing.T) {
	for _, tc := range []struct {
		v    uint64
		size int
	}{{1, 1}, {127, 1}, {128, 2}, {16383, 2}, {1<<28 - 1, 4}, {1 << 28, 5}, {1<<35 - 1, 5}, {1<<63 - 1, 9}, {1 << 63, 10}, {^uint64(0), 10}} {
		m := pb(nil).varint(1, tc.v)
		if len(m)-1 != tc.size {
			t.Errorf("%d: %d bytes", tc.v, len(m)-1)
		}
		if got := readPB(t, m)[1][0].(uint64); got != tc.v {
			t.Errorf("%d round-trips as %d", tc.v, got)
		}
	}
	inner := pb(nil).varint(1, 300).bytes(2, []byte("x"))
	outer := pb(nil).bytes(7, inner).varint(20, 5)
	f := readPB(t, outer)
	if got := readPB(t, f[7][0].([]byte)); got[1][0].(uint64) != 300 || string(got[2][0].([]byte)) != "x" || f[20][0].(uint64) != 5 {
		t.Fatalf("nested %v", f)
	}
	// The padded session id takes five bytes whatever its value.
	for _, v := range []uint64{0, 1, 300, liveSSRC, 0xFFFFFFFF} {
		m := pb(nil).paddedVarint(1, v, 5)
		if len(m) != 6 {
			t.Errorf("%d: %d bytes", v, len(m))
		}
		if got := readPB(t, m)[1][0].(uint64); got != v {
			t.Errorf("%d padded round-trips as %d", v, got)
		}
	}
}

func startOutput(t *testing.T) map[string]any {
	return fixture(t, "start-video.xpc").Body["CoreDevice.output"].(map[string]any)
}

func TestParseAnswerFixture(t *testing.T) {
	a, err := parseAnswer(startOutput(t), false)
	if err != nil {
		t.Fatal(err)
	}
	if a.PayloadType != payloadTypeAVC || a.SSRC != liveSSRC || a.DeviceSSRC == 0 {
		t.Fatalf("%+v", a)
	}
	if a.Sender == nil || a.Sender.IP.To16() == nil || a.Sender.Port == 0 || a.ReceiverPort == 0 {
		t.Fatalf("endpoints %+v", a)
	}
	if a.Width != 1184 || a.Height != 2560 || a.FPS != 60 || a.RTCPTimeout != 20*time.Second {
		t.Fatalf("stream %+v", a)
	}
}

// cfgOf returns a fresh copy of the fixture's output and its streamConfig.
func cfgOf(t *testing.T) (map[string]any, map[string]any, map[string]any) {
	out := startOutput(t)
	conn := out["connection"].(map[string]any)
	return out, conn, conn["streamConfig"].(map[string]any)
}

func TestParseAnswerRefusals(t *testing.T) {
	for _, tc := range []struct {
		name  string
		edit  func(out, conn, cfg map[string]any)
		audio bool
		want  string
	}{
		{"SRTP", func(_, _, cfg map[string]any) { cfg["SRTPCipherSuite"] = int64(3) }, false, "SRTPCipherSuite 3"},
		{"SRTCP", func(_, _, cfg map[string]any) { cfg["SRTCPCipherSuite"] = uint64(1) }, false, "SRTCPCipherSuite 1"},
		{"HEVC", func(_, _, cfg map[string]any) { cfg["TxPayloadType"] = uint64(100) }, false, "payload type 100, not 123"},
		{"audio type", func(_, _, cfg map[string]any) {}, true, "payload type 123, not 101"},
		{"no streamConfig", func(_, conn, _ map[string]any) { delete(conn, "streamConfig") }, false, "no streamConfig"},
		{"no connection", func(out, _, _ map[string]any) { delete(out, "connection") }, false, "no streamConfig"},
		{"no sender", func(_, conn, cfg map[string]any) {
			delete(conn, "sender")
			delete(cfg, "SourceIP")
			delete(cfg, "SourcePort")
		}, false, "no sender endpoint"},
		{"no SSRC", func(_, _, cfg map[string]any) { delete(cfg, "LocalSSRC") }, false, "no SSRCs"},
	} {
		out, conn, cfg := cfgOf(t)
		tc.edit(out, conn, cfg)
		_, err := parseAnswer(out, tc.audio)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
}

func TestParseAnswerFallbacks(t *testing.T) {
	out, conn, cfg := cfgOf(t)
	delete(conn, "sender")
	cfg["SourceIP"] = tunnelA
	cfg["SourcePort"] = uint64(60691)
	delete(cfg, "RTCPTimeoutInterval")
	cfg["TxPayloadType"] = uint64(payloadTypeAACELD)
	a, err := parseAnswer(out, true)
	if err != nil {
		t.Fatal(err)
	}
	if a.Sender.String() != "["+tunnelA+"]:60691" || a.RTCPTimeout != 20*time.Second {
		t.Fatalf("%+v", a)
	}
}
