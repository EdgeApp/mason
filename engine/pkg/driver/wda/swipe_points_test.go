package wda

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// swipePayload reads a swipe's W3C actions body (one touch pointer: move,
// down, move, optional pause, up) back into the start and end points and the
// move's duration in seconds, the fields the swipe tests check.
func swipePayload(t *testing.T, body []byte) map[string]interface{} {
	t.Helper()
	var req struct {
		Actions []struct {
			Actions []struct {
				Type     string  `json:"type"`
				Duration float64 `json:"duration"`
				X        float64 `json:"x"`
				Y        float64 `json:"y"`
			} `json:"actions"`
		} `json:"actions"`
	}
	if err := json.Unmarshal(body, &req); err != nil || len(req.Actions) != 1 {
		t.Fatalf("swipe body %s: want one pointer's actions (%v)", body, err)
	}
	var moves []int
	a := req.Actions[0].Actions
	for i, x := range a {
		if x.Type == "pointerMove" {
			moves = append(moves, i)
		}
	}
	if len(moves) != 2 {
		t.Fatalf("swipe body %s: want two pointerMoves", body)
	}
	from, to := a[moves[0]], a[moves[1]]
	return map[string]interface{}{
		"fromX": from.X, "fromY": from.Y, "toX": to.X, "toY": to.Y,
		"duration": to.Duration / 1000,
	}
}

// swipeRecorder serves a 390x844 WDA window and records the last swipe.
func swipeRecorder(t *testing.T) (*httptest.Server, *[4]float64) {
	t.Helper()
	var got [4]float64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "/window/size") {
			jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"width": 390.0, "height": 844.0}})
			return
		}
		if strings.HasSuffix(r.URL.Path, "/actions") {
			body, _ := io.ReadAll(r.Body)
			p := swipePayload(t, body)
			got = [4]float64{p["fromX"].(float64), p["fromY"].(float64), p["toX"].(float64), p["toY"].(float64)}
		}
		jsonResponse(w, map[string]interface{}{"status": 0})
	}))
	t.Cleanup(server.Close)
	return server, &got
}

func TestSwipeStartEndPointsAndPercent(t *testing.T) {
	tests := []struct {
		name       string
		start, end string
		want       [4]float64
	}{
		{"points on a 390x844 screen", "290,713", "290,300", [4]float64{290, 713, 290, 300}},
		{"percent", "50%, 80%", "50%, 20%", [4]float64{195, 675, 195, 168}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server, got := swipeRecorder(t)
			d := createTestDriver(server)
			if r := d.swipe(&flow.SwipeStep{Start: tt.start, End: tt.end}); !r.Success {
				t.Fatalf("swipe failed: %s", r.Message)
			}
			if *got != tt.want {
				t.Errorf("swiped %v, want %v", *got, tt.want)
			}
		})
	}
}

func TestSwipeStartEndRejectsMixedAndOffScreen(t *testing.T) {
	for _, step := range []flow.SwipeStep{
		{Start: "50%, 713", End: "290, 300"},
		{Start: "290, 713", End: "290, 900"},
		{Start: "290, 713"},
	} {
		server, got := swipeRecorder(t)
		d := createTestDriver(server)
		r := d.swipe(&step)
		if r.Success {
			t.Errorf("swipe %+v succeeded, want an error", step)
		}
		if *got != ([4]float64{}) {
			t.Errorf("swipe %+v dragged %v despite the error", step, *got)
		}
	}
}

func TestTVSwipeRejectsPoints(t *testing.T) {
	_, err := tvSwipeCoordinates(&flow.SwipeStep{Start: "290,713", End: "290,300"})
	if err == nil || !strings.Contains(err.Error(), "touchpad percentages") {
		t.Errorf("TV swipe with points error = %v, want touchpad percentages error", err)
	}
	p, err := tvSwipeCoordinates(&flow.SwipeStep{Start: "50%, 80%", End: "50%, 20%"})
	if err != nil || p != [4]float64{.5, .8, .5, .2} {
		t.Errorf("TV percent swipe = %v, %v", p, err)
	}
}
