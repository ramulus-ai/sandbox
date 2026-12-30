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
			path := s.store.Path(v.ID)
			if path == "" {
				v.State = "recovery"
				continue
			}
			info, err := os.Lstat(path)
			switch {
			case errors.Is(err, os.ErrNotExist):
				s.forgetVolume(v.ID)
			case err == nil && info.IsDir():
				v.State = "stopped"
			default:
				v.State = "recovery"
			}
		case "snapshot.delete":
			if !s.backupOnline() {
				continue
			}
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
		if s.guard != nil && (v.State != "recovery" || v.StorageError && !v.DeletePending) {
			if !s.checkWorkspace(v.ID) {
				v.State, v.StorageError = "recovery", true
			} else if v.StorageError {
				v.State, v.StorageError = "stopped", false
			}
		}
		v.LastBackupAt = nil
	}
	for _, snap := range s.db.Snapshots {
		v := s.db.Volumes[snap.VolumeID]
		if v == nil {
			continue
		}
		if fi, e := os.Lstat(filepath.Join(s.store.BackupRoot, snap.ID)); !s.backupOnline() || snap.Invalid || e != nil || !fi.Mode().IsRegular() {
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
	if s.fault != nil || s.ctx.Err() != nil || s.checkpoint.done != nil || s.sweeping {
		return
	}
	// A sweep releases mu during cleanup, NFS probes, scrub and rotation.
	// A checkpoint must wait for the entire in-flight operation to settle.
	s.sweeping = true
	defer func() { s.sweeping = false }()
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
	if s.cfg.BackupDir == "" || s.checkpoint.done != nil {
		return
	}
	if s.guard != nil {
		// Never block local reads, revocation or job settlement on NFS.
		s.mu.Unlock()
		s.probeDestination()
		s.mu.Lock()
		if s.fault != nil || s.ctx.Err() != nil || !s.guard.localCapacity(s.transferBytes) {
			return
		}
		if !s.backupWritable() {
			// Record a condition once per outage. Creating one failed
			// receipt per volume on every tick can itself exhaust storage.
			code := "backup_offline"
			if s.backupOnline() {
				code = "backup_capacity"
			}
			changed := false
			for _, v := range s.db.Volumes {
				if v.BackupError == code || !s.available(v) {
					continue
				}
				v.BackupError = code
				v.changed()
				changed = true
			}
			if changed {
				s.save()
			}
			return
		}
		if s.backupWriting || s.checkpoint.done != nil {
			return
		}
		s.scrub()
		if s.fault != nil || s.ctx.Err() != nil {
			return
		}
	}
	var targets []string
	for key := range s.db.Volumes {
		targets = append(targets, key)
	}
	for _, key := range targets {
		if s.checkpoint.done != nil {
			return
		}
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
		if v.LastBackupAt != nil && v.BackupError == "" && time.Since(*v.LastBackupAt) < s.cfg.BackupInterval {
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
		if snap.Automatic && !snap.Invalid && snap.VolumeID == key {
			copies = append(copies, snap)
		}
	}
	slices.SortFunc(copies, func(a, b *Snapshot) int { return b.CreatedAt.Compare(a.CreatedAt) })
	for _, snap := range s.expired(copies, now()) {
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

// Check at most one retained object per sweep, oldest verification first.
// A failed check fences new writers until a new, verified point exists.
// Keep the suspect copy for investigation and never count it for rotation.
func (s *Server) scrub() {
	var target *Snapshot
	for _, snap := range s.db.Snapshots {
		if snap.Invalid || s.leases[snap.ID] || snap.VerifiedAt != nil && time.Since(*snap.VerifiedAt) < 5*time.Minute {
			continue
		}
		if target == nil || target.VerifiedAt != nil && (snap.VerifiedAt == nil || snap.VerifiedAt.Before(*target.VerifiedAt)) {
			target = snap
		}
	}
	if target == nil {
		return
	}
	s.leases[target.ID] = true
	s.mu.Unlock()
	digest, err := s.store.VerifySnapshot(s.ctx, target.ID)
	s.mu.Lock()
	delete(s.leases, target.ID)
	if s.ctx.Err() != nil {
		return
	}
	if errors.Is(err, errTarget) {
		s.guard.target.Store(&destination{checked: now()})
		return
	}
	if err != nil || target.Digest != "" && digest != target.Digest {
		target.Invalid = true
		if v := s.db.Volumes[target.VolumeID]; v != nil {
			v.BackupError = "backup_unverified"
			v.changed()
			if v.LastBackupAt != nil && v.LastBackupAt.Equal(target.CreatedAt) {
				v.LastBackupAt = nil
			}
		}
	} else {
		t := now()
		target.Digest, target.VerifiedAt = digest, &t
	}
	s.save()
}

// Input is newest first and contains only verified automatic copies.
func (s *Server) expired(copies []*Snapshot, at time.Time) []*Snapshot {
	hours, days := map[int64]bool{}, map[int64]bool{}
	var remove []*Snapshot
	for i, snap := range copies {
		keep := i < s.cfg.Retain
		if s.guard != nil {
			age := at.Sub(snap.CreatedAt)
			hour, day := snap.CreatedAt.Unix()/3600, snap.CreatedAt.Unix()/86400
			keep = keep || age <= protectionWindow || age <= 24*time.Hour && !hours[hour] || age <= 7*24*time.Hour && !days[day]
			hours[hour], days[day] = true, true
		}
		if !keep {
			remove = append(remove, snap)
		}
	}
	return remove
}
