// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

var errIncompleteRestore = errors.New("restore is incomplete, preserve the destination and retry in a fresh directory")

// Legacy state may lack a marker. Refuse a recovery tree even if the state
// rename succeeded but its directory sync failed. The writer lock serializes
// startup and checkpointing with the final marker replacement.
func checkRestoreMarker(dir string) error {
	path := filepath.Join(dir, "initialized")
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() != 2 {
		return errIncompleteRestore
	}
	b, err := os.ReadFile(path)
	if err != nil || string(b) != "1\n" {
		return errIncompleteRestore
	}
	return nil
}

// RestoreCheckpoint never merges state or grants. Preserve a failed or
// uncertain destination for diagnosis and retry in a fresh directory.
func RestoreCheckpoint(ctx context.Context, cfg Config, from, expected, only string) (RecoveryReport, error) {
	var report RecoveryReport
	start := now()
	if err := validateConfig(cfg); err != nil {
		return report, err
	}
	if !digestPattern.MatchString(expected) || only != "" && !workspaceName.MatchString(only) {
		return report, errors.New("supply an independently retained catalog SHA-256 and a valid volume ID if selecting a single volume")
	}
	key, err := readKey(cfg.KeyFile)
	if err != nil {
		return report, errors.New("retrieve the private recovery key separately and supply -key-file")
	}
	from, err = filepath.Abs(from)
	if err != nil {
		return report, err
	}
	check, err := pinnedRoot(from)
	if err != nil {
		return report, err
	}
	if cfg.Production {
		if err := Preflight(cfg); err != nil {
			return report, err
		}
	} else if err := os.Mkdir(cfg.DataDir, 0700); err != nil && !os.IsExist(err) {
		return report, err
	}
	entries, err := os.ReadDir(cfg.DataDir)
	if err != nil {
		return report, err
	}
	for _, entry := range entries {
		if !cfg.Production || !entry.IsDir() || entry.Name() != "volumes" && entry.Name() != "spool" {
			return report, errors.New("restore requires a fresh private data directory")
		}
	}
	lock, err := lockOffline(cfg.DataDir, true)
	if err != nil {
		return report, err
	}
	defer lock.Close()
	if err := atomicWrite(filepath.Join(cfg.DataDir, "initialized"), []byte("recovering\n")); err != nil {
		return report, err
	}
	// Local restores start with an empty data directory. Offline checkpoints
	// need spool even if Open has never run. Production provisions it separately.
	if !cfg.Production {
		if err := os.Mkdir(filepath.Join(cfg.DataDir, "spool"), 0700); err != nil {
			return report, err
		}
	}
	tmp, err := os.MkdirTemp(cfg.DataDir, ".restore-")
	if err != nil {
		return report, err
	}
	defer os.RemoveAll(tmp)
	meta := volume.Store{Root: tmp, BackupRoot: from, CheckBackup: check, Key: key, MaxBytes: 1 << 40}
	if err := meta.RestoreVerified(ctx, catalog, metadataVolume, expected); err != nil {
		return report, errGeneration
	}
	dir := meta.Path(metadataVolume)
	db, err := readDrained(dir)
	if err != nil || db.KeyHash != hash(key) {
		return report, errGeneration
	}
	var m inventory
	b, err := readRecordFile(filepath.Join(dir, "manifest.json"))
	if err != nil || !decode(b, &m) || m.validate(db) != nil {
		return report, errGeneration
	}
	objects := m.Workspaces
	if only != "" {
		old := db.Volumes[only]
		if old == nil {
			return report, errors.New("selected volume is absent from this generation")
		}
		v := *old
		v.ID = id("vol")
		objects = map[string]string{v.ID: m.Workspaces[only]}
		db = state{Volumes: map[string]*Volume{v.ID: &v}, KeyHash: db.KeyHash, Credentials: map[string]*device{},
			Snapshots: map[string]*Snapshot{}, Jobs: map[string]*Job{}, Receipts: map[string]*receipt{}}
	}
	if len(db.Volumes) > cfg.Limits.Volumes {
		return report, errors.New("increase destination volume count")
	}
	db.Schema, db.Placements, db.BackupSource, db.BackupID = 1, nil, "", ""
	s := &Server{db: db, cfg: cfg}
	src := volume.Store{Root: filepath.Join(cfg.DataDir, "volumes"), Key: key, MaxBytes: cfg.Limits.VolumeBytes, BackupRoot: from, CheckBackup: check}
	if cfg.Production {
		s.db.Schema, s.db.Placements, s.db.BackupSource = 2, map[string]int{}, cfg.BackupSource
		s.guard = policy(cfg, s.db.Placements)
		if err := s.guard.loadSlots(); err != nil {
			return report, err
		}
		src.WorkspaceRoot = s.guard.root
	}
	dst := src
	dst.BackupRoot = cfg.BackupDir
	if dst.BackupRoot == "" {
		dst.BackupRoot = filepath.Join(cfg.DataDir, "snapshots")
		if err := os.Mkdir(dst.BackupRoot, 0700); err != nil {
			return report, err
		}
		dst.CheckBackup, err = pinnedRoot(dst.BackupRoot)
		if err != nil {
			return report, err
		}
	} else {
		if _, err := privateDir(dst.BackupRoot); err != nil {
			return report, err
		}
		rel, e := filepath.Rel(cfg.DataDir, dst.BackupRoot)
		if e != nil || filepath.IsLocal(rel) {
			return report, errTarget
		}
		items, err := os.ReadDir(dst.BackupRoot)
		if err != nil || len(items) > 1 || len(items) == 1 && items[0].Name() != storeMarker {
			return report, errors.New("restore requires a fresh backup target")
		}
		if err := s.bindBackup(dst.BackupRoot); err != nil {
			return report, err
		}
		dst.CheckBackup = s.checkDestination
	}
	if only == "" {
		if s.guard != nil {
			if err := s.guard.checkHistorySpace(dir, m.PackedHistory); err != nil {
				return report, err
			}
		}
		if err := materializeHistory(ctx, dir, cfg.DataDir, s.db, m.PackedHistory, true, &report); err != nil {
			return report, err
		}
		for _, d := range s.db.Credentials {
			d.Revoked = true
			d.Hash = ""
			report.DevicesDisabled++
		}
		for name := range s.db.Snapshots {
			if _, err := copySnapshot(ctx, src, dst, name, m.Objects[name]); err != nil {
				return report, err
			}
		}
	} else {
		// A single-volume restore intentionally has no prior history. Create
		// both empty stores before publishing state so offline diagnostics and
		// a subsequent checkpoint work even before the first service start.
		for _, name := range []string{"receipts", "results"} {
			if err := os.Mkdir(filepath.Join(cfg.DataDir, name), 0700); err != nil {
				return report, err
			}
		}
	}
	for vol, obj := range objects {
		if s.guard != nil {
			if err := s.guard.allocate(vol); err != nil {
				return report, err
			}
		}
		if err := src.RestoreVerified(ctx, obj, vol, m.Objects[obj]); err != nil {
			return report, err
		}
		v := s.db.Volumes[vol]
		v.State, v.LastBackupAt, v.DirtySince, v.BackupError = "stopped", nil, nil, ""
		v.changed()
	}
	if err := ctx.Err(); err != nil {
		return report, err
	}
	// Keep the recovering marker until all state is durable. Never restore
	// admin.token or make an old token valid.
	if err := atomicWrite(filepath.Join(cfg.DataDir, "admin.token"), []byte(random(32)+"\n")); err != nil {
		return report, err
	}
	settings := cfg.settings()
	s.db.Runtime = &settings
	if err := s.save(); err != nil {
		return report, err
	}
	if err := atomicWrite(filepath.Join(cfg.DataDir, "initialized"), []byte("1\n")); err != nil {
		return report, errors.New("restore publication uncertain, isolate this destination and verify a fresh recovery before starting")
	}
	report.complete(m, expected, s.db, start)
	return report, nil
}
