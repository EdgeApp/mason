package probetest_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/capture/fake"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/internal/probetest"
)

func TestProbe(t *testing.T) {
	p := filepath.Join(t.TempDir(), "clip.h264")
	if err := os.WriteFile(p, fake.RotatedClip(), 0o644); err != nil {
		t.Fatal(err)
	}
	r := probetest.Probe(t, p)
	s, ok := r.Find("h264")
	if !ok || s.Width != 360 || s.Height != 640 || s.FrameCount() != 15 {
		t.Errorf("streams = %+v", r.Streams)
	}
	if _, ok := r.Find("aac"); ok {
		t.Error("found aac in a video clip")
	}
	if r.Duration() != 0 { // a raw H.264 stream has no container duration
		t.Errorf("duration %q", r.Format.Duration)
	}
	if rot, ok := s.Rotation(); ok || rot != 0 {
		t.Errorf("a raw stream has a display matrix: %v", rot)
	}
}

// Rotation is the first side data that carries one, as ffprobe's JSON has
// it.
func TestStreamRotation(t *testing.T) {
	var r probetest.Result
	if err := json.Unmarshal([]byte(`{"streams":[{"codec_name":"h264","side_data_list":[{"side_data_type":"Other"},{"rotation":-90}]}]}`), &r); err != nil {
		t.Fatal(err)
	}
	if rot, ok := r.Streams[0].Rotation(); !ok || rot != -90 {
		t.Fatalf("rotation %v %v", rot, ok)
	}
}
