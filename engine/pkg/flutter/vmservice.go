package flutter

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const dialTimeout = 10 * time.Second

// requestTimeout ends a request without an answer. A variable for the tests.
var requestTimeout = 15 * time.Second

// VMServiceClient communicates with the Flutter VM Service over WebSocket JSON-RPC 2.0.
//
// maestro-d: one goroutine reads every answer and hands it to the request that waits for
// it, so that a request can be given up without the connection: cancelling a
// read closes a WebSocket.
type VMServiceClient struct {
	conn      *websocket.Conn
	isolateID string
	ctx       context.Context // ends with Close
	cancel    context.CancelFunc

	// turn holds a token while a request is unanswered, also one that was
	// given up: the app builds its answer all the same, megabytes of it, so
	// the next request waits for its end.
	turn chan struct{}

	mu     sync.Mutex
	nextID int
	asked  string               // id of the unanswered request
	answer chan jsonRPCResponse // where its answer goes

	removeForward func() error // ends the port forward under the connection; nil without one

	readDone chan struct{} // closed when the reader has ended
	readErr  error         // why, set before readDone is closed
}

type jsonRPCRequest struct {
	JSONRPC string      `json:"jsonrpc"`
	ID      string      `json:"id"`
	Method  string      `json:"method"`
	Params  interface{} `json:"params,omitempty"`
}

type jsonRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      string          `json:"id"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *jsonRPCError   `json:"error,omitempty"`
}

type jsonRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// Connect dials the Flutter VM Service WebSocket and discovers the Flutter
// isolate. ctx bounds the connecting alone.
func Connect(ctx context.Context, wsURL string) (*VMServiceClient, error) {
	return connect(ctx, wsURL, nil)
}

// ConnectUnix dials the Flutter VM Service over a Unix socket.
// Used with adb forward localfilesystem:<socketPath> tcp:<port>.
func ConnectUnix(ctx context.Context, socketPath, token string) (*VMServiceClient, error) {
	// Host is ignored — transport always dials the Unix socket
	return connect(ctx, fmt.Sprintf("ws://localhost/%s/ws", token), &websocket.DialOptions{
		HTTPClient: &http.Client{
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
				},
			},
		},
	})
}

func connect(ctx context.Context, wsURL string, opts *websocket.DialOptions) (*VMServiceClient, error) {
	dialCtx, dialCancel := context.WithTimeout(ctx, dialTimeout)
	defer dialCancel()

	conn, _, err := websocket.Dial(dialCtx, wsURL, opts)
	if err != nil {
		return nil, fmt.Errorf("dial VM service: %w", err)
	}

	c := newClient(conn)

	// Find the Flutter isolate
	if err := c.findFlutterIsolate(ctx); err != nil {
		_ = c.Close()
		return nil, fmt.Errorf("find flutter isolate: %w", err)
	}

	return c, nil
}

// newClient returns a client that reads from conn until it is closed.
func newClient(conn *websocket.Conn) *VMServiceClient {
	// Increase read limit for large semantics trees
	conn.SetReadLimit(16 * 1024 * 1024) // 16 MB

	c := &VMServiceClient{
		conn:     conn,
		turn:     make(chan struct{}, 1),
		readDone: make(chan struct{}),
	}
	c.ctx, c.cancel = context.WithCancel(context.Background())
	go c.readLoop()
	return c
}

// Close closes the WebSocket connection, waits for the reader to end and
// removes the port forward.
// Safe to call on nil receiver.
func (c *VMServiceClient) Close() error {
	if c == nil {
		return nil
	}
	c.cancel() // ends the reader's read, which closes the connection
	<-c.readDone
	_ = c.conn.CloseNow() // closed already, by the read
	if c.removeForward == nil {
		return nil
	}
	remove := c.removeForward
	c.removeForward = nil
	return remove()
}

// readLoop hands the answer to the request that waits for it, or drops it when
// the request was given up, and lets the next request go. Events are dropped.
func (c *VMServiceClient) readLoop() {
	defer close(c.readDone)
	for {
		_, data, err := c.conn.Read(c.ctx)
		if err != nil {
			c.readErr = err
			return
		}
		var resp jsonRPCResponse
		if err := json.Unmarshal(data, &resp); err != nil {
			continue // Skip non-JSON messages
		}
		c.mu.Lock()
		answered := c.asked != "" && resp.ID == c.asked
		if answered {
			c.asked = ""
			c.answer <- resp // buffered
		}
		c.mu.Unlock()
		if answered {
			<-c.turn
		}
	}
}

// GetSemanticsTree calls debugDumpSemanticsTreeInTraversalOrder and returns the text dump.
func (c *VMServiceClient) GetSemanticsTree(ctx context.Context) (string, error) {
	result, err := c.call(ctx, "ext.flutter.debugDumpSemanticsTreeInTraversalOrder", map[string]string{
		"isolateId": c.isolateID,
	})
	if err != nil {
		return "", err
	}

	var data struct {
		Data string `json:"data"`
	}
	if err := json.Unmarshal(result, &data); err != nil {
		return "", fmt.Errorf("parse semantics result: %w", err)
	}
	return data.Data, nil
}

// GetWidgetTree calls debugDumpApp and returns the widget tree text dump.
func (c *VMServiceClient) GetWidgetTree(ctx context.Context) (string, error) {
	result, err := c.call(ctx, "ext.flutter.debugDumpApp", map[string]string{
		"isolateId": c.isolateID,
	})
	if err != nil {
		return "", err
	}

	var data struct {
		Data string `json:"data"`
	}
	if err := json.Unmarshal(result, &data); err != nil {
		return "", fmt.Errorf("parse widget tree result: %w", err)
	}
	return data.Data, nil
}

// findFlutterIsolate discovers the isolate that has Flutter extensions.
func (c *VMServiceClient) findFlutterIsolate(ctx context.Context) error {
	// Call getVM to get list of isolates
	vmResult, err := c.call(ctx, "getVM", nil)
	if err != nil {
		return fmt.Errorf("getVM: %w", err)
	}

	var vm struct {
		Isolates []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"isolates"`
	}
	if err := json.Unmarshal(vmResult, &vm); err != nil {
		return fmt.Errorf("parse VM result: %w", err)
	}

	// Check each isolate for Flutter extensions
	for _, iso := range vm.Isolates {
		isoResult, err := c.call(ctx, "getIsolate", map[string]string{
			"isolateId": iso.ID,
		})
		if err != nil {
			continue
		}

		var isolate struct {
			ExtensionRPCs []string `json:"extensionRPCs"`
		}
		if err := json.Unmarshal(isoResult, &isolate); err != nil {
			continue
		}

		for _, ext := range isolate.ExtensionRPCs {
			if ext == "ext.flutter.debugDumpSemanticsTreeInTraversalOrder" {
				c.isolateID = iso.ID
				return nil
			}
		}
	}

	return fmt.Errorf("no Flutter isolate found")
}

// call sends a JSON-RPC 2.0 request and returns the result. When ctx ends it
// returns without the answer; the connection stays. requestTimeout counts the
// wait for an earlier request's answer too.
func (c *VMServiceClient) call(ctx context.Context, method string, params interface{}) (json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	timeout := time.NewTimer(requestTimeout)
	defer timeout.Stop()
	noAnswer := fmt.Errorf("read response: no answer to %s in %v", method, requestTimeout)
	select {
	case c.turn <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timeout.C:
		return nil, noAnswer
	case <-c.readDone:
		return nil, fmt.Errorf("read response: %w", c.readErr)
	}
	answer := make(chan jsonRPCResponse, 1)
	c.mu.Lock()
	c.nextID++
	id := strconv.Itoa(c.nextID)
	c.asked, c.answer = id, answer
	c.mu.Unlock()

	data, err := json.Marshal(jsonRPCRequest{JSONRPC: "2.0", ID: id, Method: method, Params: params})
	if err != nil {
		return nil, fmt.Errorf("marshal request: %w", err)
	}

	// Not ctx: a write that is cancelled closes the connection. One that fails
	// closes it too, so nobody waits for the turn it keeps.
	writeCtx, cancel := context.WithTimeout(c.ctx, requestTimeout)
	defer cancel()
	if err := c.conn.Write(writeCtx, websocket.MessageText, data); err != nil {
		return nil, fmt.Errorf("write request: %w", err)
	}

	select {
	case resp := <-answer:
		if resp.Error == nil {
			return resp.Result, nil
		}
		if len(resp.Error.Data) > 0 {
			return nil, fmt.Errorf("RPC error %d: %s (data: %s)", resp.Error.Code, resp.Error.Message, string(resp.Error.Data))
		}
		return nil, fmt.Errorf("RPC error %d: %s", resp.Error.Code, resp.Error.Message)
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timeout.C:
		return nil, noAnswer
	case <-c.readDone:
		return nil, fmt.Errorf("read response: %w", c.readErr)
	}
}
