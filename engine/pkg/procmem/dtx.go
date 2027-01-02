package procmem

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	dtx "github.com/danielpaulus/go-ios/ios/dtx_codec"
	"github.com/danielpaulus/go-ios/ios/nskeyedarchiver"
	"howett.net/plist"
)

// DTX is the protocol of the device's instruments service: numbered
// messages on numbered channels, each a payload with arguments, both
// NSKeyedArchiver archives. go-ios writes them. Its reader refuses
// dictionaries with number keys, which the process table is, so this file
// reads them.
const (
	dtxMagic     = 0x1F3D5B79
	dtxHeaderLen = 32
	// dtxMaxMessage bounds a message: a full process table is about 86 KB.
	dtxMaxMessage = 32 << 20
	dtxWriteTime  = 5 * time.Second

	dtxErrorReply = 4 // a payload header's type for an NSError
)

// dtxMessage is a message from the device.
type dtxMessage struct {
	id      uint32
	reply   bool
	channel int32 // the negative of the code the channel was asked for with
	kind    uint32
	payload any
}

// dtxKey tells messages apart: each side numbers its own, and a reply has
// the id of its request.
type dtxKey struct {
	id, conversation uint32
	channel          int32
}

// dtxConn is a connection to dtservicehub. read belongs to one goroutine;
// the rest is safe for concurrent use.
type dtxConn struct {
	conn  net.Conn
	frags map[dtxKey][]byte // messages that come in several parts

	mu      sync.Mutex
	nextID  int
	waiting map[uint32]chan dtxMessage
	ended   error
}

func newDTX(c net.Conn) *dtxConn {
	return &dtxConn{conn: c, frags: map[dtxKey][]byte{}, waiting: map[uint32]chan dtxMessage{}}
}

// serve reads until the connection ends, hands replies to their callers
// and everything else to handle.
func (c *dtxConn) serve(handle func(dtxMessage)) error {
	for {
		m, err := c.read()
		if err != nil {
			_ = c.conn.Close()
			c.mu.Lock()
			c.ended = err
			for id, ch := range c.waiting {
				close(ch)
				delete(c.waiting, id)
			}
			c.mu.Unlock()
			return err
		}
		if !m.reply {
			handle(m)
			continue
		}
		c.mu.Lock()
		ch := c.waiting[m.id]
		delete(c.waiting, m.id)
		c.mu.Unlock()
		if ch != nil {
			ch <- m
		}
	}
}

// read returns the next message and acknowledges it when it asks for that.
func (c *dtxConn) read() (dtxMessage, error) {
	le := binary.LittleEndian
	for {
		var h [dtxHeaderLen]byte
		if _, err := io.ReadFull(c.conn, h[:]); err != nil {
			return dtxMessage{}, err
		}
		if le.Uint32(h[0:]) != dtxMagic || le.Uint32(h[4:]) != dtxHeaderLen {
			return dtxMessage{}, fmt.Errorf("not a DTX message: % x", h[:8])
		}
		part, parts, size := le.Uint16(h[8:]), le.Uint16(h[10:]), le.Uint32(h[12:])
		id, conversation, channel := le.Uint32(h[16:]), le.Uint32(h[20:]), int32(le.Uint32(h[24:]))
		key := dtxKey{id, conversation, channel}
		if size > dtxMaxMessage {
			return dtxMessage{}, fmt.Errorf("a DTX message of %d bytes", size)
		}
		if parts > 1 && part == 0 { // the first part is a header that announces the others
			c.frags[key] = nil
			continue
		}
		body := make([]byte, size)
		if _, err := io.ReadFull(c.conn, body); err != nil {
			return dtxMessage{}, err
		}
		if parts > 1 {
			body = append(c.frags[key], body...)
			if len(body) > dtxMaxMessage {
				return dtxMessage{}, fmt.Errorf("a DTX message of over %d bytes", dtxMaxMessage)
			}
			if part < parts-1 {
				c.frags[key] = body
				continue
			}
			delete(c.frags, key)
		}
		if le.Uint32(h[28:]) == 1 {
			ack := dtx.BuildAckMessage(dtx.Message{Identifier: int(id), ConversationIndex: int(conversation), ChannelCode: int(channel)})
			if err := c.write(ack); err != nil {
				return dtxMessage{}, err
			}
		}
		m := dtxMessage{id: id, reply: conversation > 0, channel: channel}
		if len(body) == 0 {
			return m, nil
		}
		if len(body) < 16 {
			return dtxMessage{}, errors.New("a short DTX payload header")
		}
		m.kind = le.Uint32(body)
		args := uint64(le.Uint32(body[4:]))
		if args > uint64(len(body)-16) {
			return dtxMessage{}, errors.New("DTX arguments longer than their message")
		}
		if payload := body[16+args:]; bytes.HasPrefix(payload, []byte("bplist")) {
			v, err := unarchive(payload)
			if err != nil {
				return dtxMessage{}, err
			}
			m.payload = v
		}
		return m, nil
	}
}

func (c *dtxConn) write(b []byte) error {
	_ = c.conn.SetWriteDeadline(time.Now().Add(dtxWriteTime))
	_, err := c.conn.Write(b) // one Write per message, which net.Conn keeps whole
	return err
}

// send calls selector on a channel and expects no answer.
func (c *dtxConn) send(channel int, selector string, args ...any) error {
	_, err := c.invoke(channel, false, selector, args)
	return err
}

// call calls selector on a channel and returns its answer.
func (c *dtxConn) call(ctx context.Context, channel int, selector string, args ...any) (any, error) {
	ch, err := c.invoke(channel, true, selector, args)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", selector, err)
	}
	select {
	case m, ok := <-ch:
		if !ok {
			c.mu.Lock()
			defer c.mu.Unlock()
			return nil, fmt.Errorf("%s: %w", selector, c.ended)
		}
		if m.kind == dtxErrorReply {
			return nil, fmt.Errorf("%s: the device answered %v", selector, m.payload)
		}
		return m.payload, nil
	case <-ctx.Done():
		return nil, fmt.Errorf("%s: no answer: %w", selector, ctx.Err())
	}
}

// openChannel opens the named service as channel code.
func (c *dtxConn) openChannel(ctx context.Context, code int32, name string) error {
	_, err := c.call(ctx, 0, "_requestChannelWithCode:identifier:", code, name)
	return err
}

// invoke sends a call. An int32 argument goes as one, the rest archived.
func (c *dtxConn) invoke(channel int, reply bool, selector string, args []any) (<-chan dtxMessage, error) {
	payload, err := nskeyedarchiver.ArchiveBin(selector)
	if err != nil {
		return nil, err
	}
	aux := dtx.NewPrimitiveDictionary()
	for _, a := range args {
		if n, ok := a.(int32); ok {
			aux.AddInt32(int(n))
			continue
		}
		b, err := nskeyedarchiver.ArchiveBin(a)
		if err != nil {
			return nil, err
		}
		aux.AddBytes(b)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ended != nil {
		return nil, c.ended
	}
	c.nextID++
	b, err := dtx.Encode(c.nextID, 0, channel, reply, dtx.Methodinvocation, payload, aux)
	if err != nil {
		return nil, err
	}
	var ch chan dtxMessage
	if reply {
		ch = make(chan dtxMessage, 1)
		c.waiting[uint32(c.nextID)] = ch
	}
	return ch, c.write(b)
}

// unarchive reads an NSKeyedArchiver archive: dictionaries as maps by the
// keys' text, arrays and sets as slices, other objects as maps of their
// fields with the class under "$class".
func unarchive(b []byte) (any, error) {
	var root struct {
		Objects []any          `plist:"$objects"`
		Top     map[string]any `plist:"$top"`
	}
	if _, err := plist.Unmarshal(b, &root); err != nil {
		return nil, fmt.Errorf("keyed archive: %w", err)
	}
	u := unarchiver{objects: root.Objects}
	v := u.value(root.Top["root"], 0)
	return v, u.err
}

type unarchiver struct {
	objects []any
	err     error
}

// maxDepth ends an archive that refers to itself.
const maxDepth = 32

func (u *unarchiver) value(v any, depth int) any {
	uid, ok := v.(plist.UID)
	if !ok || u.err != nil {
		return v
	}
	if uint64(uid) >= uint64(len(u.objects)) || depth > maxDepth {
		u.err = errors.New("keyed archive: a bad reference")
		return nil
	}
	o, ok := u.objects[uid].(map[string]any)
	if !ok {
		if u.objects[uid] == "$null" {
			return nil
		}
		return u.objects[uid]
	}
	values, isList := o["NS.objects"].([]any)
	if keys, isMap := o["NS.keys"].([]any); isMap {
		if len(keys) != len(values) {
			u.err = errors.New("keyed archive: keys without values")
			return nil
		}
		m := make(map[string]any, len(keys))
		for i, k := range keys {
			m[fmt.Sprint(u.value(k, depth+1))] = u.value(values[i], depth+1)
		}
		return m
	}
	if isList {
		l := make([]any, len(values))
		for i, x := range values {
			l[i] = u.value(x, depth+1)
		}
		return l
	}
	if s, ok := o["NS.string"].(string); ok {
		return s
	}
	m := map[string]any{}
	for k, x := range o {
		if k != "$class" {
			m[k] = u.value(x, depth+1)
		} else if class, ok := u.value(x, depth+1).(map[string]any); ok {
			m["$class"] = class["$classname"]
		}
	}
	return m
}
