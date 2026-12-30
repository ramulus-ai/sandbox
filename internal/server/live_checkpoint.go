// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

const (
	draining = "draining"
	copying  = "copying"

	// Reserve at most one archival batch of extra hot receipts per copy.
	checkpointFileLimit = 64
)

var (
	checkpointName    = regexp.MustCompile(`^checkpoint-[0-9a-f]{32}$`)
	checkpointBusy    = fail(429, "checkpoint_busy", "Wait for the whole-service backup to finish")
	errCheckpointBusy = errors.New("a whole-service backup is already in progress")
)

// Protected by Server.mu. Only the operator can request a full generation.
// No client request supplies a destination, changes retention or starts a copy.
type checkpointState struct {
	stage         *checkpointStage
	phase         string
	done          chan struct{}
	verifiedPoint time.Time
	lastFailed    bool
	fileReady     map[string]bool
	fileWrites    int
	copyDone      <-chan struct{}
}

func fileWrite(action string) bool {
	return action == "file.put" || action == "file.revise"
}

func (s *Server) checkpointBlocks(action string, q request) bool {
	c := &s.checkpoint
	if c.done == nil || action == "credential.revoke" && q.admin() {
		return false
	}
	if c.phase == copying && fileWrite(action) {
		// Replays return before this check. Keep the cold indexes immutable
		// and leave room for revocations even if the copy stalls.
		if !q.allows(q.target) || !c.fileReady[q.target] || c.fileWrites >= checkpointFileLimit ||
			len(s.db.Receipts) >= hotReceiptLimit+checkpointFileLimit {
			return true
		}
		select {
		case <-c.copyDone:
			return true
		default:
			return s.guard != nil && !s.backupWritable()
		}
	}
	if c.phase == draining {
		// Existing jobs may finish normally or be stopped by their owner.
		switch action {
		case "job.cancel", "job.input", "job.pty", "job.preview", "job.preview.revoke":
			return false
		}
	}
	return true
}

// LiveCheckpoint keeps the current writer lock. Freeze admission before
// waiting for admitted effects, then capture one durable revision. Allow
// bounded atomic replacements only once the original workspace is isolated.
// All prior devices are disabled on restore, including post-point revocations.
func (s *Server) LiveCheckpoint(ctx context.Context, generation string) (report RecoveryReport, err error) {
	start := now()
	if !checkpointName.MatchString(generation) || s.cfg.BackupDir == "" {
		return report, errTarget
	}
	s.mu.Lock()
	if s.checkpoint.done != nil {
		s.mu.Unlock()
		return report, errCheckpointBusy
	}
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		return report, err
	}
	if s.ctx.Err() != nil {
		s.mu.Unlock()
		return report, context.Canceled
	}
	s.checkpoint.phase, s.checkpoint.done = draining, make(chan struct{})
	s.mu.Unlock()
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(s.ctx, cancel)
	defer func() {
		stop()
		cancel()
		s.mu.Lock()
		defer s.mu.Unlock()
		s.checkpoint.lastFailed = err != nil
		if err == nil {
			s.checkpoint.verifiedPoint = report.Point
		} else if s.guard != nil && s.checkpoint.phase == copying {
			// Even a generic I/O error can mean a lost mount or a partially
			// written generation. Require a fresh probe before admitting writes.
			s.guard.target.Store(nil)
		}
		s.metrics.checkpoint.add(time.Since(start), err != nil)
		close(s.checkpoint.done)
		s.checkpoint.phase, s.checkpoint.done = "", nil
		s.checkpoint.fileReady, s.checkpoint.copyDone, s.checkpoint.fileWrites = nil, nil, 0
	}()

	db, point, err := s.waitForWriters(ctx)
	if err != nil {
		return report, err
	}
	cfg := s.cfg
	cfg.BackupDir = s.store.BackupRoot
	return writeGeneration(ctx, cfg, filepath.Join(cfg.BackupDir, generation), db, start, point, s)
}

// A file mutation can be outside mu with a running receipt. A job can still
// own its workspace after exit while cleanup or publication is in progress.
func (s *Server) waitForWriters(ctx context.Context) (state, time.Time, error) {
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	s.mu.Lock()
	defer s.mu.Unlock()
	for {
		if err := ctx.Err(); err != nil {
			return state{}, time.Time{}, err
		}
		if s.fault != nil || s.ctx.Err() != nil {
			return state{}, time.Time{}, errDrain
		}
		if !s.sweeping && len(s.jobs) == 0 && !s.hasRunningReceipt() {
			break
		}
		s.mu.Unlock()
		select {
		case <-ctx.Done():
		case <-tick.C:
		}
		s.mu.Lock()
	}

	// Only read local metadata under mu. No network or workspace I/O.
	dir := s.cfg.DataDir
	held, err := s.lock.Stat()
	current, e := os.Lstat(filepath.Join(dir, "lock"))
	if err != nil || e != nil || !os.SameFile(held, current) {
		return state{}, time.Time{}, errGeneration
	}
	if err := checkRestoreMarker(dir); err != nil {
		return state{}, time.Time{}, err
	}
	db, err := readDrained(dir)
	if err != nil {
		return state{}, time.Time{}, err
	}
	if db.Revision != s.db.Revision || db.BackupID != s.db.BackupID || db.KeyHash != s.db.KeyHash {
		return state{}, time.Time{}, errGeneration
	}
	s.checkpoint.phase = copying
	s.checkpoint.copyDone = ctx.Done()
	s.checkpoint.fileReady = make(map[string]bool)
	return db, now(), nil
}

func (s *Server) hasRunningReceipt() bool {
	for _, op := range s.db.Receipts {
		if op.State == "running" {
			return true
		}
	}
	return false
}

// CheckpointFailure reports only bounded operator-facing categories.
func CheckpointFailure(err error) string {
	switch {
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, errTarget):
		return "backup target or key"
	case errors.Is(err, errCapacity):
		return "capacity"
	case errors.Is(err, errDrain):
		return "unsettled state"
	case errors.Is(err, errSlot):
		return "workspace mount"
	case errors.Is(err, errGeneration):
		return "inconsistent generation"
	default:
		return "check storage and diagnostics"
	}
}
