// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

// Each generation has its own directory. The encrypted catalog is written
// last. Its digest must be retained by the operator independently.
const catalog = "snap_00000000000000000000000000000000"
const metadataVolume = "vol_00000000000000000000000000000000"

var (
	digestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
	snapshotName  = regexp.MustCompile(`^snap_[0-9a-f]{32}$`)
	workspaceName = regexp.MustCompile(`^vol_[0-9a-f]{32}$`)
	errGeneration = errors.New("incomplete or inconsistent recovery generation")
	errDrain      = errors.New("drain all writers and confirm cleanup before checkpointing")
)

// Store only non-secret, portable runtime settings. Never archive the
// token, private key, listener, TLS paths or arbitrary process environment.
type runtimeSettings struct {
	Image          string
	Limits         Limits
	BackupInterval time.Duration
	Retain         int
}

func (c Config) settings() runtimeSettings {
	return runtimeSettings{c.Image, c.Limits, c.BackupInterval, c.Retain}
}

type inventory struct {
	PackedHistory  *historyCounts `json:"packedHistory,omitempty"`
	Version        int
	TakenAt        time.Time
	Revision       uint64
	BinarySHA256   string
	Image          string
	Limits         Limits
	BackupInterval time.Duration
	Retain         int
	Workspaces     map[string]string // volume ID -> generation-specific snapshot
	Objects        map[string]string // encrypted object ID -> SHA-256
}

// RecoveryReport intentionally omits identities, paths, payloads and key
// references. ElapsedMS only measures this command, not end-to-end RTO.
type RecoveryReport struct {
	CatalogVersion  int       `json:"catalogVersion"`
	CatalogSHA256   string    `json:"catalogSha256"`
	BinarySHA256    string    `json:"sourceBinarySha256"`
	Point           time.Time `json:"point"`
	Revision        uint64    `json:"revision"`
	Volumes         int       `json:"volumes"`
	Snapshots       int       `json:"snapshots"`
	ColdReceipts    int       `json:"coldReceipts"`
	Results         int       `json:"results"`
	DevicesDisabled int       `json:"devicesDisabled"`
	ElapsedMS       int64     `json:"elapsedMs"`
}

func lockOffline(dir string, fresh bool) (*os.File, error) {
	if _, err := privateDir(dir); err != nil {
		return nil, err
	}
	flags := os.O_RDWR | syscall.O_NOFOLLOW
	if fresh {
		flags |= os.O_CREATE | os.O_EXCL
	}
	f, err := os.OpenFile(filepath.Join(dir, "lock"), flags, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, errors.New("stop the service before offline recovery")
	}
	return f, nil
}

func binaryDigest() (string, error) {
	path, err := os.Executable()
	if err != nil {
		return "", err
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func recordSize(path string) (int64, error) {
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0077 != 0 ||
		fi.Sys().(*syscall.Stat_t).Nlink != 1 || fi.Size() < 0 || fi.Size() > maxHistoryRecord {
		return 0, errGeneration
	}
	return fi.Size(), nil
}

func readRecordFile(path string) ([]byte, error) {
	if _, err := recordSize(path); err != nil {
		return nil, err
	}
	return os.ReadFile(path)
}

func readDrained(dir string) (state, error) {
	var db state
	b, err := readRecordFile(filepath.Join(dir, "state.json"))
	if err != nil || !decode(b, &db) || !db.valid() {
		return db, errGeneration
	}
	for id, v := range db.Volumes {
		if v == nil || !workspaceName.MatchString(id) || v.ID != id || v.DeletePending ||
			(v.State != "ready" && v.State != "stopped") {
			return db, errDrain
		}
	}
	for id, snap := range db.Snapshots {
		if snap == nil || !snapshotName.MatchString(id) || snap.ID != id || snap.Invalid || id == catalog {
			return db, errGeneration
		}
	}
	for id, j := range db.Jobs {
		if j == nil || !jobID.MatchString(id) || j.ID != id || !j.Cleanup || j.State == "running" || j.State == "recovery" {
			return db, errDrain
		}
	}
	for id, r := range db.Receipts {
		if r == nil || !operationID.MatchString(id) || id != r.ID || r.State == "running" {
			return db, errDrain
		}
	}
	for id, d := range db.Credentials {
		if d == nil || d.ID != id {
			return db, errGeneration
		}
	}
	return db, nil
}

type checkpointReader struct {
	ctx  context.Context
	file *os.File
}

func (r checkpointReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.file.Read(p)
}

func copySnapshot(ctx context.Context, src, dst volume.Store, name, expected string) (string, error) {
	digest, err := src.VerifySnapshot(ctx, name)
	if err != nil || expected != "" && digest != expected {
		return "", errGeneration
	}
	f, err := os.OpenFile(filepath.Join(src.BackupRoot, name), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", err
	}
	defer f.Close()
	root, err := os.OpenRoot(dst.BackupRoot)
	if err != nil {
		return "", err
	}
	defer root.Close()
	if dst.CheckBackup != nil {
		if err := dst.CheckBackup(root); err != nil {
			return "", err
		}
	}
	out, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", err
	}
	if _, err = io.Copy(out, checkpointReader{ctx, f}); err == nil {
		err = out.Sync()
	}
	if e := out.Close(); err == nil {
		err = e
	}
	if err != nil {
		return "", err
	}
	dir, err := root.Open(".")
	if err != nil {
		return "", err
	}
	defer dir.Close()
	if err := dir.Sync(); err != nil {
		return "", err
	}
	if got, err := dst.VerifySnapshot(ctx, name); err != nil || got != digest {
		return "", errGeneration
	}
	return digest, nil
}

func pinnedRoot(path string) (func(*os.Root) error, error) {
	info, err := privateDir(path)
	if err != nil {
		return nil, err
	}
	return func(root *os.Root) error {
		opened, err := root.Stat(".")
		if err != nil || !os.SameFile(info, opened) {
			return errTarget
		}
		return nil
	}, nil
}

// Checkpoint requires a stopped server. No live state, signing material,
// tokens, plaintext backups or raw keys are copied into the destination.
func Checkpoint(ctx context.Context, cfg Config, out string) (RecoveryReport, error) {
	start := now()
	var report RecoveryReport
	if err := validateConfig(cfg); err != nil {
		return report, err
	}
	lock, err := lockOffline(cfg.DataDir, false)
	if err != nil {
		return report, err
	}
	defer lock.Close()
	if err := checkRestoreMarker(cfg.DataDir); err != nil {
		return report, err
	}
	db, err := readDrained(cfg.DataDir)
	if err != nil {
		return report, err
	}
	return writeGeneration(ctx, cfg, out, db, start, now(), nil)
}

// Limit the whole generation, including directory entries and file names.
// Hosts with a small descriptor limit spend at most one eighth on pinning.
const maxPinnedEntries = 128

func checkpointPinBudget() int {
	var limit syscall.Rlimit
	if syscall.Getrlimit(syscall.RLIMIT_NOFILE, &limit) != nil {
		return 0
	}
	return int(min(uint64(maxPinnedEntries), uint64(limit.Cur)/8))
}

// The first write to a workspace is allowed only after either the complete
// tree was pinned or its published archive was read back. No subsequent copy
// of that generation may reopen live files by name.
func (s *Server) allowCheckpointFiles(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.checkpoint.fileReady != nil {
		s.checkpoint.fileReady[id] = true
	}
}

// The generation directory stays pinned through all workspace verification.
// Two workers overlap storage latency. History and catalog follow only
// after both have stopped.
func (m *inventory) captureWorkspaces(ctx context.Context, volumes map[string]*Volume, dest volume.Store, live *Server) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	failed := func(err error) {
		// Another worker may still be waiting for a blocked filesystem call.
		// Stop all early admissions as soon as the first error is known.
		if live != nil {
			live.mu.Lock()
			live.checkpoint.fileReady = nil
			live.mu.Unlock()
		}
		cancel(err)
	}
	pending := make(chan string, len(volumes))
	views := make(map[string]*volume.PinnedWorkspace)
	defer func() {
		for _, view := range views {
			view.Close()
		}
	}()
	budget := checkpointPinBudget()
	for _, vol := range slices.Sorted(maps.Keys(volumes)) {
		if live != nil && budget > 0 {
			view, err := dest.PinWorkspace(ctx, vol, budget)
			if err != nil {
				return err
			}
			if view != nil {
				views[vol] = view
				budget -= view.Entries()
				live.allowCheckpointFiles(vol)
			}
		}
		pending <- vol
	}
	close(pending)
	var mu sync.Mutex
	var group sync.WaitGroup
	for range min(2, len(volumes)) {
		group.Go(func() {
			for vol := range pending {
				if ctx.Err() != nil {
					return
				}
				name := id("snap")
				var err error
				if view := views[vol]; view != nil {
					err = view.Snapshot(ctx, name)
				} else {
					err = dest.Snapshot(ctx, vol, name)
				}
				if err != nil {
					failed(err)
					return
				}
				digest, err := dest.VerifySnapshot(ctx, name)
				if err != nil {
					failed(err)
					return
				}
				if live != nil && views[vol] == nil {
					live.allowCheckpointFiles(vol)
				}
				mu.Lock()
				m.Workspaces[vol], m.Objects[name] = name, digest
				mu.Unlock()
			}
		})
	}
	group.Wait()
	return context.Cause(ctx)
}

// Both entry points hold the directory writer lock. The live path also holds
// the admission fence, and must keep using the running server's slot identities.
func writeGeneration(ctx context.Context, cfg Config, out string, db state, start, point time.Time, live *Server) (RecoveryReport, error) {
	var report RecoveryReport
	if err := ctx.Err(); err != nil {
		return report, err
	}
	if db.Runtime != nil && *db.Runtime != cfg.settings() || cfg.Production != (db.Schema == 2) || (cfg.BackupDir == "") != (db.BackupID == "") {
		return report, errors.New("supply the running service configuration")
	}
	keyPath := cfg.KeyFile
	if keyPath == "" {
		keyPath = filepath.Join(cfg.DataDir, "recovery.key")
	}
	key, err := readKey(keyPath)
	if err != nil || hash(key) != db.KeyHash {
		return report, errors.New("recovery key mismatch")
	}
	store := volume.Store{Root: filepath.Join(cfg.DataDir, "volumes"), BackupRoot: cfg.BackupDir, Key: key, MaxBytes: cfg.Limits.VolumeBytes}
	s := &Server{db: db, cfg: cfg}
	if live != nil {
		s.guard = live.guard
	}
	if cfg.Production {
		if err := Preflight(cfg); err != nil {
			return report, err
		}
		if s.guard == nil {
			s.guard = policy(cfg, db.Placements)
			if err := s.guard.loadSlots(); err != nil {
				return report, err
			}
		}
	}
	if s.guard != nil {
		store.WorkspaceRoot = s.guard.root
	}
	if cfg.BackupDir == "" {
		store.BackupRoot = filepath.Join(cfg.DataDir, "snapshots")
	} else {
		store.CheckBackup = s.checkDestination
	}
	out, err = filepath.Abs(out)
	if err != nil {
		return report, err
	}
	parent := filepath.Dir(out)
	resolved, err := filepath.EvalSymlinks(parent)
	rel, e := filepath.Rel(cfg.DataDir, out)
	if err != nil || e != nil || resolved != parent || filepath.IsLocal(rel) || cfg.Production && parent != cfg.BackupDir {
		return report, errors.New("choose a new generation directory outside state, directly on the configured mount in production")
	}
	binary, err := binaryDigest()
	if err != nil {
		return report, err
	}
	m := inventory{Version: 1, TakenAt: point, Revision: db.Revision, BinarySHA256: binary,
		Image: cfg.Image, Limits: cfg.Limits, BackupInterval: cfg.BackupInterval, Retain: cfg.Retain,
		Workspaces: map[string]string{}, Objects: map[string]string{}}
	// Refuse a known staging shortfall before creating a generation or
	// copying any workspace. The cold indexes stay frozen through the copy.
	stage, err := s.planCheckpointHistory(ctx, m)
	if err != nil {
		return report, err
	}
	if err := ctx.Err(); err != nil {
		return report, err
	}
	owner := s
	if live != nil {
		owner = live
	}
	if owner.guard != nil {
		if err := owner.holdStage(&stage); err != nil {
			return report, err
		}
		defer owner.releaseStage()
	}
	base, err := os.OpenRoot(parent)
	if err != nil {
		return report, err
	}
	defer base.Close()
	// A fresh sample is required before reopening any volume. During long
	// copies refresh it at progress boundaries, never under the metadata lock.
	checkTarget := func(force bool) error {
		if parent != cfg.BackupDir {
			return nil
		}
		if !force {
			if live == nil || live.guard == nil {
				return nil
			}
			if last := live.guard.target.Load(); last != nil && time.Since(last.checked) < 30*time.Second {
				return nil
			}
		}
		target, err := s.observeDestination(base)
		if err == nil && live != nil && live.guard != nil {
			live.guard.target.Store(&target)
		}
		return err
	}
	if err := checkTarget(true); err != nil {
		return report, err
	}
	if err := base.Mkdir(filepath.Base(out), 0700); err != nil {
		return report, err
	}
	dest := store
	dest.BackupRoot = out
	pinned, err := pinnedRoot(out)
	if err != nil {
		return report, err
	}
	// Compare the opened generation against the original parent as well
	// as its path. Detect detached targets before accepting the catalog.
	dest.CheckBackup = func(root *os.Root) error {
		info, err := base.Lstat(filepath.Base(out))
		current, e := root.Stat(".")
		if err != nil || e != nil || !os.SameFile(info, current) {
			return errTarget
		}
		return pinned(root)
	}
	if err := m.captureWorkspaces(ctx, db.Volumes, dest, live); err != nil {
		return report, err
	}
	if err := checkTarget(false); err != nil {
		return report, err
	}
	for name, snap := range db.Snapshots {
		digest, err := copySnapshot(ctx, store, dest, name, snap.Digest)
		if err != nil {
			return report, err
		}
		m.Objects[name] = digest
		if err := checkTarget(false); err != nil {
			return report, err
		}
	}
	// A long snapshot copy can outlast the original free-space sample.
	if owner.guard != nil {
		if err := owner.checkStage(); err != nil {
			return report, err
		}
	}
	tmp, err := os.MkdirTemp(filepath.Join(cfg.DataDir, "spool"), "checkpoint-")
	if err != nil {
		return report, err
	}
	defer os.RemoveAll(tmp)
	meta := volume.Store{Root: tmp, Key: key, MaxBytes: maxCatalogBytes, BackupRoot: out, CheckBackup: dest.CheckBackup}
	if err := meta.Create(metadataVolume); err != nil {
		return report, err
	}
	dir := meta.Path(metadataVolume)
	if stage.packed {
		counts, err := packHistory(ctx, cfg.DataDir, dir, db)
		if err != nil {
			return report, err
		}
		m.Version, m.PackedHistory = 2, &counts
		report.ColdReceipts, report.Results = counts.Receipts, counts.Results
	} else if err := materializeHistory(ctx, cfg.DataDir, dir, db, nil, false, &report); err != nil {
		return report, err
	}
	if err := atomicWrite(filepath.Join(dir, "state.json"), encode(db)); err != nil {
		return report, err
	}
	if err := atomicWrite(filepath.Join(dir, "manifest.json"), encode(m)); err != nil {
		return report, err
	}
	if err := meta.Snapshot(ctx, metadataVolume, catalog); err != nil {
		return report, err
	}
	digest, err := meta.VerifySnapshot(ctx, catalog)
	if err != nil {
		return report, err
	}
	d, err := base.Open(".")
	if err != nil {
		return report, err
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		return report, err
	}
	var target destination
	if parent == cfg.BackupDir {
		target, err = s.observeDestination(base)
		if err != nil {
			return report, err
		}
	}
	final, err := os.OpenRoot(out)
	if err != nil {
		return report, err
	}
	defer final.Close()
	if err := dest.CheckBackup(final); err != nil {
		return report, err
	}
	if err := ctx.Err(); err != nil {
		return report, err
	}
	// Sweeps pause during a checkpoint. A long copy can outlive the
	// admission sample or consume the space it recorded. Reuse the last
	// verified observation, without an additional NFS call under the lock.
	if live != nil && live.guard != nil && parent == cfg.BackupDir {
		live.guard.target.Store(&target)
	}
	report.complete(m, digest, db, start)
	return report, nil
}

func (r *RecoveryReport) complete(m inventory, digest string, db state, start time.Time) {
	r.CatalogVersion = m.Version
	r.CatalogSHA256, r.BinarySHA256, r.Point, r.Revision = digest, m.BinarySHA256, m.TakenAt, m.Revision
	r.Volumes, r.Snapshots, r.ElapsedMS = len(db.Volumes), len(db.Snapshots), time.Since(start).Milliseconds()
}

func (m inventory) validate(db state) error {
	switch m.Version {
	case 1:
		if m.PackedHistory != nil {
			return errGeneration
		}
	case 2:
		if !m.PackedHistory.valid() || m.PackedHistory.ExpandedBytes == 0 || int64(m.PackedHistory.Results) != db.Usage.Completed {
			return errGeneration
		}
	default:
		return errGeneration
	}
	if m.TakenAt.IsZero() || !digestPattern.MatchString(m.BinarySHA256) || m.Revision != db.Revision ||
		len(m.Workspaces) != len(db.Volumes) || len(m.Objects) != len(db.Volumes)+len(db.Snapshots) {
		return errGeneration
	}
	seen := map[string]bool{catalog: true}
	for id := range db.Snapshots {
		seen[id] = true
	}
	for id := range db.Volumes {
		name := m.Workspaces[id]
		if !snapshotName.MatchString(name) || seen[name] {
			return errGeneration
		}
		seen[name] = true
	}
	delete(seen, catalog)
	for name := range seen {
		if !digestPattern.MatchString(m.Objects[name]) {
			return fmt.Errorf("manifest: %w", errGeneration)
		}
	}
	return nil
}
