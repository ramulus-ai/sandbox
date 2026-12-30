// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"io"
	"sync"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

type ptyBackend interface {
	OpenPTY(context.Context, string, int, int) (runner.PTY, error)
}

type ptySize struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

type ptyCommand struct {
	ctx  context.Context
	data []byte
	size ptySize
}

// One shell per job. The reader never waits for a browser or the metadata
// lock. A single consumer serializes input and resizes across attachments.
type jobPTY struct {
	ready    chan struct{}
	started  bool // published by closing ready
	commands chan ptyCommand
	changed  chan struct{}

	mu     sync.Mutex
	ring   []byte
	cursor uint64
	closed bool
}

func newJobPTY(limit int) *jobPTY {
	return &jobPTY{
		ready: make(chan struct{}), changed: make(chan struct{}, 1),
		commands: make(chan ptyCommand, 8), ring: make([]byte, min(limit, 1<<20)),
	}
}

func (t *jobPTY) run(ctx context.Context, backend ptyBackend, id string, size ptySize) {
	conn, err := backend.OpenPTY(ctx, id, size.Cols, size.Rows)
	t.mu.Lock()
	t.started, t.closed = err == nil, err != nil
	t.mu.Unlock()
	close(t.ready)
	if err != nil {
		return
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer cancel()
		io.Copy(t, conn)
	}()
	// Interrupt a blocked reader or writer even when the guest never drains
	// stdin. An ambiguous write ends this PTY. Never retry terminal input.
	disconnected := make(chan struct{})
	context.AfterFunc(ctx, func() {
		conn.Close()
		close(disconnected)
	})
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
		case cmd := <-t.commands:
			if cmd.ctx.Err() != nil || ctx.Err() != nil {
				continue
			}
			timer := time.AfterFunc(3*time.Second, cancel)
			if cmd.data != nil {
				n, err := conn.Write(cmd.data)
				if err != nil || n != len(cmd.data) {
					cancel()
				}
			} else if err := conn.Resize(ctx, cmd.size.Cols, cmd.size.Rows); err != nil {
				cancel()
			}
			timer.Stop()
		}
	}
	<-disconnected
	<-done
	t.mu.Lock()
	t.closed = true
	t.mu.Unlock()
	t.notify()
}

func (t *jobPTY) notify() {
	select {
	case t.changed <- struct{}{}:
	default:
	}
}

func (t *jobPTY) Write(data []byte) (int, error) {
	t.mu.Lock()
	n := len(data)
	t.cursor += uint64(n)
	data = data[max(0, n-len(t.ring)):]
	start := (t.cursor - uint64(len(data))) % uint64(len(t.ring))
	copied := copy(t.ring[start:], data)
	copy(t.ring, data[copied:])
	t.mu.Unlock()
	t.notify()
	return n, nil
}

// Copy only one bounded frame. Advance by bytes actually returned, even if
// a UTF-8 character straddles the end of the frame or ring.
func (t *jobPTY) read(cursor uint64) (data []byte, next uint64, gap, closed bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if cursor >= t.cursor {
		return nil, t.cursor, false, t.closed
	}
	size := uint64(len(t.ring))
	if t.cursor-cursor > size {
		cursor, gap = t.cursor-size, true
	}
	data = make([]byte, min(t.cursor-cursor, 16<<10))
	n := copy(data, t.ring[cursor%size:])
	copy(data[n:], t.ring)
	return data, cursor + uint64(len(data)), gap, false
}
