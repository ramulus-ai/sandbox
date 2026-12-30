// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"os"
	"strings"
	"time"
)

func (s *Server) available(v *Volume) bool {
	return !s.leases[v.ID] && (v.State == "ready" || v.State == "stopped")
}

// Persist the intent before touching the filesystem. The caller holds the
// metadata lock. Reserve just the affected resources during slow I/O.
func (s *Server) effect(ids []string, fn func() error) error {
	for _, key := range ids {
		if s.leases[key] {
			return errors.New("in use")
		}
	}
	if err := s.save(); err != nil {
		return err
	}
	for _, key := range ids {
		s.leases[key] = true
	}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		for _, key := range ids {
			delete(s.leases, key)
		}
	}()
	return fn()
}

func (s *Server) apply(q request) reply {
	action := q.op.Action
	if strings.HasPrefix(action, "credential.") {
		return s.credential(q)
	}
	if action == "job.input" {
		return s.sendInput(q)
	}
	if action == "job.pty" {
		return s.issuePTY(q)
	}
	if action == "job.preview" || action == "job.preview.revoke" {
		return s.managePreview(q)
	}
	if action == "job.start" || action == "template.run" {
		return s.start(q)
	}
	if action == "job.cancel" {
		if !decode(q.body, &struct{}{}) {
			return invalid
		}
		j := s.db.Jobs[q.target]
		if j == nil || !q.allows(j.VolumeID) {
			return missing
		}
		if job := s.jobs[j.ID]; job != nil {
			job.cancel()
		}
		return success(j)
	}
	if action == "volume.create" || action == "volume.import" || action == "snapshot.restore" {
		return s.create(q)
	}
	if action == "snapshot.delete" || action == "volume.delete" {
		if !q.admin() {
			return denied
		}
		var data struct {
			Confirm string `json:"confirm"`
		}
		if !decode(q.body, &data) || data.Confirm != q.target {
			return fail(400, "confirmation_required", "Confirm with the exact resource ID")
		}
		if action == "snapshot.delete" {
			return s.removeSnapshot(q.target)
		}
	}
	v := s.db.Volumes[q.target]
	if v == nil || !q.allows(v.ID) {
		return missing
	}
	if !s.available(v) {
		return busy
	}
	if strings.HasPrefix(action, "file.") || action == "volume.wake" {
		if out := s.admitWrite(v, 0); out.status != 0 {
			return out
		}
	}
	if action != "file.put" && action != "file.revise" && action != "volume.delete" && !decode(q.body, &struct{}{}) {
		return invalid
	}
	switch action {
	case "volume.stop":
		v.State = "stopped"
		return success(v)
	case "volume.wake":
		if !q.runnerReady {
			return fail(503, "runner_unavailable", "Check Docker and the configured local image")
		}
		v.State = "ready"
		return success(v)
	case "volume.delete":
		if v.State != "stopped" {
			return fail(409, "stop_required", "Stop the volume before deleting it")
		}
		v.State, v.DeletePending = "recovery", true
		if err := s.effect([]string{v.ID}, func() error { return s.store.Delete(v.ID) }); err != nil {
			// Keep access fenced until restart can distinguish a committed
			// rename from an untouched workspace.
			return fileError(err)
		}
		s.forgetVolume(v.ID)
		return deleted(v.ID)
	case "file.revise":
		return s.revise(q, v)
	case "file.put":
		v.changed()
		if err := s.effect([]string{v.ID}, func() error { return s.store.Put(v.ID, q.query, q.upload) }); err != nil {
			return fileError(err)
		}
		return success(map[string]any{"path": q.query, "size": q.size})
	case "snapshot.create":
		return s.snapshot(q.op, v, false)
	}
	return invalid
}

func (s *Server) forgetVolume(key string) {
	delete(s.db.Volumes, key)
	s.release(key)
	for _, d := range s.db.Credentials {
		if d.VolumeID == key {
			d.Revoked = true
		}
	}
}

func deleted(key string) reply { return success(map[string]any{"id": key, "deleted": true}) }
func (s *Server) create(q request) reply {
	if q.scope != "" {
		return denied
	}
	data := struct {
		Name string `json:"name"`
	}{q.query}
	if q.upload == nil && !decode(q.body, &data) || !validName(data.Name) {
		return invalid
	}
	if q.op.Action == "volume.create" && s.backupsLate() {
		return fail(503, "backup_lag", "New workspaces paused pending backup recovery")
	}
	if len(s.db.Volumes) >= s.cfg.Limits.Volumes {
		return fail(409, "volume_limit", "Remove an unused volume or raise the limit")
	}
	key := id("vol")
	v := &Volume{ID: key, Name: data.Name, CreatedAt: now(), State: "recovery"}
	ids := []string{key}
	var expected string
	if q.op.Action == "snapshot.restore" {
		if !s.backupOnline() {
			return backupOffline
		}
		if known := s.db.Snapshots[q.target]; known != nil {
			if known.Invalid {
				return fail(422, "backup_unverified", "Choose a verified recovery point")
			}
			expected = known.Digest
		} else if !q.admin() {
			return missing
		}
		if s.leases[q.target] {
			return busy
		}
		ids = append(ids, q.target)
	}
	if s.guard != nil {
		if q.op.Action == "volume.create" && !s.backupWritable() {
			return backupOffline
		}
		if err := s.guard.allocate(key); err != nil {
			return quotaMissing
		}
	}
	v.changed()
	s.db.Volumes[key] = v
	q.op.ResourceID = key
	began := time.Now()
	err := s.effect(ids, func() error {
		switch q.op.Action {
		case "volume.import":
			return s.store.Import(s.ctx, key, q.upload)
		case "snapshot.restore":
			return s.store.RestoreVerified(s.ctx, q.target, key, expected)
		default:
			return s.store.Create(key)
		}
	})
	if q.op.Action == "snapshot.restore" || q.op.Action == "volume.import" {
		s.metrics.restore.add(time.Since(began), err != nil)
	}
	if err != nil {
		path := s.store.Path(key)
		if _, e := os.Lstat(path); path != "" && errors.Is(e, os.ErrNotExist) {
			s.forgetVolume(key)
		}
		return fileError(err)
	}
	v.State = "stopped"
	return created(v)
}

func (s *Server) credential(q request) reply {
	if !q.admin() {
		return denied
	}
	if q.op.Action == "credential.revoke" {
		if !decode(q.body, &struct{}{}) {
			return invalid
		}
		d := s.db.Credentials[q.target]
		if d == nil {
			return missing
		}
		d.Revoked = true
		s.revokeAccess(d.ID)
		return success(d.Credential)
	}
	var data struct {
		Code     string `json:"code"`
		Name     string `json:"name"`
		TTL      int    `json:"ttlSeconds"`
		VolumeID string `json:"volumeId"`
	}
	if !decode(q.body, &data) || !validName(data.Name) || data.TTL < 60 || data.TTL > 2592000 {
		return invalid
	}
	if data.VolumeID != "" && s.db.Volumes[data.VolumeID] == nil {
		return missing
	}
	var pending *pairing
	if q.op.Action == "credential.pair" {
		s.prunePairs()
		pending = s.pairs[strings.ToUpper(data.Code)]
		if pending == nil || pending.deviceID != "" {
			return fail(410, "pairing_expired", "Request a new device code")
		}
	} else if data.Code != "" {
		return invalid
	}
	token := random(32)
	t := now()
	c := Credential{ID: id("dev"), Name: data.Name, CreatedAt: t, ExpiresAt: t.Add(time.Duration(data.TTL) * time.Second), VolumeID: data.VolumeID}
	q.op.ResourceID = c.ID
	s.db.Credentials[c.ID] = &device{c, hash([]byte(token))}
	if pending != nil {
		pending.deviceID, pending.token = c.ID, token
		return created(c)
	}
	return created(struct {
		Credential
		Token string `json:"token"`
	}{c, token})
}

func (s *Server) snapshot(op *receipt, v *Volume, auto bool) (out reply) {
	began := time.Now()
	defer func() { s.metrics.backup.add(time.Since(began), out.status != 201) }()
	if !s.backupOnline() {
		v.BackupError = "backup_offline"
		return backupOffline
	}
	if s.guard != nil {
		if s.backupWriting {
			return fail(429, "backup_busy", "Wait for the current backup to finish")
		}
		if !s.backupWritable() {
			v.BackupError = "backup_capacity"
			return storagePressure
		}
		s.backupWriting = true
		defer func() { s.backupWriting = false }()
	}
	snap := Snapshot{ID: id("snap"), VolumeID: v.ID, CreatedAt: now(), Automatic: auto, Generation: v.Generation, StateRevision: s.db.Revision + 1}
	op.ResourceID = snap.ID
	if err := s.effect([]string{v.ID, snap.ID}, func() error {
		if s.guard != nil {
			d, err := s.guard.targetDisk()
			if err != nil || !d.fits(s.guard.archiveSize()) {
				return errTarget
			}
		}
		if err := s.store.Snapshot(s.ctx, v.ID, snap.ID); err != nil {
			return err
		}
		if s.guard != nil {
			digest, err := s.store.VerifySnapshot(s.ctx, snap.ID)
			if err != nil {
				return err
			}
			snap.Digest = digest
		}
		return nil
	}); err != nil {
		v.BackupError = "snapshot_failed"
		return fileError(err)
	}
	verified := now()
	snap.VerifiedAt = &verified
	s.db.Snapshots[snap.ID] = &snap
	v.LastBackupAt = &snap.CreatedAt
	v.DirtySince = nil
	v.BackupError = ""
	return created(snap)
}

func (s *Server) removeSnapshot(key string) reply {
	if !s.backupOnline() {
		return backupOffline
	}
	snap := s.db.Snapshots[key]
	if snap == nil {
		return missing
	}
	if s.leases[key] {
		return busy
	}
	if err := s.effect([]string{key}, func() error { return s.store.DeleteSnapshot(key) }); err != nil {
		return fileError(err)
	}
	delete(s.db.Snapshots, key)
	if v := s.db.Volumes[snap.VolumeID]; v != nil {
		if v.LastBackupAt != nil && v.LastBackupAt.Equal(snap.CreatedAt) {
			v.changed()
		}
		v.LastBackupAt = nil
		for _, other := range s.db.Snapshots {
			if !other.Invalid && other.VolumeID == v.ID && (v.LastBackupAt == nil || other.CreatedAt.After(*v.LastBackupAt)) {
				v.LastBackupAt = &other.CreatedAt
			}
		}
	}
	return deleted(key)
}
