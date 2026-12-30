// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

type problem struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}
type reply struct {
	status int
	data   any
	file   *os.File
	etag   string
}

func success(data any) reply { return reply{status: 200, data: data} }
func created(data any) reply { return reply{status: 201, data: data} }
func fail(status int, code, message string) reply {
	return reply{status: status, data: map[string]problem{"error": {code, message}}}
}

var (
	missing      = fail(404, "not_found", "Resource not found")
	denied       = fail(403, "forbidden", "This action requires additional permission")
	unauthorized = fail(401, "unauthorized", "Sign in with an active token")
	busy         = fail(409, "busy", "Wait for the active operation or cancel the running job")
	invalid      = fail(400, "invalid_request", "Check request fields and limits")
	storageFault = fail(503, "state_unavailable", "State could not be committed. Check disk health and reopen the server")
	keyFormat    = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{8,128}$`)
)

func encode(data any) json.RawMessage {
	b, e := json.Marshal(data)
	if e != nil {
		panic(e)
	}
	return b
}
func (p reply) write(w http.ResponseWriter) {
	if p.status == 429 {
		w.Header().Set("Retry-After", "5")
	}
	if p.etag != "" {
		w.Header().Set("ETag", p.etag)
	}
	if p.file != nil {
		defer p.file.Close()
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", "attachment")
		if info, e := p.file.Stat(); e == nil {
			w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
		}
		w.WriteHeader(p.status)
		io.Copy(w, p.file)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(p.status)
	w.Write(encode(p.data))
}

func validName(v string) bool {
	return len(v) > 0 && len(v) <= 120 && strings.TrimSpace(v) == v && strings.IndexFunc(v, unicode.IsControl) < 0
}
func decode(data []byte, dst any) bool {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	return utf8.Valid(data) && strings.HasPrefix(strings.TrimSpace(string(data)), "{") && d.Decode(dst) == nil && d.Decode(&struct{}{}) == io.EOF
}

type principal struct{ id, scope string }

func (p principal) admin() bool                 { return p.id == "admin" }
func (p principal) allows(volumeID string) bool { return p.scope == "" || p.scope == volumeID }
func (p principal) sees(op *receipt) bool       { return p.admin() || p.id == op.Actor }

func (s *Server) auth(r *http.Request) (principal, bool) {
	value, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || len(value) != 64 {
		return principal{}, false
	}
	digest := hash([]byte(value))
	if subtle.ConstantTimeCompare([]byte(digest), []byte(s.adminHash)) == 1 {
		return principal{id: "admin"}, true
	}
	for _, d := range s.db.Credentials {
		if subtle.ConstantTimeCompare([]byte(digest), []byte(d.Hash)) == 1 && !d.Revoked && now().Before(d.ExpiresAt) {
			return principal{d.ID, d.VolumeID}, true
		}
	}
	return principal{}, false
}
func (s *Server) Handler(ui, source http.Handler) http.Handler {
	m := http.NewServeMux()
	s.interactiveRoutes(m)
	m.Handle("GET /", ui)
	m.Handle("GET /source.tar.gz", source)
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		ok := s.fault == nil
		s.mu.Unlock()
		if !ok {
			storageFault.write(w)
			return
		}
		success(map[string]bool{"ok": true}).write(w)
	})
	for _, path := range []string{"POST /v1/pairing/start", "POST /v1/pairing/poll"} {
		m.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) { s.pair(w, r).write(w) })
	}
	m.HandleFunc("GET /v1/", func(w http.ResponseWriter, r *http.Request) { missing.write(w) })
	for _, route := range []string{"info", "usage", "templates", "volumes", "volumes/{id}", "volumes/{id}/file", "volumes/{id}/file-revision", "volumes/{id}/files", "volumes/{id}/export", "jobs", "jobs/{id}", "jobs/{id}/terminal", "snapshots", "credentials", "operations", "operations/{id}", "operations/by-key/{key}"} {
		m.HandleFunc("GET /v1/"+route, func(w http.ResponseWriter, r *http.Request) {
			out := s.read(r, route)
			if r.Method == http.MethodHead && route == "info" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(out.status)
				return
			}
			out.write(w)
		})
	}
	for pattern, action := range map[string]string{
		"POST /v1/volumes": "volume.create", "POST /v1/volumes/import": "volume.import", "POST /v1/volumes/{id}/delete": "volume.delete",
		"POST /v1/volumes/{id}/wake": "volume.wake", "POST /v1/volumes/{id}/stop": "volume.stop",
		"POST /v1/volumes/{id}/snapshots": "snapshot.create", "POST /v1/snapshots/{id}/restore": "snapshot.restore",
		"POST /v1/snapshots/{id}/delete": "snapshot.delete", "PUT /v1/volumes/{id}/file": "file.put",
		"PUT /v1/volumes/{id}/file-revision": "file.revise",
		"POST /v1/template-runs":             "template.run",
		"POST /v1/jobs/{id}/terminal":        "job.input", "POST /v1/jobs": "job.start", "POST /v1/jobs/{id}/cancel": "job.cancel",
		"POST /v1/pairing/approve": "credential.pair", "POST /v1/credentials": "credential.issue", "POST /v1/credentials/{id}/revoke": "credential.revoke",
	} {
		m.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			out := s.mutate(w, r, action)
			out.write(w)
		})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cache-Control", "no-store")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Link", "</source.tar.gz>; rel=\"source\"")
		release, ok := s.reserveTransfer(r)
		if !ok {
			storagePressure.write(w)
			return
		}
		if release != nil {
			defer release()
		}
		m.ServeHTTP(w, r)
	})
}

type request struct {
	principal
	origin        string
	runnerReady   bool
	target, query string
	body          []byte
	upload        *os.File
	revision      *volume.Condition
	template      *templateIntent
	size          int64
	op            *receipt
}

func (s *Server) mutate(w http.ResponseWriter, r *http.Request, action string) (result reply) {
	defer s.metrics.observe(time.Now(), &result)
	s.mu.Lock()
	_, ok := s.auth(r)
	s.mu.Unlock()
	if !ok {
		return unauthorized
	}
	key := r.Header.Get("Idempotency-Key")
	if !keyFormat.MatchString(key) {
		return fail(400, "invalid_key", "Supply an Idempotency-Key of 8 to 128 safe characters")
	}
	q := request{target: r.PathValue("id"), origin: r.Header.Get("Origin")}
	h := sha256.New()
	raw, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return invalid
	}
	switch action {
	case "file.put", "file.revise", "volume.import":
		if action == "file.revise" {
			if s.cfg.DisableFileRevisions {
				return missing
			}
			match, problem := revisionHeader(r.Header)
			if problem.status != 0 {
				return problem
			}
			q.revision = &volume.Condition{Match: match}
		}
		name, limit := "path", int64(16<<20)
		if action == "volume.import" {
			name = "name"
			limit = s.cfg.Limits.VolumeBytes + 128<<20
		}
		if len(raw) != 1 || len(raw[name]) != 1 || raw.Get(name) == "" {
			return invalid
		}
		q.query = raw.Get(name)
		if q.revision != nil && !utf8.ValidString(q.query) {
			return invalid
		}
		f, e := s.spool(io.TeeReader(http.MaxBytesReader(w, r.Body, limit), h))
		if e != nil {
			var maxErr *http.MaxBytesError
			if errors.As(e, &maxErr) {
				return fail(413, "too_large", "Upload exceeds the transfer limit")
			}
			return fail(400, "upload", "Unable to stage upload")
		}
		defer f.Close()
		q.upload = f
		fi, e := f.Stat()
		if e != nil {
			return storageFault
		}
		q.size = fi.Size()
	default:
		if len(raw) != 0 {
			return invalid
		}
		q.body, err = io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
		if err != nil {
			return invalid
		}
		if len(q.body) == 0 {
			q.body = []byte("{}")
		}
		var object map[string]json.RawMessage
		if !decode(q.body, &object) {
			return invalid
		}
		h.Write(encode(object))
	}
	digest := h.Sum(nil)
	intent := []string{action, q.target, q.query, hex.EncodeToString(digest)}
	if q.revision != nil {
		q.revision.SHA256 = [sha256.Size]byte(digest)
		// "*" and quoted tags are disjoint. Preserve all legacy fingerprints.
		intent = append(intent, q.revision.Match)
	}
	fingerprint := hash(encode(intent))
	s.mu.Lock()
	defer s.mu.Unlock()
	var keyHash string
	var probedCopy chan struct{}
	var keyErr error
	// A stalled Docker daemon must not block revocation, file reads or job
	// cancellation. Check authority and idempotency again after probing.
	for probed := false; ; probed = true {
		if s.fault != nil || s.ctx.Err() != nil {
			return storageFault
		}
		q.principal, ok = s.auth(r)
		if !ok {
			return unauthorized
		}
		keyHash = hash(encode([]string{q.id, key}))
		prior, e := s.byKey(keyHash)
		if e != nil {
			return storageFault
		}
		if prior != nil && prior.Fingerprint != fingerprint {
			return fail(409, "key_conflict", "This key was used with different parameters")
		}
		if action == "template.run" {
			if !probed {
				var problem reply
				q.template, problem = s.templateIntent(q.body)
				if problem.status != 0 {
					return problem
				}
			}
			if !q.allows(q.template.launch.VolumeID) {
				return missing
			}
		}
		if prior != nil {
			w.Header().Set("X-Operation-Id", prior.ID)
			if prior.Status == 0 {
				return fail(409, "pending", "Check the original operation before retrying")
			}
			return reply{status: prior.Status, data: prior.Response, etag: prior.ETag}
		}
		// Replays have already returned. Probe paths loop through this check
		// again before admitting a new effect or persisting its key.
		if s.checkpointBlocks(action, q) {
			return checkpointBusy
		}
		if fileWrite(action) && s.guard != nil && s.checkpoint.phase == copying {
			// Key custody can live on a separate device. Probe without mu
			// and repeat auth, replay and budget checks for the same copy.
			if probedCopy != s.checkpoint.done {
				probedCopy = s.checkpoint.done
				s.mu.Unlock()
				keyErr = s.verifyKey()
				s.mu.Lock()
				continue
			}
			if keyErr != nil {
				return checkpointBusy
			}
		}
		if !probed && q.template != nil {
			s.probeTemplate(&q)
			continue
		}
		if probed || (action != "job.start" && action != "volume.wake") {
			break
		}
		s.mu.Unlock()
		q.runnerReady = s.ready()
		s.mu.Lock()
	}
	if s.statePressure(action) {
		return storagePressure
	}
	// Close cancels the server and takes mu before waiting. Keep the
	// directory lock through the final save, even if an effect drops mu.
	s.wg.Add(1)
	defer s.wg.Done()
	if s.checkpoint.phase == copying && fileWrite(action) {
		s.checkpoint.fileWrites++
	}
	op := &receipt{Operation: Operation{ID: id("op"), Action: action, ResourceID: q.target, State: "running", CreatedAt: now()}, Actor: q.id, KeyHash: keyHash, Fingerprint: fingerprint}
	q.op = op
	s.db.Receipts[op.ID] = op
	w.Header().Set("X-Operation-Id", op.ID)
	if err := s.archive(); err != nil {
		delete(s.db.Receipts, op.ID)
		return storageFault
	}
	out := s.apply(q)
	if out.status != 202 {
		done := now()
		op.State = "succeeded"
		op.FinishedAt = &done
		if out.status >= 400 {
			op.State = "failed"
			op.Error = out.data.(map[string]problem)["error"].Code
		}
	}
	op.ETag = out.etag
	op.Status = out.status
	if action == "credential.issue" && out.status == 201 {
		replay := fail(409, "token_already_issued", "The secret was only shown once. Revoke it before issuing a replacement")
		op.Status, op.Response = replay.status, encode(replay.data)
	} else if (action == "job.pty" || action == "job.preview") && out.status == 201 {
		replay := fail(409, "ticket_already_issued", "Request a fresh attachment ticket")
		op.Status, op.Response = replay.status, encode(replay.data)
	} else {
		op.Response = encode(out.data)
	}
	if err := s.save(); err != nil {
		return storageFault
	}
	// Ensure mutable state cannot change during response serialization.
	out.data = encode(out.data)
	return out
}

func (s *Server) byKey(keyHash string) (*receipt, error) {
	for _, op := range s.db.Receipts {
		if op.KeyHash == keyHash {
			return op, nil
		}
	}
	return s.archived("key-" + keyHash)
}
func (s *Server) archived(name string) (*receipt, error) {
	b, err := os.ReadFile(filepath.Join(s.cfg.DataDir, "receipts", name))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var op receipt
	if e := json.Unmarshal(b, &op); e != nil {
		return nil, e
	}
	return &op, nil
}

const hotReceiptLimit = 512

// Move cold receipts out of the hot state file without ever silently reusing
// an idempotency key. Both lookups stay available after process restarts.
func (s *Server) archive() error {
	// The checkpoint walks the immutable cold indexes without the metadata
	// lock. Keep later file and revocation receipts hot until copying ends.
	if s.checkpoint.phase == copying || len(s.db.Receipts) <= hotReceiptLimit {
		return nil
	}
	ops := make([]*receipt, 0, len(s.db.Receipts))
	for _, op := range s.db.Receipts {
		if op.State != "running" {
			ops = append(ops, op)
		}
	}
	slices.SortFunc(ops, func(a, b *receipt) int { return a.CreatedAt.Compare(b.CreatedAt) })
	for _, op := range ops[:min(len(ops), 64)] {
		path := filepath.Join(s.cfg.DataDir, "receipts", op.ID)
		if err := atomicWrite(path, encode(op)); err != nil {
			return err
		}
		if op.KeyHash != "" {
			dest := filepath.Join(s.cfg.DataDir, "receipts", "key-"+op.KeyHash)
			if err := atomicWrite(dest, encode(op)); err != nil {
				return err
			}
		}
		delete(s.db.Receipts, op.ID)
	}
	return nil
}

type readiness struct {
	done chan struct{}
	ok   bool
}

func (s *Server) ready() bool {
	s.probeMu.Lock()
	if probe := s.probe; probe != nil {
		s.probeMu.Unlock()
		<-probe.done
		return probe.ok
	}
	probe := &readiness{done: make(chan struct{})}
	s.probe = probe
	s.probeMu.Unlock()
	probe.ok = s.checkRunner()
	s.probeMu.Lock()
	close(probe.done)
	s.probe = nil
	s.probeMu.Unlock()
	return probe.ok
}

func (s *Server) checkRunner() bool {
	// A cold local daemon can exhaust the first read-only probe. Keep
	// both attempts in the same flight. Never retry an admission, an
	// explicit policy rejection, or a probe canceled by shutdown.
	for attempt := 1; attempt <= 2 && s.ctx.Err() == nil; attempt++ {
		ctx, cancel := context.WithTimeout(s.ctx, 3*time.Second)
		var err error
		if b, ok := s.backend.(interface {
			CheckImage(context.Context, string) error
		}); ok {
			err = b.CheckImage(ctx, s.cfg.Image)
		} else {
			err = s.backend.Check(ctx)
		}
		expired := ctx.Err() == context.DeadlineExceeded
		cancel()
		if !expired || !errors.Is(err, context.DeadlineExceeded) {
			return !expired && err == nil && s.ctx.Err() == nil
		}
		log.Printf("runner readiness probe timed out (attempt %d of 2)", attempt)
	}
	return false
}
