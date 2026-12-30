// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	// Leave room for state replacement, cold receipt indexes, job reports
	// and operator intervention even at the transfer limit.
	reserveBytes     = 256 << 20
	reserveInodes    = 4096
	workspaceInodes  = 100_000
	writeWindow      = 10 * time.Minute
	protectionWindow = 15 * time.Minute
)

var (
	errDisk     = errors.New("cannot verify private writable filesystem with free byte and inode accounting")
	errSlot     = errors.New("require a distinct, bounded ext4 mount per workspace slot")
	errTarget   = errors.New("check NFSv4 source, private mount, marker, recovery key and backup capacity")
	errCapacity = errors.New("insufficient free bytes or inodes for production reserve")
	pinnedImage = regexp.MustCompile(`^(?:[a-zA-Z0-9][a-zA-Z0-9._:/-]*@)?sha256:[0-9a-f]{64}$`)
)

type disk struct {
	dev, bytes, available, inodes, free, blockSize uint64
	kind, source                                   string
}

func (d disk) fits(bytes uint64) bool {
	return d.available >= reserveBytes && bytes <= d.available-reserveBytes && d.free >= reserveInodes
}

func privateDir(path string) (os.FileInfo, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || resolved != path || !filepath.IsAbs(path) || path == "/" {
		return nil, errDisk
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 || int(info.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
		return nil, errDisk
	}
	return info, nil
}

// Match an actual filesystem root. Refuse bind subtrees, stacked mounts,
// escaped names and children mounted inside a workspace.
func mountSource(table, path, kind string) string {
	var source string
	for line := range strings.SplitSeq(table, "\n") {
		before, after, ok := strings.Cut(line, " - ")
		fields, fs := strings.Fields(before), strings.Fields(after)
		if !ok || len(fields) < 6 || len(fs) < 3 {
			continue
		}
		if strings.HasPrefix(fields[4], path+"/") {
			return ""
		}
		if fields[4] != path {
			continue
		}
		if fields[3] != "/" || source != "" || fs[0] != kind || strings.Contains(fs[1], `\`) {
			return ""
		}
		source = fs[1]
	}
	return source
}

type destination struct {
	checked         time.Time
	online          bool
	available, free uint64
}

// Placement is durable in state.json before a writer starts. The metadata
// lock serializes assignment and release. I/O also looks up the placement
// outside that lock, while the volume lease is held.
type protection struct {
	cfg       Config
	inspect   func(string) (disk, error)
	memory    func() (uint64, error)
	mu        sync.RWMutex
	placement map[string]int
	devices   map[int]uint64
	target    atomic.Pointer[destination]
}

func policy(cfg Config, placements map[string]int) *protection {
	return &protection{cfg: cfg, inspect: inspectDisk, memory: availableMemoryMB,
		placement: placements, devices: map[int]uint64{}}
}

func (p *protection) slot(n int) string {
	return filepath.Join(p.cfg.DataDir, "volumes", fmt.Sprintf("slot-%04d", n))
}

func (p *protection) count() int { return p.cfg.Limits.Volumes + p.cfg.Limits.Concurrent }

func (p *protection) checkConfig() error {
	c := p.cfg
	if runtime.GOOS != "linux" {
		return errors.New("production mode requires Linux")
	}
	if c.KeyFile == "" || !filepath.IsAbs(c.KeyFile) || c.BackupSource == "" || !filepath.IsAbs(c.BackupDir) ||
		!strings.Contains(c.BackupSource, ":/") || !pinnedImage.MatchString(c.Image) {
		return errors.New("production requires -key-file, -backup-dir, -backup-source and a digest-pinned -image")
	}
	host, _, _ := strings.Cut(c.BackupSource, ":/")
	ip, e := netip.ParseAddr(strings.Trim(host, "[]"))
	if host == "" || strings.EqualFold(strings.TrimSuffix(host, "."), "localhost") || e == nil && (ip.IsLoopback() || ip.IsUnspecified()) {
		return errors.New("supply an independent backup host")
	}
	if key, err := filepath.EvalSymlinks(c.KeyFile); err != nil || key != c.KeyFile {
		return errors.New("use a private recovery key without symlinks")
	}
	if !filepath.IsAbs(c.DataDir) || strings.ContainsAny(c.DataDir, ",\"\r\n") {
		return errors.New("require an absolute mount-safe production data directory")
	}
	if c.BackupInterval > 5*time.Minute || c.Limits.TimeoutSeconds > int(writeWindow/time.Second) ||
		c.Limits.Concurrent > 128 || c.Limits.Volumes > 4096 || c.Limits.CPUs > runtime.NumCPU()/c.Limits.Concurrent {
		return errors.New("check production CPU and slot limits, timeout <= 600s and backup interval <= 5m")
	}
	for _, pair := range [][2]string{{c.DataDir, c.BackupDir}, {c.BackupDir, c.DataDir}} {
		if rel, err := filepath.Rel(pair[0], pair[1]); err != nil || filepath.IsLocal(rel) {
			return errors.New("keep production state and backups separate")
		}
	}
	for _, parent := range []string{c.DataDir, c.BackupDir} {
		if rel, err := filepath.Rel(parent, c.KeyFile); err != nil || filepath.IsLocal(rel) {
			return errors.New("use independent recovery key custody")
		}
	}
	return nil
}

func (p *protection) loadSlots() error {
	data, err := p.inspect(p.cfg.DataDir)
	if err != nil {
		return err
	}
	seen := map[uint64]int{data.dev: 0}
	var first error
	for n := 1; n <= p.count(); n++ {
		d, err := p.inspect(p.slot(n))
		prior, duplicate := seen[d.dev]
		if err != nil || !p.bounded(d) || duplicate {
			if first == nil {
				first = fmt.Errorf("slot %d: %w", n, errSlot)
			}
			delete(p.devices, n)
			if duplicate {
				delete(p.devices, prior)
			}
			continue
		}
		p.devices[n] = d.dev
		seen[d.dev] = n
	}
	bound := map[int]bool{}
	for _, n := range p.placement {
		if n < 1 || n > p.count() || bound[n] {
			return errors.New("inconsistent workspace placement")
		}
		bound[n] = true
	}
	return first
}

func (p *protection) bounded(d disk) bool {
	return d.kind == "ext4" && d.source != "" && d.bytes > 0 && d.bytes <= uint64(p.cfg.Limits.VolumeBytes) &&
		d.inodes > 0 && d.inodes <= workspaceInodes
}

func (p *protection) inspectSlot(n int) (disk, error) {
	if n < 1 || n > p.count() {
		return disk{}, errSlot
	}
	d, err := p.inspect(p.slot(n))
	if err != nil || p.devices[n] == 0 || d.dev != p.devices[n] || !p.bounded(d) {
		return disk{}, errSlot
	}
	return d, nil
}

func (p *protection) root(id string) (string, error) {
	p.mu.RLock()
	n := p.placement[id]
	p.mu.RUnlock()
	if _, err := p.inspectSlot(n); err != nil {
		return "", err
	}
	return p.slot(n), nil
}

func (p *protection) allocate(id string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	used := make(map[int]bool, len(p.placement))
	for _, n := range p.placement {
		used[n] = true
	}
	for n := 1; n <= p.count(); n++ {
		if used[n] {
			continue
		}
		d, err := p.inspectSlot(n)
		if err != nil || d.available < 1<<20 || d.free < 128 {
			continue
		}
		// A crash can leave orphaned staging data. Never recycle an
		// unexplained tree or erase it to free a slot.
		entries, err := os.ReadDir(p.slot(n))
		if err != nil || len(entries) > 1 || len(entries) == 1 && (entries[0].Name() != "lost+found" || !entries[0].IsDir()) {
			continue
		}
		p.placement[id] = n
		return nil
	}
	return errSlot
}

func (s *Server) release(id string) {
	if s.guard == nil {
		return
	}
	s.guard.mu.Lock()
	delete(s.guard.placement, id)
	s.guard.mu.Unlock()
}

func (p *protection) archiveSize() uint64 {
	n := uint64(p.cfg.Limits.VolumeBytes)
	return n + (n>>16)*28 + 128<<20
}

func (p *protection) localCapacity(reserved uint64) bool {
	d, err := p.inspect(p.cfg.DataDir)
	if err != nil || !d.fits(reserved) {
		return false
	}
	spool, err := p.inspect(filepath.Join(p.cfg.DataDir, "spool"))
	return err == nil && spool.fits(reserved)
}

func (p *protection) targetDisk() (disk, error) {
	d, err := p.inspect(p.cfg.BackupDir)
	if err != nil || d.kind != "nfs4" || d.source != p.cfg.BackupSource {
		return disk{}, errTarget
	}
	return d, nil
}

func (s *Server) checkDestination(root *os.Root) error {
	_, err := s.observeDestination(root)
	return err
}

// Check the marker through the directory descriptor used for publication.
// A live checkpoint may use a complete observation to refresh admission.
func (s *Server) observeDestination(root *os.Root) (destination, error) {
	var sample destination
	if s.cfg.BackupDir == "" {
		return sample, nil
	}
	if s.guard != nil {
		sample.checked = now()
		d, err := s.guard.targetDisk()
		opened, e := root.Stat(".")
		if err != nil || e != nil || s.verifyKey() != nil || d.dev != uint64(opened.Sys().(*syscall.Stat_t).Dev) {
			return sample, errTarget
		}
		sample.available, sample.free = d.available, d.free
	}
	info, err := root.Lstat(storeMarker)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 128 {
		return sample, errTarget
	}
	f, err := root.OpenFile(storeMarker, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return sample, errTarget
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return sample, errTarget
	}
	b, err := io.ReadAll(io.LimitReader(f, 129))
	if err != nil || strings.TrimSpace(string(b)) != s.db.BackupID {
		return sample, errTarget
	}
	sample.online = true
	return sample, nil
}

func (s *Server) probeDestination() {
	if s.guard == nil {
		return
	}
	d, err := s.guard.targetDisk()
	if err == nil {
		err = s.verifyKey()
	}
	if err == nil {
		marker, e := secret(filepath.Join(s.cfg.BackupDir, storeMarker), false)
		if e != nil || marker != s.db.BackupID {
			err = errTarget
		}
	}
	s.guard.target.Store(&destination{checked: now(), online: err == nil, available: d.available, free: d.free})
}

func (s *Server) verifyKey() error {
	key, err := readKey(s.cfg.KeyFile)
	if err != nil || hash(key) != s.db.KeyHash {
		return errTarget
	}
	return nil
}

func (db *state) valid() bool {
	return (db.Schema == 1 || db.Schema == 2 && db.Placements != nil && db.BackupSource != "" && db.BackupID != "") &&
		db.Volumes != nil && db.Credentials != nil && db.Jobs != nil && db.Snapshots != nil && db.Receipts != nil
}

// Preflight is read-only. It must also work before a first launch, without
// creating an admin token, key, marker, lock or state file.
func Preflight(cfg Config) error {
	if err := validateConfig(cfg); err != nil || !cfg.Production {
		return err
	}
	if err := checkRestoreMarker(cfg.DataDir); err != nil {
		return err
	}
	p := policy(cfg, nil)
	key, err := readKey(cfg.KeyFile)
	if err != nil {
		return errors.New("check the private recovery key file")
	}
	marker, err := secret(filepath.Join(cfg.BackupDir, storeMarker), false)
	if err != nil {
		return errTarget
	}
	b, err := os.ReadFile(filepath.Join(cfg.DataDir, "state.json"))
	if err == nil {
		var db state
		if !decode(b, &db) || !db.valid() || db.Schema != 2 || db.BackupID != marker ||
			db.BackupSource != cfg.BackupSource || db.KeyHash != hash(key) {
			return errors.New("production layout, key or backup identity mismatch")
		}
		p.placement = db.Placements
	} else if !os.IsNotExist(err) {
		return err
	} else if _, e := os.Lstat(filepath.Join(cfg.DataDir, "initialized")); !os.IsNotExist(e) {
		return errors.New("missing initialized state")
	}
	if err := p.loadSlots(); err != nil {
		return err
	}
	if !p.localCapacity(p.archiveSize()) {
		return errCapacity
	}
	if d, err := p.targetDisk(); err != nil {
		return err
	} else if !d.fits(p.archiveSize()) {
		return errCapacity
	}
	mb, err := p.memory()
	if err != nil || uint64(cfg.Limits.MemoryMB) > (mb-min(mb, 1024))/uint64(cfg.Limits.Concurrent) {
		return errors.New("leave at least 1024 MiB available beyond concurrent job memory limits")
	}
	return nil
}
