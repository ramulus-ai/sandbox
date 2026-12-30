// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
	"github.com/ramulus-ai/sandbox/internal/volume"
)

type Limits struct {
	CPUs           int   `json:"cpus"`
	MemoryMB       int   `json:"memoryMB"`
	TimeoutSeconds int   `json:"timeoutSeconds"`
	OutputBytes    int   `json:"outputBytes"`
	VolumeBytes    int64 `json:"volumeBytes"`
	Concurrent     int   `json:"concurrent"`
	Volumes        int   `json:"volumes"`
}

type Config struct {
	Production                         bool
	BackupSource                       string
	TemplatesFile                      string
	TemplateFetchIP                    string
	DisableFileRevisions               bool
	DataDir, BackupDir, KeyFile, Image string
	PTY                                bool
	PreviewListen                      string
	PreviewPorts                       []int
	Limits                             Limits
	BackupInterval                     time.Duration
	Retain                             int
}

func Defaults() Config {
	return Config{Image: "alpine:3.22", Limits: Limits{CPUs: 1, MemoryMB: 512, TimeoutSeconds: 300, OutputBytes: 65536, VolumeBytes: 1 << 30, Concurrent: 2, Volumes: 32}, BackupInterval: 5 * time.Minute, Retain: 4}
}

type Volume struct {
	Generation   uint64 `json:"generation,omitempty"`
	StorageError bool   `json:"storageError,omitempty"`

	FileEpoch     string     `json:"fileEpoch,omitempty"`
	DeletePending bool       `json:"deletePending,omitempty"`
	DirtySince    *time.Time `json:"dirtySince,omitempty"`
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	CreatedAt     time.Time  `json:"createdAt"`
	State         string     `json:"state"`
	LastBackupAt  *time.Time `json:"lastBackupAt,omitempty"`
	BackupError   string     `json:"backupError,omitempty"`
}
type Snapshot struct {
	Generation    uint64     `json:"generation,omitempty"`
	StateRevision uint64     `json:"stateRevision,omitempty"`
	VerifiedAt    *time.Time `json:"verifiedAt,omitempty"`
	Digest        string     `json:"sha256,omitempty"`
	Invalid       bool       `json:"invalid,omitempty"`

	ID        string    `json:"id"`
	VolumeID  string    `json:"volumeId"`
	CreatedAt time.Time `json:"createdAt"`
	Automatic bool      `json:"automatic"`
}
type Credential struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	Revoked   bool      `json:"revoked"`
	VolumeID  string    `json:"volumeId,omitempty"`
}
type device struct {
	Credential
	Hash string `json:"hash"`
}
type Job struct {
	InputSHA256     string `json:"inputSHA256,omitempty"`
	TemplateID      string `json:"templateId,omitempty"`
	TemplateVersion string `json:"templateVersion,omitempty"`

	ID             string     `json:"id"`
	OperationID    string     `json:"operationId"`
	VolumeID       string     `json:"volumeId,omitempty"`
	CreatedAt      time.Time  `json:"createdAt"`
	FinishedAt     *time.Time `json:"finishedAt,omitempty"`
	State          string     `json:"state"`
	ExitCode       int        `json:"exitCode"`
	Stdout         string     `json:"stdout"`
	Stderr         string     `json:"stderr"`
	Truncated      bool       `json:"truncated"`
	Error          string     `json:"error,omitempty"`
	Cleanup        bool       `json:"cleanup"`
	Image          string     `json:"image"`
	CPUs           int        `json:"cpus"`
	MemoryMB       int        `json:"memoryMB"`
	TimeoutSeconds int        `json:"timeoutSeconds"`
	Network        string     `json:"network"`
}
type Operation struct {
	ID         string     `json:"id"`
	Action     string     `json:"action"`
	ResourceID string     `json:"resourceId"`
	State      string     `json:"state"`
	CreatedAt  time.Time  `json:"createdAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
	Error      string     `json:"error,omitempty"`
}
type receipt struct {
	Operation
	ETag                        string `json:",omitempty"`
	Actor, KeyHash, Fingerprint string
	Status                      int
	Response                    json.RawMessage
}
type state struct {
	Runtime      *runtimeSettings `json:",omitempty"`
	Placements   map[string]int
	BackupSource string            `json:",omitempty"`
	Revision     uint64            `json:",omitempty"`
	TemplatePins map[string]string `json:",omitempty"`

	Usage       Usage
	BackupID    string
	Schema      int
	KeyHash     string
	Volumes     map[string]*Volume
	Snapshots   map[string]*Snapshot
	Credentials map[string]*device
	Jobs        map[string]*Job
	Receipts    map[string]*receipt
}
type Backend interface {
	Check(context.Context) error
	Run(context.Context, runner.Spec) (runner.Result, error)
	Cleanup(context.Context, string) error
}
type Server struct {
	checkpoint    checkpointState
	sweeping      bool
	guard         *protection
	backupWriting bool
	metrics       measurements
	transferBytes uint64
	transfers     int

	templates []approval
	origin    inputOrigin
	probeMu   sync.Mutex
	probe     *readiness
	shells    map[string]*terminal
	pairs     map[string]*pairing
	mu        sync.Mutex
	cfg       Config
	db        state
	store     volume.Store
	backend   Backend
	adminHash string
	lock      *os.File
	ctx       context.Context
	cancel    context.CancelFunc
	wg        sync.WaitGroup
	jobs      map[string]*jobRuntime
	leases    map[string]bool
	fault     error
}

func now() time.Time          { return time.Now().UTC() }
func random(n int) string     { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }
func id(prefix string) string { return prefix + "_" + random(16) }
func hash(b []byte) string    { return fmt.Sprintf("%x", sha256.Sum256(b)) }

// Commit by replacement in the same directory. Sync the parent to make the
// rename durable before acknowledging any completed operation.
func atomicWrite(path string, b []byte) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".commit-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
func secret(path string, create bool) (string, error) {
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 128 {
			return "", fmt.Errorf("require regular private file %s (chmod 600)", path)
		}
	} else if create && errors.Is(err, os.ErrNotExist) {
		if err := atomicWrite(path, []byte(random(32)+"\n")); err != nil {
			return "", err
		}
	} else {
		return "", err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	value := strings.TrimSpace(string(b))
	if _, err := hex.DecodeString(value); err != nil || len(value) != 64 {
		return "", fmt.Errorf("expected 32 hex-encoded bytes in %s", path)
	}
	return value, nil
}

func readKey(path string) ([]byte, error) {
	raw, err := secret(path, false)
	if err != nil {
		return nil, err
	}
	return hex.DecodeString(raw)
}

func validateConfig(cfg Config) error {
	l := cfg.Limits
	if cfg.DataDir == "" || cfg.Image == "" || l.CPUs < 1 || l.MemoryMB < 32 || l.TimeoutSeconds < 1 || l.TimeoutSeconds > 86400 || l.OutputBytes < 1 || l.Concurrent < 1 || l.VolumeBytes < 1 || l.VolumeBytes > 1<<40 || l.Volumes < 1 || cfg.Retain < 1 || cfg.BackupInterval < time.Second {
		return errors.New("invalid server configuration")
	}
	if cfg.Production {
		return policy(cfg, nil).checkConfig()
	}
	return nil
}

func Open(cfg Config, backend Backend) (*Server, error) {
	began := time.Now()
	if err := cfg.validatePreview(backend); err != nil {
		return nil, err
	}
	if err := validateConfig(cfg); err != nil {
		return nil, err
	}
	if backend == nil {
		return nil, errors.New("missing execution backend")
	}
	l := cfg.Limits
	templates, err := loadTemplates(cfg)
	if err != nil {
		return nil, err
	}
	if _, ok := backend.(templateBackend); !ok && len(templates) != 0 {
		return nil, errors.New("managed templates unavailable on this backend")
	}
	data, err := filepath.Abs(cfg.DataDir)
	if err != nil {
		return nil, err
	}
	if cfg.Production {
		if _, err = privateDir(data); err != nil {
			return nil, err
		}
	} else if err = os.MkdirAll(data, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(data)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("use a dedicated, private data directory (chmod 700)")
	}
	cfg.DataDir = data
	lock, err := os.OpenFile(filepath.Join(data, "lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("data directory already in use: %w", err)
	}
	ok := false
	defer func() {
		if !ok {
			lock.Close()
		}
	}()
	if err := checkRestoreMarker(data); err != nil {
		return nil, err
	}
	s := &Server{cfg: cfg, lock: lock, backend: backend, templates: templates, jobs: map[string]*jobRuntime{}, leases: map[string]bool{}}
	b, err := os.ReadFile(filepath.Join(data, "state.json"))
	fresh := errors.Is(err, os.ErrNotExist)
	if fresh {
		if _, e := os.Stat(filepath.Join(data, "initialized")); !errors.Is(e, os.ErrNotExist) {
			return nil, errors.New("missing state, refusing to reinitialize")
		}
		s.db = state{Schema: 1, Volumes: map[string]*Volume{}, Snapshots: map[string]*Snapshot{}, Credentials: map[string]*device{}, Jobs: map[string]*Job{}, Receipts: map[string]*receipt{}}
	} else {
		if err != nil {
			return nil, err
		}
		if err = json.Unmarshal(b, &s.db); err != nil {
			return nil, err
		}
		if !s.db.valid() {
			return nil, errors.New("unsupported or incomplete state")
		}
	}
	if cfg.Production {
		if fresh {
			s.db.Schema, s.db.Placements, s.db.BackupSource = 2, map[string]int{}, cfg.BackupSource
			if err := Preflight(cfg); err != nil {
				return nil, err
			}
		}
		if s.db.Schema != 2 || s.db.BackupSource != cfg.BackupSource {
			return nil, errors.New("production storage layout or backup source changed, restore a verified generation into fresh storage")
		}
		s.guard = policy(cfg, s.db.Placements)
		if err := s.guard.loadSlots(); err != nil && (fresh || !errors.Is(err, errSlot)) {
			return nil, err
		}
	} else if s.db.Schema != 1 {
		return nil, errors.New("production storage requires -production")
	}
	if err := s.pinTemplates(); err != nil {
		return nil, err
	}
	admin, err := secret(filepath.Join(data, "admin.token"), fresh)
	if err != nil {
		return nil, err
	}
	s.adminHash = hash([]byte(admin))
	keyPath := cfg.KeyFile
	if keyPath == "" {
		keyPath = filepath.Join(data, "recovery.key")
	}
	raw, err := secret(keyPath, fresh && cfg.KeyFile == "")
	if err != nil {
		return nil, err
	}
	key, _ := hex.DecodeString(raw)
	if !fresh && s.db.KeyHash != hash(key) {
		return nil, errors.New("recovery key does not match")
	}
	s.db.KeyHash = hash(key)
	backup := cfg.BackupDir
	if backup == "" {
		if s.db.BackupID != "" {
			return nil, errors.New("the existing data directory requires its -backup-dir option")
		}
		backup = filepath.Join(data, "snapshots")
		if err = os.MkdirAll(backup, 0700); err != nil {
			return nil, err
		}
	} else {
		backup, err = filepath.Abs(backup)
		if err != nil {
			return nil, err
		}
		if rel, e := filepath.Rel(data, backup); e != nil || filepath.IsLocal(rel) {
			return nil, errors.New("external backup directory must be outside the data directory")
		}
		if err = s.bindBackup(backup); err != nil {
			return nil, err
		}
	}
	s.store = volume.Store{Root: filepath.Join(data, "volumes"), BackupRoot: backup, Key: key, MaxBytes: l.VolumeBytes}
	if cfg.BackupDir != "" {
		s.store.CheckBackup = s.checkDestination
	}
	if s.guard != nil {
		s.store.WorkspaceRoot = s.guard.root
		s.probeDestination()
	}
	for _, dir := range []string{s.store.Root, filepath.Join(data, "receipts"), filepath.Join(data, "results"), filepath.Join(data, "spool")} {
		if err = os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
	}
	settings := cfg.settings()
	s.db.Runtime = &settings
	s.cfg.DisableFileRevisions = cfg.DisableFileRevisions || !s.store.SupportsRevisions()
	if err = s.save(); err != nil {
		return nil, err
	}
	if fresh {
		if err = atomicWrite(filepath.Join(data, "initialized"), []byte("1\n")); err != nil {
			return nil, err
		}
	}
	s.ctx, s.cancel = context.WithCancel(context.Background())
	if err = s.recoverState(); err != nil {
		s.cancel()
		return nil, err
	}
	s.metrics.startup.Store(time.Since(began).Microseconds())
	ok = true
	s.wg.Add(1)
	go s.maintain()
	return s, nil
}

func (s *Server) Close() error {
	s.cancel()
	// Wait for the active operator, admitted mutations and background jobs.
	// Taking mu after cancellation closes admission before wg.Wait.
	s.mu.Lock()
	done := s.checkpoint.done
	s.mu.Unlock()
	if done != nil {
		<-done
	}
	s.wg.Wait()
	return s.lock.Close()
}

func (s *Server) save() error {
	if s.fault != nil {
		return s.fault
	}
	s.db.Revision++
	began := time.Now()
	defer func() { s.metrics.commit.add(time.Since(began), s.fault != nil) }()
	b, err := json.Marshal(s.db)
	if err == nil {
		err = atomicWrite(filepath.Join(s.cfg.DataDir, "state.json"), b)
	}
	// Fail closed on ambiguous commit. The durable journal is reconciled on reopen.
	if err != nil {
		s.fault = err
	}
	return err
}

func (s *Server) spool(src io.Reader) (*os.File, error) {
	f, err := os.CreateTemp(filepath.Join(s.cfg.DataDir, "spool"), "transfer-")
	if err != nil {
		return nil, err
	}
	// No named temporary uploads or plaintext exports survive a process crash.
	if err = os.Remove(f.Name()); err != nil {
		f.Close()
		return nil, err
	}
	if src != nil {
		if _, err = io.Copy(f, src); err != nil {
			f.Close()
			return nil, err
		}
		if _, err = f.Seek(0, io.SeekStart); err != nil {
			f.Close()
			return nil, err
		}
	}
	return f, nil
}
