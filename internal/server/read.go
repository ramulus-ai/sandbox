// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"slices"
	"time"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

func list[T any](items []T, date func(T) time.Time, maxItems int) reply {
	slices.SortFunc(items, func(a, b T) int { return date(b).Compare(date(a)) })
	if items == nil {
		items = []T{}
	}
	if maxItems > 0 && len(items) > maxItems {
		items = items[:maxItems]
	}
	return success(map[string][]T{"items": items})
}

var operationID = regexp.MustCompile(`^op_[0-9a-f]{32}$`)

func (s *Server) read(r *http.Request, route string) (result reply) {
	defer s.metrics.observe(time.Now(), &result)
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.auth(r)
	if !ok {
		return unauthorized
	}
	if s.fault != nil {
		return storageFault
	}
	target := r.PathValue("id")
	var out reply
	switch route {
	case "usage":
		if !p.admin() {
			return denied
		}
		out = s.usage()
	case "info":
		// HEAD authenticates the device without touching Docker or backup storage.
		if r.Method == http.MethodHead {
			return success(nil)
		}
		s.mu.Unlock()
		ready := s.ready()
		s.mu.Lock()
		if _, ok = s.auth(r); !ok {
			return unauthorized
		}
		info := map[string]any{
			"version": "v1", "image": s.cfg.Image, "runnerReady": ready,
			"backupConfigured": s.cfg.BackupDir != "", "backupOnline": s.cfg.BackupDir != "" && s.backupOnline(),
			"admin": p.admin(), "credentialId": p.id, "volumeId": p.scope,
			"limits": s.cfg.Limits, "sourceUrl": "/source.tar.gz",
			"isolation": "docker", "network": "none", "features": s.featuresFor(p),
		}
		if !p.admin() {
			if device := s.db.Credentials[p.id]; device != nil {
				info["credentialExpiresAt"] = device.ExpiresAt
			}
		}
		if s.guard != nil {
			info["backupIndependent"] = true
		}
		if s.cfg.PreviewListen != "" {
			info["previewPorts"] = s.cfg.PreviewPorts
		}
		out = success(info)
	case "templates":
		if r.URL.RawQuery != "" {
			return invalid
		}
		out = s.listTemplates(p)
	case "credentials":
		if !p.admin() {
			return denied
		}
		var items []Credential
		for _, d := range s.db.Credentials {
			items = append(items, d.Credential)
		}
		out = list(items, func(c Credential) time.Time { return c.CreatedAt }, 0)
	case "operations":
		var items []Operation
		for _, op := range s.db.Receipts {
			if p.sees(op) {
				items = append(items, op.Operation)
			}
		}
		out = list(items, func(op Operation) time.Time { return op.CreatedAt }, 100)
	case "operations/{id}", "operations/by-key/{key}":
		var op *receipt
		var err error
		if target != "" {
			if !operationID.MatchString(target) {
				return missing
			}
			op = s.db.Receipts[target]
			if op == nil {
				op, err = s.archived(target)
			}
		} else {
			op, err = s.byKey(hash(encode([]string{p.id, r.PathValue("key")})))
		}
		if err != nil {
			return storageFault
		}
		if op == nil || !p.sees(op) {
			return missing
		}
		out = success(op.Operation)
	case "volumes":
		var items []Volume
		for _, v := range s.db.Volumes {
			if p.allows(v.ID) {
				items = append(items, *v)
			}
		}
		out = list(items, func(v Volume) time.Time { return v.CreatedAt }, 0)
	case "snapshots":
		var items []Snapshot
		for _, snap := range s.db.Snapshots {
			if p.allows(snap.VolumeID) {
				items = append(items, *snap)
			}
		}
		out = list(items, func(s Snapshot) time.Time { return s.CreatedAt }, 0)
	case "jobs/{id}/terminal":
		out = s.shellOutput(p, r)
	case "jobs":
		var items []Job
		for _, j := range s.db.Jobs {
			if p.allows(j.VolumeID) {
				items = append(items, *j)
			}
		}
		out = list(items, func(j Job) time.Time { return j.CreatedAt }, 100)
	case "jobs/{id}":
		job, err := s.getJob(target)
		if err != nil {
			return storageFault
		}
		if job == nil || !p.allows(job.VolumeID) {
			return missing
		}
		out = success(job)
	default:
		v := s.db.Volumes[target]
		if v == nil || !p.allows(target) {
			return missing
		}
		if route == "volumes/{id}" {
			out = success(v)
			break
		}
		if route == "volumes/{id}/file-revision" && s.cfg.DisableFileRevisions {
			return missing
		}
		if !s.available(v) {
			return busy
		}
		epoch := v.FileEpoch
		s.leases[target] = true
		s.mu.Unlock()
		if route == "volumes/{id}/file-revision" {
			out = s.readRevision(r, target, epoch)
		} else {
			out = s.readVolume(r, route, target)
		}
		s.mu.Lock()
		delete(s.leases, target)
		if _, ok = s.auth(r); !ok {
			if out.file != nil {
				out.file.Close()
			}
			return unauthorized
		}
	}
	if out.file == nil {
		out.data = encode(out.data)
	}
	return out
}

func (s *Server) readVolume(r *http.Request, route, target string) reply {
	if route == "volumes/{id}/files" {
		entries, err := s.store.List(target)
		if err != nil {
			return fileError(err)
		}
		if entries == nil {
			entries = []volume.Entry{}
		}
		return success(map[string]any{"items": entries})
	}
	var f *os.File
	var err error
	if route == "volumes/{id}/file" {
		source, e := s.store.Open(target, r.URL.Query().Get("path"))
		if e != nil {
			return fileError(e)
		}
		defer source.Close()
		// Hold the writer lease only for the consistent copy, never for a slow client.
		f, err = s.spool(source)
	} else {
		f, err = s.spool(nil)
		if err == nil {
			err = s.store.Export(r.Context(), target, f)
		}
		if err == nil {
			_, err = f.Seek(0, io.SeekStart)
		}
	}
	if err != nil {
		if f != nil {
			f.Close()
		}
		return fileError(err)
	}
	return reply{status: 200, file: f}
}

func fileError(err error) reply {
	switch {
	case errors.Is(err, os.ErrNotExist):
		return missing
	case errors.Is(err, volume.ErrLimit):
		return fail(413, "volume_limit", "Volume size or entry limit exceeded")
	case errors.Is(err, volume.ErrUnsafe):
		return fail(400, "unsafe_path", "Use a safe relative path to a regular file")
	default:
		return fail(422, "storage_error", "Check storage, archive integrity and recovery key")
	}
}
