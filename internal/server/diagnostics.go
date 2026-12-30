// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"sync/atomic"
	"time"
)

// Bounded process counters. Never use a URL, argument, object ID, caller or
// filesystem path as a metric label. Durable job counts live in Usage.
type timing struct {
	count, failures, total, peak atomic.Int64
}

func (t *timing) add(elapsed time.Duration, failed bool) {
	t.count.Add(1)
	if failed {
		t.failures.Add(1)
	}
	n := elapsed.Microseconds()
	t.total.Add(n)
	for old := t.peak.Load(); old < n; old = t.peak.Load() {
		if t.peak.CompareAndSwap(old, n) {
			break
		}
	}
}

func (t *timing) summary() map[string]int64 {
	return map[string]int64{"count": t.count.Load(), "errors": t.failures.Load(), "totalUs": t.total.Load(), "maxUs": t.peak.Load()}
}

type measurements struct {
	api, commit, backup, restore, checkpoint timing
	startup, refused                         atomic.Int64
}

func (m *measurements) observe(start time.Time, result *reply) {
	m.api.add(time.Since(start), result.status >= 400)
	if result.status == 429 {
		m.refused.Add(1)
	}
}

func (s *Server) diagnostics() map[string]any {
	var recovery, fenced, invalid int
	var oldest int64
	var latest *time.Time
	for _, v := range s.db.Volumes {
		if v.State == "recovery" {
			recovery++
		}
		if v.DirtySince != nil {
			age := time.Since(*v.DirtySince)
			oldest = max(oldest, int64(age/time.Second))
			if s.guard != nil && (age >= writeWindow || age < 0) {
				fenced++
			}
		}
	}
	for _, snap := range s.db.Snapshots {
		if snap.Invalid {
			invalid++
			continue
		}
		if snap.VerifiedAt != nil && (latest == nil || snap.VerifiedAt.After(*latest)) {
			latest = snap.VerifiedAt
		}
	}
	m := &s.metrics
	out := map[string]any{
		"production": s.guard != nil, "startupUs": m.startup.Load(), "api": m.api.summary(), "commit": m.commit.summary(),
		"snapshot": m.backup.summary(), "restore": m.restore.summary(), "overload": m.refused.Load(),
		"recoveryVolumes": recovery, "writeWindowExpired": fenced, "oldestChangeSeconds": oldest,
		"invalidSnapshots": invalid, "lastSnapshotReadbackAt": latest, "transfers": s.transfers,
		"reservedTransferBytes": s.transferBytes, "stateRevision": s.db.Revision,
	}
	if s.checkpoint.phase != "" {
		out["checkpointPhase"] = s.checkpoint.phase
	}
	if !s.checkpoint.verifiedPoint.IsZero() {
		out["lastCheckpointPoint"] = s.checkpoint.verifiedPoint
	}
	if s.checkpoint.done != nil || m.checkpoint.count.Load() > 0 {
		out["checkpoint"] = m.checkpoint.summary()
		out["lastCheckpointFailed"] = s.checkpoint.lastFailed
	}
	if s.guard != nil {
		out["localCapacity"] = s.guard.localCapacity(s.transferBytes)
		out["assignedSlots"] = len(s.guard.placement)
		out["backupWritable"] = s.backupWritable()
		out["unavailableSlots"] = s.guard.count() - len(s.guard.devices)
		out["totalSlots"] = s.guard.count()
		if target := s.guard.target.Load(); target != nil {
			out["backupCheckedAt"] = target.checked
			out["backupFreeBytes"] = target.available
			out["backupFreeInodes"] = target.free
		}
	}
	return out
}
