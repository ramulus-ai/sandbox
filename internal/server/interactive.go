// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"crypto/subtle"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

// Protected by Server.mu. No attachment, input, output or ticket survives
// process restart. The context ends on cancellation, timeout or job exit.
type jobRuntime struct {
	input   *inputGrant
	shell   *runner.ShellTarget
	ctx     context.Context
	cancel  context.CancelFunc
	tickets map[string]*ptyTicket
	owner   *ptySession
	pty     *jobPTY
	preview *preview
}

type grant struct {
	principal
	origin, digest string
	expires        time.Time
}

func (s *Server) newGrant(q request, job *jobRuntime, ttl time.Duration) (grant, string) {
	token := random(32)
	expires := now().Add(ttl)
	if deadline, ok := job.ctx.Deadline(); ok && deadline.Before(expires) {
		expires = deadline
	}
	if d := s.db.Credentials[q.id]; d != nil && d.ExpiresAt.Before(expires) {
		expires = d.ExpiresAt
	}
	return grant{q.principal, q.origin, hash([]byte(token)), expires}, token
}

func matches(digest, secret string) bool {
	return len(secret) == 64 && subtle.ConstantTimeCompare([]byte(digest), []byte(hash([]byte(secret)))) == 1
}

func (s *Server) attachment(p principal, id string) (*jobRuntime, reply) {
	if s.fault != nil || s.ctx.Err() != nil {
		return nil, storageFault
	}
	if !s.canAttach(p, id) {
		return nil, missing
	}
	job := s.jobs[id]
	if job == nil || job.ctx.Err() != nil || s.db.Jobs[id].State != "running" {
		return nil, fail(409, "finished", "Task is no longer running")
	}
	return job, reply{}
}

func (s *Server) revokeAccess(id string) {
	for _, job := range s.jobs {
		if job.input != nil && job.input.actor == id {
			job.input.stop()
		}
		for sid, ticket := range job.tickets {
			if ticket.id == id {
				delete(job.tickets, sid)
			}
		}
		if job.owner != nil && job.owner.id == id {
			job.owner.cancel()
		}
		if p := job.preview; p != nil && p.id == id {
			p.cancel()
		}
	}
}

// Accept only the direct management origin. Never trust forwarded headers
// to change the scheme or authority. A browser must supply Origin even when
// Fetch Metadata is unavailable. None of these endpoints accept upgrades.
func sameOrigin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		u, err := url.Parse(origin)
		scheme := "http"
		if r.TLS != nil {
			scheme = "https"
		}
		site := r.Header.Get("Sec-Fetch-Site")
		if err != nil || len(r.Header.Values("Origin")) != 1 || r.Host == "" ||
			origin != scheme+"://"+r.Host || u.Host != r.Host || u.User != nil ||
			(scheme == "http" && u.Hostname() != "localhost" && !net.ParseIP(u.Hostname()).IsLoopback()) ||
			(site != "" && site != "same-origin") {
			denied.write(w)
			return
		}
		media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || media != "application/json" || r.URL.RawQuery != "" || r.URL.ForceQuery ||
			r.Header.Get("Upgrade") != "" || len(r.Header.Values("Authorization")) > 1 {
			invalid.write(w)
			return
		}
		// These are small frames, not uploads. Limit slow bodies without
		// shortening the write lifetime of an authenticated output stream.
		http.NewResponseController(w).SetReadDeadline(time.Now().Add(5 * time.Second))
		next(w, r)
	}
}

func (s *Server) interactiveRoutes(m *http.ServeMux) {
	register := func(pattern, action string) {
		m.HandleFunc(pattern, sameOrigin(func(w http.ResponseWriter, r *http.Request) {
			s.mutate(w, r, action).write(w)
		}))
	}
	if _, ok := s.backend.(ptyBackend); ok && s.cfg.PTY {
		const path = "POST /v1/jobs/{id}/pty-sessions"
		register(path, "job.pty")
		m.HandleFunc(path+"/{session}/stream", sameOrigin(s.streamPTY))
		m.HandleFunc(path+"/{session}/control", sameOrigin(func(w http.ResponseWriter, r *http.Request) {
			s.controlPTY(w, r).write(w)
		}))
	}
	if s.cfg.PreviewListen != "" {
		register("POST /v1/jobs/{id}/previews", "job.preview")
		register("POST /v1/jobs/{id}/previews/revoke", "job.preview.revoke")
	}
}

func readFrame(w http.ResponseWriter, r *http.Request, frame any) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<10))
	http.NewResponseController(w).SetReadDeadline(time.Time{})
	return err == nil && decode(body, frame)
}
