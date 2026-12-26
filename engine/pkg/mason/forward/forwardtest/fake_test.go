package forwardtest

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
)

func status(t *testing.T, method, url, key, lease string) int {
	t.Helper()
	req, _ := http.NewRequest(method, url, nil)
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set(daemon.HeaderLease, lease)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	return res.StatusCode
}

// The fake refuses what a master and node refuse: a wrong key, an
// unknown forward, and a stream whose header it cannot take.
func TestNodeRefusals(t *testing.T) {
	n := New()
	defer n.Close()
	n.Lease("L1", "d1")
	base := n.URL + "/api/v2/test-devices/devices/d1/forwards"
	if s := status(t, http.MethodGet, base, "wrong", "L1"); s != http.StatusUnauthorized {
		t.Errorf("wrong key: %d", s)
	}
	if s := status(t, http.MethodGet, n.URL+"/api/v2/test-devices/forwards/session", "wrong", ""); s != http.StatusUnauthorized {
		t.Errorf("session with a wrong key: %d", s)
	}
	if s := status(t, http.MethodDelete, base+"/nope", Key, "L1"); s != daemon.CodeDeviceNotFound.HTTPStatus() {
		t.Errorf("unknown forward: %d", s)
	}
	if _, err := n.Connect("nope", "x"); err == nil {
		t.Error("connected to no forward")
	}
	// Streams the node closes at once: a header it cannot read, and one
	// naming a forward it does not hold.
	ws, _, err := websocket.Dial(t.Context(), strings.Replace(n.URL, "http", "ws", 1)+"/api/v2/test-devices/forwards/session",
		&websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + Key}}})
	if err != nil {
		t.Fatal(err)
	}
	conn := websocket.NetConn(t.Context(), ws, websocket.MessageBinary)
	sess, err := wire.Client(conn)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()
	for _, line := range []string{"not json\n", `{"forward":"nope","device":"d1","lease":"L1"}` + "\n"} {
		st, err := sess.OpenStream()
		if err != nil {
			t.Fatal(err)
		}
		_, _ = st.Write([]byte(line))
		_ = st.SetReadDeadline(time.Now().Add(5 * time.Second))
		if _, err := st.Read(make([]byte, 1)); err == nil {
			t.Errorf("%q: the stream stayed open", line)
		}
	}
	if len(n.Headers) != 1 || n.Headers[0].Forward != "nope" {
		t.Errorf("headers %+v", n.Headers)
	}
}
