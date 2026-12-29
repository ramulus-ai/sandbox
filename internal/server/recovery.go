// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// Never replay external effects after a crash. Reconcile published objects,
// leave uncertain operations visible, and fence every possibly live writer.
func (s *Server) recoverState() error {
	for _, j := range s.db.Jobs {
		if j.Cleanup {
			continue
		}
		t := now()
		next := *j
		next.State, next.Error, next.FinishedAt = "recovery", "cleanup_pending", &t
		if s.cleanup(next) {
			next.Cleanup = true
			next.State, next.Error = "interrupted", "server_restarted"
		}
		s.finish(next)
	}
	for _, op := range s.db.Receipts {
		if op.State != "running" {
			continue
		}
		t := now()
		op.State, op.FinishedAt, op.Error = "interrupted", &t, "unknown_outcome"
		out := fail(409, "unknown_outcome", "Inspect the original resource and operation before taking further action")
		op.Status, op.Response = out.status, encode(out.data)
		switch op.Action {
		case "volume.create", "volume.import", "snapshot.restore":
			v := s.db.Volumes[op.ResourceID]
			if v == nil {
				continue
			}
			info, err := os.Lstat(s.store.Path(v.ID))
			switch {
			case errors.Is(err, os.ErrNotExist):
				delete(s.db.Volumes, v.ID)
			case err == nil && info.IsDir():
				v.State = "stopped"
			default:
				v.State = "recovery"
			}
		case "snapshot.delete":
			if _, e := os.Lstat(filepath.Join(s.store.BackupRoot, op.ResourceID)); errors.Is(e, os.ErrNotExist) {
				delete(s.db.Snapshots, op.ResourceID)
			}
		}
	}
	for _, v := range s.db.Volumes {
		if v.DeletePending {
			err := s.store.FinishDelete(v.ID)
			switch {
			case err == nil:
				s.forgetVolume(v.ID)
				continue
			case errors.Is(err, os.ErrExist):
				v.DeletePending, v.State = false, "stopped"
			default:
				v.State = "recovery"
			}
		}
		if v.State == "busy" {
			v.State = "recovery"
		}
		if v.State == "ready" {
			v.State = "stopped"
		}
		v.LastBackupAt = nil
	}
	for _, snap := range s.db.Snapshots {
		v := s.db.Volumes[snap.VolumeID]
		if v == nil {
			continue
		}
		if fi, e := os.Lstat(filepath.Join(s.store.BackupRoot, snap.ID)); e != nil || !fi.Mode().IsRegular() {
			v.BackupError = "backup_missing"
			v.changed()
			continue
		}
		if v.LastBackupAt == nil || snap.CreatedAt.After(*v.LastBackupAt) {
			v.LastBackupAt = &snap.CreatedAt
		}
	}
	return s.save()
}

func (s *Server) maintain() {
	defer s.wg.Done()
	ticker := time.NewTicker(min(30*time.Second, s.cfg.BackupInterval))
	defer ticker.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
			s.sweep()
		}
	}
}

func (s *Server) sweep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fault != nil || s.ctx.Err() != nil {
		return
	}
	var pending []Job
	for _, j := range s.db.Jobs {
		if j.State == "recovery" {
			pending = append(pending, *j)
		}
	}
	for _, j := range pending {
		s.mu.Unlock()
		clean := s.cleanup(j)
		s.mu.Lock()
		if clean {
			j.Cleanup = true
			j.State, j.Error = "interrupted", "cleanup_recovered"
			s.finish(j)
			if s.save() != nil {
				return
			}
		}
	}
	if s.cfg.BackupDir == "" {
		return
	}
	var targets []string
	for key := range s.db.Volumes {
		targets = append(targets, key)
	}
	for _, key := range targets {
		v := s.db.Volumes[key]
		if v == nil || !s.available(v) {
			continue
		}
		if v.LastBackupAt != nil && v.DirtySince == nil {
			if !s.backupOnline() {
				v.BackupError = "backup_offline"
				v.changed()
				s.save()
			}
			continue
		}
		if v.LastBackupAt != nil && time.Since(*v.LastBackupAt) < s.cfg.BackupInterval {
			continue
		}
		if s.ctx.Err() != nil || s.archive() != nil {
			return
		}
		op := &receipt{Operation: Operation{ID: id("op"), Action: "snapshot.automatic", State: "running", CreatedAt: now()}, Actor: "server"}
		s.db.Receipts[op.ID] = op
		out := s.snapshot(op, v, true)
		end := now()
		op.State, op.FinishedAt = "succeeded", &end
		if out.status != 201 {
			op.State, op.Error = "failed", "snapshot_failed"
		}
		if s.save() != nil {
			return
		}
		if out.status == 201 {
			s.rotate(key)
		}
	}
}

// Retention covers only backups created by the scheduler. The last good
// backup is never removed to make space for a backup that might fail.
func (s *Server) rotate(key string) {
	var copies []*Snapshot
	for _, snap := range s.db.Snapshots {
		if snap.Automatic && snap.VolumeID == key {
			copies = append(copies, snap)
		}
	}
	slices.SortFunc(copies, func(a, b *Snapshot) int { return b.CreatedAt.Compare(a.CreatedAt) })
	for _, snap := range copies[min(len(copies), s.cfg.Retain):] {
		if s.leases[snap.ID] || s.db.Snapshots[snap.ID] == nil {
			continue
		}
		op := &receipt{Operation: Operation{ID: id("op"), ResourceID: snap.ID, Action: "snapshot.delete", State: "running", CreatedAt: now()}, Actor: "server"}
		s.db.Receipts[op.ID] = op
		out := s.removeSnapshot(snap.ID)
		end := now()
		op.State, op.FinishedAt = "succeeded", &end
		if out.status != 200 {
			op.State, op.Error = "failed", "retention_failed"
		}
		if s.save() != nil {
			return
		}
	}
}
