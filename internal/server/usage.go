// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"os"
	"path/filepath"
	"time"
)

// Count once when ownership of the finished job is settled. Allocation time
// measures wall time multiplied by requested vCPUs, never actual CPU usage.
type Usage struct {
	Completed      int64 `json:"completed"`
	Succeeded      int64 `json:"succeeded"`
	Interrupted    int64 `json:"interrupted"`
	WallMS         int64 `json:"wallMs"`
	AllocatedCPUms int64 `json:"allocatedCpuMs"`
}

func (s *Server) measure(j Job) {
	if !j.Cleanup || j.FinishedAt == nil {
		return
	}
	u := &s.db.Usage
	u.Completed++
	if j.State == "succeeded" {
		u.Succeeded++
	}
	if j.State == "interrupted" {
		u.Interrupted++
		return
	}
	ms := max(j.FinishedAt.Sub(j.CreatedAt).Milliseconds(), 0)
	u.WallMS += ms
	u.AllocatedCPUms += ms * int64(j.CPUs)
}
func (s *Server) usage() reply {
	var running, fenced, dirty, late, failed int
	for _, j := range s.db.Jobs {
		switch j.State {
		case "running":
			running++
		case "recovery":
			fenced++
		}
	}
	for _, v := range s.db.Volumes {
		if v.BackupError != "" {
			failed++
		}
		if v.DirtySince != nil {
			dirty++
			if time.Since(*v.DirtySince) >= 10*time.Minute {
				late++
			}
		}
	}
	return success(map[string]any{
		"jobs": s.db.Usage, "running": running, "cleanupPending": fenced, "volumes": len(s.db.Volumes),
		"snapshots": len(s.db.Snapshots), "changedVolumes": dirty, "backupWarnings": late, "backupErrors": failed,
		"backupConfigured": s.cfg.BackupDir != "", "backupOnline": s.cfg.BackupDir != "" && s.backupOnline(),
		"admissionPaused": s.checkpoint.done != nil || s.backupsLate() || s.guard != nil && (!s.backupWritable() || !s.guard.localCapacity(s.transferBytes)),
		"operator":        s.diagnostics(),
	})
}

func (v *Volume) changed() {
	v.Generation++
	if v.DirtySince == nil {
		t := now()
		v.DirtySince = &t
	}
}
func (s *Server) backupsLate() bool {
	if s.cfg.BackupDir == "" {
		return false
	}
	for _, v := range s.db.Volumes {
		if v.DirtySince != nil && time.Since(*v.DirtySince) >= protectionWindow {
			return true
		}
	}
	return false
}

// Identify the mounted backup destination. A lost mount must not silently
// redirect automatic snapshots to the disk underneath the mount point.
const storeMarker = ".sandbox-backup-id"

func (s *Server) bindBackup(root string) error {
	if s.db.BackupID != "" {
		return nil
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() {
		return errors.New("create or mount the backup directory first")
	}
	marker, err := secret(filepath.Join(root, storeMarker), !s.cfg.Production)
	if err != nil {
		return err
	}
	s.db.BackupID = marker
	return nil
}
func (s *Server) backupOnline() bool {
	if s.guard != nil {
		last := s.guard.target.Load()
		return last != nil && last.online && time.Since(last.checked) <= 90*time.Second
	}
	if s.cfg.BackupDir == "" {
		return s.db.BackupID == ""
	}
	marker, err := secret(filepath.Join(s.store.BackupRoot, storeMarker), false)
	return err == nil && marker == s.db.BackupID
}

func (s *Server) backupWritable() bool {
	if s.guard == nil {
		return s.backupOnline()
	}
	last := s.guard.target.Load()
	return last != nil && last.online && time.Since(last.checked) <= 90*time.Second &&
		(disk{available: last.available, free: last.free}).fits(s.guard.archiveSize())
}

var backupOffline = fail(503, "backup_offline", "Reconnect the configured backup directory")
