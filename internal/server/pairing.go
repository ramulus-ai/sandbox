// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"io"
	"mime"
	"net/http"
	"strings"
	"time"
)

// A displayed code can only identify a request to an authenticated admin.
// Only the requesting device knows the separate, single-use verifier.
// Unclaimed secrets never reach the journal and are discarded on restart.
type pairing struct {
	digest          string
	expires         time.Time
	deviceID, token string
}

func (s *Server) prunePairs() {
	for code, p := range s.pairs {
		if !now().Before(p.expires) {
			delete(s.pairs, code)
		}
	}
}

func (s *Server) pair(w http.ResponseWriter, r *http.Request) reply {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" || r.URL.RawQuery != "" {
		return invalid
	}
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
	if err != nil {
		return invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fault != nil {
		return storageFault
	}
	s.prunePairs()
	if r.URL.Path == "/v1/pairing/start" {
		if !decode(b, &struct{}{}) {
			return invalid
		}
		if len(s.pairs) >= 32 {
			return fail(429, "pairing_limit", "Wait for an existing request to expire")
		}
		if s.pairs == nil {
			s.pairs = map[string]*pairing{}
		}
		code := strings.ToUpper(random(4))
		for s.pairs[code] != nil {
			code = strings.ToUpper(random(4))
		}
		verifier := random(32)
		p := &pairing{digest: hash([]byte(verifier)), expires: now().Add(5 * time.Minute)}
		s.pairs[code] = p
		return created(map[string]any{"code": code, "verifier": verifier, "expiresAt": p.expires})
	}
	var req struct {
		Verifier string `json:"verifier"`
	}
	if !decode(b, &req) || len(req.Verifier) != 64 {
		return invalid
	}
	digest := hash([]byte(req.Verifier))
	for code, p := range s.pairs {
		if p.digest != digest {
			continue
		}
		if p.deviceID == "" {
			return reply{status: 202, data: map[string]bool{"pending": true}}
		}
		d := s.db.Credentials[p.deviceID]
		delete(s.pairs, code)
		if d == nil || d.Revoked || !now().Before(d.ExpiresAt) {
			return unauthorized
		}
		return success(struct {
			Credential
			Token string `json:"token"`
		}{d.Credential, p.token})
	}
	return fail(410, "pairing_expired", "Request a new device code")
}
