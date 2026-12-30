// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

type previewBackend interface {
	Preview(context.Context, string, int) (string, []byte, error)
}

func (cfg *Config) SetPreviewPorts(value string) error {
	for _, item := range strings.Split(value, ",") {
		port, err := strconv.Atoi(item)
		if err != nil || strconv.Itoa(port) != item {
			return errors.New("expected comma-separated decimal ports")
		}
		cfg.PreviewPorts = append(cfg.PreviewPorts, port)
	}
	return nil
}

func (cfg *Config) validatePreview(backend Backend) error {
	if cfg.PreviewListen == "" && len(cfg.PreviewPorts) == 0 {
		return nil
	}
	host, number, err := net.SplitHostPort(cfg.PreviewListen)
	port, e := strconv.Atoi(number)
	if err != nil || e != nil || host != "127.0.0.2" || number != strconv.Itoa(port) || port < 1024 || port > 65535 {
		return errors.New("preview requires a separate 127.0.0.2 listener on port 1024-65535")
	}
	if _, ok := backend.(previewBackend); !ok || len(cfg.PreviewPorts) == 0 || len(cfg.PreviewPorts) > 16 {
		return errors.New("preview requires a supported runner and 1-16 allowed ports")
	}
	cfg.PreviewPorts = slices.Clone(cfg.PreviewPorts)
	for i, p := range cfg.PreviewPorts {
		if p < 1024 || p > 65535 || slices.Contains(cfg.PreviewPorts[:i], p) {
			return errors.New("preview ports must be distinct values between 1024 and 65535")
		}
	}
	return nil
}

// Only one outstanding or in-flight view per job. No persistent public
// endpoints, reusable cookies or open-ended connections to guest services.
type preview struct {
	grant
	key, job string
	port     int
	ctx      context.Context
	cancel   context.CancelFunc
	inflight bool
}

func (s *Server) managePreview(q request) reply {
	job, problem := s.attachment(q.principal, q.target)
	if job == nil {
		return problem
	}
	if q.op.Action == "job.preview.revoke" {
		var req struct {
			ID string `json:"previewId"`
		}
		if !decode(q.body, &req) || req.ID == "" {
			return invalid
		}
		p := job.preview
		if p == nil || p.key != req.ID || (!q.admin() && p.principal != q.principal) {
			return missing
		}
		p.cancel()
		return success(map[string]bool{"revoked": true})
	}
	origin, err := url.Parse(q.origin)
	if err != nil || origin.Scheme != "http" || origin.Hostname() != "127.0.0.1" {
		return denied
	}
	var req struct {
		Port int `json:"port"`
	}
	if !decode(q.body, &req) {
		return invalid
	}
	if !slices.Contains(s.cfg.PreviewPorts, req.Port) {
		return fail(403, "port_denied", "Choose an allowed guest port")
	}
	if p := job.preview; p != nil && (p.inflight || p.ctx.Err() == nil) {
		return fail(409, "preview_busy", "Revoke the current preview or wait for it to expire")
	}
	g, token := s.newGrant(q, job, 30*time.Second)
	ctx, cancel := context.WithDeadline(job.ctx, g.expires)
	key := id("preview")
	job.preview = &preview{grant: g, key: key, job: q.target, port: req.Port, ctx: ctx, cancel: cancel}
	q.op.ResourceID = key
	return created(map[string]any{"previewId": key, "ticket": token, "port": req.Port, "expiresAt": g.expires, "url": "http://" + s.cfg.PreviewListen + "/" + key})
}

// PreviewHandler belongs exclusively on the separate loopback listener.
// The management mux never serves user HTML. The preview mux has no API,
// redirects, CORS, storage, service worker or upgrade surface.
func (s *Server) PreviewHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy", "sandbox; default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		if s.cfg.PreviewListen == "" || r.Host != s.cfg.PreviewListen || r.TLS != nil || r.URL.RawQuery != "" || r.URL.ForceQuery ||
			r.URL.RawPath != "" || r.Header.Get("Upgrade") != "" || r.Header.Get("Authorization") != "" {
			missing.write(w)
			return
		}
		var ticket string
		switch r.Method {
		case http.MethodGet:
		case http.MethodPost:
			media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			r.Body = http.MaxBytesReader(w, r.Body, 256)
			if err != nil || media != "application/x-www-form-urlencoded" || len(r.Header.Values("Origin")) != 1 ||
				r.Header.Get("Origin") != "http://"+s.cfg.PreviewListen || r.ParseForm() != nil ||
				len(r.PostForm) != 1 || len(r.PostForm["ticket"]) != 1 {
				denied.write(w)
				return
			}
			ticket = r.PostForm.Get("ticket")
		default:
			missing.write(w)
			return
		}
		p := s.authorizeView(strings.TrimPrefix(r.URL.Path, "/"), ticket, r.Method == http.MethodPost)
		if p == nil {
			missing.write(w)
			return
		}
		if r.Method == http.MethodGet {
			previewHandshake(w, p.origin)
			return
		}
		s.servePreview(w, r, p)
	})
}

func (s *Server) authorizeView(key, ticket string, consume bool) *preview {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, job := range s.jobs {
		p := job.preview
		if p == nil || p.key != key || p.inflight || p.ctx.Err() != nil || !now().Before(p.expires) {
			continue
		}
		if active, _ := s.attachment(p.principal, p.job); active != job {
			return nil
		}
		if !p.admin() {
			d := s.db.Credentials[p.id]
			if d == nil || d.Revoked || d.VolumeID != p.scope || !now().Before(d.ExpiresAt) {
				return nil
			}
		}
		if consume {
			if !matches(p.digest, ticket) {
				return nil
			}
			p.inflight = true
			s.wg.Add(1)
		}
		return p
	}
	return nil
}

func (s *Server) servePreview(w http.ResponseWriter, r *http.Request, p *preview) {
	defer s.wg.Done()
	defer func() {
		p.cancel()
		s.mu.Lock()
		defer s.mu.Unlock()
		if job := s.jobs[p.job]; job != nil && job.preview == p {
			job.preview = nil
		}
	}()
	stop := context.AfterFunc(r.Context(), p.cancel)
	defer stop()
	media, body, err := s.backend.(previewBackend).Preview(p.ctx, p.job, p.port)
	if p.ctx.Err() != nil || !now().Before(p.expires) {
		missing.write(w)
		return
	}
	if err != nil {
		fail(502, "preview_unavailable", "Check the guest service and preview limits").write(w)
		return
	}
	w.Header().Set("Content-Type", media+"; charset=utf-8")
	rc := http.NewResponseController(w)
	for len(body) > 0 && p.ctx.Err() == nil && now().Before(p.expires) {
		deadline := now().Add(2 * time.Second)
		if p.expires.Before(deadline) {
			deadline = p.expires
		}
		rc.SetWriteDeadline(deadline)
		n, err := w.Write(body[:min(len(body), 16<<10)])
		if err != nil || n == 0 {
			return
		}
		body = body[n:]
	}
}

// Only this server-generated page may run a script. Drop opener before the
// exchange. The browser's POST carries the one-time ticket, never a URL,
// management credential or cookie from the management site.
func previewHandshake(w http.ResponseWriter, origin string) {
	nonce := random(16)
	h := w.Header()
	h.Del("Cross-Origin-Opener-Policy")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+nonce+"'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
	fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>Sandbox</title>
<form method="post" autocomplete="off"><input type="hidden" name="ticket"></form>
<script nonce="%s">
const source = window.opener, trusted = %s
window.opener = null
function receive(event) {
  if (event.source !== source || event.origin !== trusted || !/^[0-9a-f]{64}$/.test(event.data?.ticket)) return
  removeEventListener("message", receive)
  const form = document.forms[0]
  form.elements.ticket.value = event.data.ticket
  form.submit()
}
if (source) {
  addEventListener("message", receive)
  source.postMessage("sandbox-preview-ready", trusted)
}
</script>`, nonce, encode(origin))
}
