// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

type ptyTicket struct {
	grant
	size ptySize
}

type ptySession struct {
	principal
	sid, origin, control string
	ctx                  context.Context
	cancel               context.CancelFunc
	seq                  uint64
	term                 *jobPTY
}

var (
	ptyBusy    = fail(409, "pty_busy", "Another client is attached to the terminal")
	ptyExpired = fail(410, "pty_expired", "Open a new terminal connection")
	ptyFull    = fail(429, "pty_backpressure", "Wait for the terminal to read its input")
)

func (s *Server) issuePTY(q request) reply {
	job, problem := s.attachment(q.principal, q.target)
	if job == nil {
		return problem
	}
	var size ptySize
	if !decode(q.body, &size) || !runner.ValidSize(size.Cols, size.Rows) {
		return invalid
	}
	if job.owner != nil {
		return ptyBusy
	}
	if job.tickets == nil {
		job.tickets = make(map[string]*ptyTicket)
	}
	for sid, ticket := range job.tickets {
		if !now().Before(ticket.expires) {
			delete(job.tickets, sid)
		}
	}
	if len(job.tickets) >= 4 {
		return fail(429, "pty_limit", "Wait for unused attachment tickets to expire")
	}
	g, token := s.newGrant(q, job, 30*time.Second)
	sid := id("pty")
	job.tickets[sid] = &ptyTicket{g, size}
	return created(map[string]any{"sessionId": sid, "ticket": token, "expiresAt": g.expires})
}

type ptyExchange struct {
	Ticket string `json:"ticket"`
	Cursor uint64 `json:"cursor"`
}

func (s *Server) attachPTY(r *http.Request, req ptyExchange) (*ptySession, string, reply) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.auth(r)
	if !ok {
		return nil, "", unauthorized
	}
	key, sid := r.PathValue("id"), r.PathValue("session")
	job, problem := s.attachment(p, key)
	if job == nil {
		return nil, "", problem
	}
	ticket := job.tickets[sid]
	if ticket == nil || ticket.principal != p || ticket.origin != r.Header.Get("Origin") ||
		!now().Before(ticket.expires) || !matches(ticket.digest, req.Ticket) {
		return nil, "", ptyExpired
	}
	delete(job.tickets, sid)
	if job.owner != nil {
		return nil, "", ptyBusy
	}
	var closed bool
	var end uint64
	if job.pty != nil {
		job.pty.mu.Lock()
		end, closed = job.pty.cursor, job.pty.closed
		job.pty.mu.Unlock()
	}
	if req.Cursor > end {
		return nil, "", invalid
	}
	if r.Context().Err() != nil {
		return nil, "", ptyExpired
	}
	var ctx context.Context
	var cancel context.CancelFunc
	if p.admin() {
		ctx, cancel = context.WithCancel(job.ctx)
	} else {
		ctx, cancel = context.WithDeadline(job.ctx, s.db.Credentials[p.id].ExpiresAt)
	}
	if job.pty == nil {
		job.pty = newJobPTY(s.cfg.Limits.OutputBytes)
		s.wg.Add(1)
		go func(t *jobPTY) {
			defer s.wg.Done()
			t.run(job.ctx, s.backend.(ptyBackend), key, ticket.size)
		}(job.pty)
	} else if !closed {
		select {
		case job.pty.commands <- ptyCommand{ctx: ctx, size: ticket.size}:
		default:
			cancel()
			return nil, "", ptyFull
		}
	}
	control := random(32)
	job.owner = &ptySession{principal: p, sid: sid, origin: ticket.origin, control: hash([]byte(control)), ctx: ctx, cancel: cancel, term: job.pty}
	return job.owner, control, reply{}
}

func (s *Server) streamPTY(w http.ResponseWriter, r *http.Request) {
	var req ptyExchange
	if !readFrame(w, r, &req) {
		invalid.write(w)
		return
	}
	owner, control, problem := s.attachPTY(r, req)
	if owner == nil {
		problem.write(w)
		return
	}
	stop := context.AfterFunc(r.Context(), owner.cancel)
	defer func() {
		stop()
		owner.cancel()
		s.mu.Lock()
		defer s.mu.Unlock()
		if job := s.jobs[r.PathValue("id")]; job != nil && job.owner == owner {
			job.owner = nil
		}
	}()
	t := owner.term
	select {
	case <-owner.ctx.Done():
		ptyExpired.write(w)
		return
	case <-t.ready:
		if !t.started {
			fail(503, "pty_unavailable", "Could not start the guest terminal").write(w)
			return
		}
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("X-Accel-Buffering", "no")
	rc := http.NewResponseController(w)
	encoder := json.NewEncoder(w)
	send := func(frame any) bool {
		if owner.ctx.Err() != nil || r.Context().Err() != nil {
			return false
		}
		// Limit blocked writes so that a stalled browser cannot retain a
		// writer lease. No network I/O under either lock.
		rc.SetWriteDeadline(time.Now().Add(3 * time.Second))
		ok := encoder.Encode(frame) == nil && rc.Flush() == nil
		rc.SetWriteDeadline(time.Time{})
		return ok
	}
	cursor := req.Cursor
	if !send(map[string]any{"type": "ready", "control": control, "cursor": cursor}) {
		return
	}
	beat := time.NewTicker(10 * time.Second)
	defer beat.Stop()
	until := now().Add(10 * time.Minute)
	for owner.ctx.Err() == nil {
		data, next, gap, closed := t.read(cursor)
		if (gap && cursor != req.Cursor) || now().After(until) {
			send(map[string]any{"type": "closed", "reason": "resync", "cursor": cursor})
			return
		}
		if len(data) != 0 {
			if !send(map[string]any{"type": "data", "data": data, "cursor": next, "truncated": gap}) {
				return
			}
			cursor = next
			continue
		}
		if closed {
			send(map[string]any{"type": "closed", "reason": "exit", "cursor": cursor})
			return
		}
		select {
		case <-owner.ctx.Done():
			return
		case <-beat.C:
			if !send(map[string]any{"type": "heartbeat", "cursor": cursor}) {
				return
			}
		case <-t.changed:
		}
	}
}

func (s *Server) controlPTY(w http.ResponseWriter, r *http.Request) reply {
	var req struct {
		Control string `json:"control"`
		Seq     uint64 `json:"seq"`
		Type    string `json:"type"`
		Data    string `json:"data"`
		ptySize
	}
	if !readFrame(w, r, &req) {
		return invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.auth(r)
	if !ok {
		return unauthorized
	}
	job, problem := s.attachment(p, r.PathValue("id"))
	if job == nil {
		return problem
	}
	owner := job.owner
	if owner == nil || owner.ctx.Err() != nil || owner.principal != p || owner.sid != r.PathValue("session") ||
		owner.origin != r.Header.Get("Origin") || !matches(owner.control, req.Control) {
		return ptyExpired
	}
	if req.Seq != owner.seq+1 {
		return fail(409, "pty_sequence", "Out-of-order terminal control")
	}
	cmd := ptyCommand{ctx: owner.ctx}
	switch req.Type {
	case "input":
		data, err := base64.StdEncoding.Strict().DecodeString(req.Data)
		if err != nil || len(data) == 0 || len(data) > 4096 || req.ptySize != (ptySize{}) {
			return invalid
		}
		cmd.data = data
	case "resize":
		if !runner.ValidSize(req.Cols, req.Rows) || req.Data != "" {
			return invalid
		}
		cmd.size = req.ptySize
	case "detach":
		if req.Data != "" || req.ptySize != (ptySize{}) {
			return invalid
		}
		owner.cancel()
	default:
		return invalid
	}
	if req.Type != "detach" {
		owner.term.mu.Lock()
		defer owner.term.mu.Unlock()
		if owner.term.closed {
			return fail(409, "pty_closed", "Terminal has exited")
		}
		select {
		case owner.term.commands <- cmd:
		default:
			w.Header().Set("Retry-After", "1")
			return ptyFull
		}
	}
	owner.seq = req.Seq
	return success(map[string]any{"accepted": true, "seq": req.Seq})
}
