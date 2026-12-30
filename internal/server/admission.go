// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"net/http"
	"strings"
	"time"
)

var (
	memoryPressure  = fail(429, "memory_pressure", "Wait for more memory to become available")
	storagePressure = fail(429, "storage_pressure", "Restore free bytes and inodes before adding data")
	quotaMissing    = fail(503, "quota_unavailable", "Check the workspace mount, hard quota and free slots")
	writeFenced     = fail(503, "backup_fence", "Wait for a verified backup before starting another writer")
)

// Reserve the full transfer until the HTTP response (including the last byte
// of a slow download) finishes. Do not depend on a claimed Content-Length.
func (s *Server) reserveTransfer(r *http.Request) (func(), bool) {
	if s.guard == nil || !strings.HasPrefix(r.URL.Path, "/v1/volumes/") {
		return nil, true
	}
	var n uint64
	switch {
	case r.Method == "PUT":
		n = 16 << 20
	case r.Method == "POST" && r.URL.Path == "/v1/volumes/import":
		n = s.guard.archiveSize()
	case (r.Method == "GET" || r.Method == "HEAD") && (strings.HasSuffix(r.URL.Path, "/file") || strings.HasSuffix(r.URL.Path, "/file-revision") || strings.HasSuffix(r.URL.Path, "/export")):
		n = s.guard.archiveSize()
	default:
		return nil, true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Preserve authentication semantics even under pressure. The handler
	// rechecks credentials after staging and before each admitted effect.
	if _, ok := s.auth(r); !ok {
		return nil, true
	}
	stage := s.checkpoint.stage
	if s.transfers >= s.cfg.Limits.Concurrent || n > ^uint64(0)-s.transferBytes || !s.guard.localCapacity(s.transferBytes+n) ||
		(stage != nil && stage.withTransfers(s.guard, s.transferBytes+n, uint64(s.transfers)+1) != nil) {
		s.metrics.refused.Add(1)
		return nil, false
	}
	s.transfers++
	s.transferBytes += n
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.transfers--
		s.transferBytes -= n
	}, true
}

func (s *Server) statePressure(action string) bool {
	switch action {
	case "job.cancel", "credential.revoke", "volume.stop", "volume.delete", "snapshot.delete":
		return false
	}
	return s.guard != nil && !s.guard.localCapacity(s.transferBytes)
}

// Fencing applies to each new write lease. Neither a stream of short jobs
// nor a final long job can renew an existing dirty window indefinitely.
func (s *Server) admitWrite(v *Volume, duration time.Duration) reply {
	if s.guard == nil {
		return reply{}
	}
	if !s.backupWritable() || v.BackupError != "" {
		return writeFenced
	}
	if v.DirtySince != nil {
		age := time.Since(*v.DirtySince)
		if age < 0 || age >= writeWindow || age+duration > writeWindow {
			return writeFenced
		}
	}
	d, err := s.guard.inspectSlot(s.db.Placements[v.ID])
	if err != nil {
		v.State, v.StorageError = "recovery", true
		return quotaMissing
	}
	if d.available == 0 || d.free < 2 {
		return storagePressure
	}
	return reply{}
}

func (s *Server) admitJob(v *Volume, j Job) reply {
	if s.guard == nil {
		return reply{}
	}
	available, err := s.guard.memory()
	// A just-admitted container might not have faulted in its memory yet.
	// Reserve every unsettled job's ceiling, including pending cleanup.
	needed := uint64(j.MemoryMB) + 1024
	if err != nil || available < needed {
		return memoryPressure
	}
	available -= needed
	for _, active := range s.db.Jobs {
		if !active.Cleanup {
			if active.MemoryMB < 1 || uint64(active.MemoryMB) > available {
				return memoryPressure
			}
			available -= uint64(active.MemoryMB)
		}
	}
	if v != nil {
		if out := s.admitWrite(v, time.Duration(j.TimeoutSeconds)*time.Second); out.status != 0 {
			return out
		}
		// A template publishes only approved artifacts, from a separately charged scratch volume.
		if j.TemplateID != "" {
			if err := s.guard.allocate(jobScratch(j)); err != nil {
				return quotaMissing
			}
		}
		return reply{}
	}
	if err := s.guard.allocate(workspace(j)); err != nil {
		return quotaMissing
	}
	return reply{}
}

func (s *Server) checkWorkspace(id string) bool {
	used, err := s.store.Usage(id)
	return err == nil && used <= s.cfg.Limits.VolumeBytes
}
