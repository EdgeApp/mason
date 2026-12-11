package coredevice

import (
	"encoding/binary"
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/internal/probetest"
)

// audioPackets returns the RTP packets of testdata/audio.rtp, without its
// RTCP.
func audioPackets(t *testing.T) []rtpPacket {
	t.Helper()
	var out []rtpPacket
	for _, r := range readRecording(t, "audio.rtp") {
		if isRTCP(r.Data) {
			continue
		}
		p, err := parseRTP(r.Data)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, p)
	}
	if len(out) < 100 {
		t.Fatalf("%d audio packets in the recording", len(out))
	}
	return out
}

// The recorded audio start reply parses: payload type 101, our SSRC, and
// the ELD stream mode.
func TestAudioAnswerFixture(t *testing.T) {
	out := fixture(t, "start-audio.xpc").Body["CoreDevice.output"].(map[string]any)
	a, err := parseAnswer(out, true)
	if err != nil {
		t.Fatal(err)
	}
	if a.PayloadType != payloadTypeAACELD || a.SSRC != liveSSRC || a.DeviceSSRC == 0 || a.AudioMode != eldStreamMode {
		t.Fatalf("%+v", a)
	}
	if a.Sender == nil || a.Sender.Port == 0 || a.RTCPTimeout != 20*time.Second {
		t.Fatalf("endpoints %+v", a)
	}
	if _, err := parseAnswer(out, false); err == nil {
		t.Fatal("the audio answer parsed as video")
	}
}

// Mode 8 is stereo AAC-ELD at 48 kHz, mp4a.40.39; any other mode is
// refused.
func TestAudioFormat(t *testing.T) {
	f, err := audioFormat(eldStreamMode)
	if err != nil {
		t.Fatal(err)
	}
	codec, err := capture.AudioCodec(f)
	if err != nil || codec != "mp4a.40.39" || f.SampleRate != 48000 || f.Channels != 2 || f.Codec != capture.CodecAAC {
		t.Fatalf("%+v %q %v", f, codec, err)
	}
	if _, err := audioFormat(5); err == nil {
		t.Fatal("mode 5 accepted")
	}
}

// Audio before the first video frame is dropped; the first frame after it
// takes the video timeline's time, and each later one its RTP distance
// from that at 48 kHz. A lost packet leaves a gap; a late or repeated one
// and an empty one are dropped.
func TestAudioDepacketizer(t *testing.T) {
	pk := audioPackets(t)
	var got []capture.Packet
	d := audioDepacketizer{emit: func(p capture.Packet) { got = append(got, p) }}
	video, ok := time.Duration(0), false
	now := func() (time.Duration, bool) { return video, ok }

	d.push(pk[0], now) // no video yet
	if len(got) != 0 {
		t.Fatalf("emitted before video: %+v", got)
	}
	video, ok = 2*time.Second, true
	d.push(pk[1], now)
	d.push(pk[2], now)
	d.push(pk[4], now) // 3 lost
	d.push(pk[2], now) // repeated
	d.push(pk[3], now) // late
	empty := pk[5]
	empty.Payload = nil
	d.push(empty, now)
	d.push(pk[6], now)
	if len(got) != 4 {
		t.Fatalf("%d packets emitted", len(got))
	}
	at := func(p rtpPacket) time.Duration {
		return 2*time.Second + time.Duration(p.TS-pk[1].TS)*time.Second/audioClock
	}
	for i, want := range []rtpPacket{pk[1], pk[2], pk[4], pk[6]} {
		if got[i].Kind != capture.Audio || got[i].PTS != at(want) || string(got[i].Data) != string(want.Payload) {
			t.Fatalf("packet %d: %v at %v, want %v", i, got[i].Kind, got[i].PTS, at(want))
		}
	}
	if step := got[1].PTS - got[0].PTS; step != 10*time.Millisecond {
		t.Fatalf("frame step %v, want 10ms (480 samples)", step)
	}
	if gap := got[2].PTS - got[1].PTS; gap != 20*time.Millisecond {
		t.Fatalf("gap %v, want 20ms", gap)
	}
}

// The RTP timestamp wraps without a jump in PTS.
func TestAudioDepacketizerWrap(t *testing.T) {
	var got []capture.Packet
	d := audioDepacketizer{emit: func(p capture.Packet) { got = append(got, p) }}
	now := func() (time.Duration, bool) { return time.Second, true }
	ts := uint32(0xffffff00)
	d.push(rtpPacket{TS: ts, Payload: []byte{1}}, now)
	d.push(rtpPacket{TS: ts + 480, Payload: []byte{2}}, now) // wraps to 224
	if len(got) != 2 || got[1].PTS-got[0].PTS != 10*time.Millisecond {
		t.Fatalf("%+v", got)
	}
}

// sendIDR sends the video config and one IDR, so audio has a timeline.
func (f *fakeDisplay) sendIDR(t *testing.T, req startRequest) {
	t.Helper()
	sps, pps, _ := fixtureParams(t)
	seq := uint16(0)
	f.sendUnits(t, req, &seq, rtpUnit{0, [][]byte{configPayload(sps, pps), nal(5, 1)}})
}

// replayAudio sends the audio recording, RTCP included, to r's socket.
func (f *fakeDisplay) replayAudio(r startRequest) {
	f.replay(r, readRecording(f.t, "audio.rtp"))
}

func waitAudioStart(t *testing.T, f *fakeDisplay) startRequest {
	t.Helper()
	select {
	case r := <-f.audioStarted:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("no audio start")
	}
	return startRequest{}
}

// A run that asks for audio starts the audio stream to a socket of its
// own after the display stream, announces its format, emits its frames
// once video has started, reports to it with its own SSRCs, and stops
// both sessions in one request at the end.
func TestSourceAudio(t *testing.T) {
	shorten(t, 20*time.Millisecond, time.Hour, time.Hour, 2, time.Hour)
	f := newFakeDisplay(t)
	var p packets
	cancel, done := runSource(f.source(), capture.Options{Audio: true}, &p)
	vreq := waitStart(t, f)
	areq := waitAudioStart(t, f)
	if !areq.Audio || areq.ReceiverPort == vreq.ReceiverPort || areq.ReceiverIP != "127.0.0.1" || areq.SenderIP != "127.0.0.1" || areq.ClientSessionID == vreq.ClientSessionID {
		t.Fatalf("audio start %+v, video start %+v", areq, vreq)
	}
	f.sendIDR(t, vreq)
	waitFor(t, "the IDR", func() bool { return p.count(capture.Video) == 1 })
	go f.replayAudio(areq)
	want := len(audioPackets(t))
	waitFor(t, "every audio frame", func() bool { return p.count(capture.Audio) == want })

	// A receiver report for the audio stream, from its socket.
	f.mu.Lock()
	ours := f.audioSSRCs[0]
	f.mu.Unlock()
	deadline := time.Now().Add(time.Second)
	for {
		b, err := f.readRTCPFrom(time.Second)
		if err != nil || time.Now().After(deadline) {
			t.Fatalf("no audio report: %v", err)
		}
		if b[1] == rtcpRR && binary.BigEndian.Uint32(b[4:]) == ours {
			if binary.BigEndian.Uint32(b[8:]) != f.audioDevSSRC {
				t.Fatalf("audio report % x", b)
			}
			break
		}
	}
	cancel()
	if err := waitDone(t, done); err != nil {
		t.Fatal(err)
	}
	pk := p.all()
	if pk[0].Kind != capture.AudioConfig || pk[0].Audio == nil || string(pk[0].Audio.ASC) != string(eldASC) {
		t.Fatalf("first packet %+v", pk[0])
	}
	f.mu.Lock()
	stops := f.stops
	f.mu.Unlock()
	if len(stops) != 1 || len(stops[0]) != 2 || stops[0][0] != f.ssrcs[0] || stops[0][1] != ours {
		t.Fatalf("stops %v", stops)
	}
	c, err := net.ListenUDP("udp", f.to(areq))
	if err != nil {
		t.Fatalf("the audio socket is still bound: %v", err)
	}
	_ = c.Close()
}

// A run without audio asked starts no audio stream and announces none.
func TestSourceNoAudio(t *testing.T) {
	f := newFakeDisplay(t)
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	waitStart(t, f)
	cancel()
	_ = waitDone(t, done)
	if p.count(capture.AudioConfig) != 0 || len(f.audioStarts) != 0 {
		t.Fatalf("audio config %d, audio starts %d", p.count(capture.AudioConfig), len(f.audioStarts))
	}
}

// When the device refuses the audio stream, or answers a format we do not
// know (whose session is stopped), the run announces no audio and streams
// video.
func TestSourceAudioFails(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*fakeDisplay)
		stops int
	}{
		{"refused", func(f *fakeDisplay) { f.audioErr = errors.New("refused") }, 1},
		{"unknown mode", func(f *fakeDisplay) { f.audioMode = 5 }, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeDisplay(t)
			tc.setup(f)
			var p packets
			cancel, done := runSource(f.source(), capture.Options{Audio: true}, &p)
			req := waitStart(t, f)
			waitFor(t, "the audio config", func() bool { return p.count(capture.AudioConfig) == 1 })
			f.sendIDR(t, req)
			waitFor(t, "the IDR", func() bool { return p.count(capture.Video) == 1 })
			cancel()
			if err := waitDone(t, done); err != nil {
				t.Fatal(err)
			}
			if pk := p.all(); pk[0].Kind != capture.AudioConfig || pk[0].Audio != nil {
				t.Fatalf("first packet %+v", pk[0])
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.stops) != tc.stops || len(f.stops[len(f.stops)-1]) != 1 {
				t.Fatalf("stops %v", f.stops)
			}
		})
	}
}

// The replayed display and audio recordings mux into an MP4 whose audio
// track ffprobe decodes as stereo 48 kHz AAC.
func TestAudioRecordingMuxes(t *testing.T) {
	probetest.Binary(t)
	f := newFakeDisplay(t)
	f.turn = &fakeTurn{w: 1179, h: 2556} // P27's panel: the SPS is cropped to it
	var p packets
	cancel, done := runSource(f.source(), capture.Options{Audio: true}, &p)
	vreq := waitStart(t, f)
	areq := waitAudioStart(t, f)
	f.replay(vreq, readRecording(t, "video.rtp"))
	waitFor(t, "video", func() bool { return p.count(capture.Video) > 0 })
	f.replayAudio(areq)
	want := len(audioPackets(t))
	waitFor(t, "every audio frame", func() bool { return p.count(capture.Audio) == want })
	cancel()
	if err := waitDone(t, done); err != nil {
		t.Fatal(err)
	}

	m := capture.NewMux(capture.Options{FPS: 15, Audio: true})
	var file []byte
	for _, x := range p.all() {
		chunks, err := m.Push(x)
		if err != nil {
			t.Fatal(err)
		}
		for _, c := range chunks {
			file = append(file, c.Data...)
		}
	}
	if !m.HasAudio() || m.Codecs() == "" {
		t.Fatalf("mux audio %v codecs %q", m.HasAudio(), m.Codecs())
	}
	path := filepath.Join(t.TempDir(), "av.mp4")
	if err := os.WriteFile(path, file, 0o644); err != nil {
		t.Fatal(err)
	}
	r := probetest.Probe(t, path)
	s, ok := r.Find("aac")
	if !ok || s.SampleRate != "48000" || s.Channels != 2 || s.FrameCount() != want {
		t.Fatalf("audio stream %+v (want %d frames) in %+v", s, want, r)
	}
	// The cropped SPS decodes: every frame, at the panel's even size.
	v, ok := r.Find("h264")
	if frames := p.count(capture.Video); !ok || v.Width != 1178 || v.Height != 2556 || v.FrameCount() != frames {
		t.Fatalf("video stream %+v (want 1178x2556, %d frames)", v, frames)
	}
}
