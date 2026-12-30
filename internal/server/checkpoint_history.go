// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"github.com/ramulus-ai/sandbox/internal/volume"
)

const (
	historyFile      = "history.bin"
	maxHistoryRecord = 256 << 20
	maxCatalogBytes  = 1 << 40
	// Two index directories, state.json and manifest.json in a v1 catalog.
	looseHistoryLimit = volume.MaxEntries - 4
)

// Only v2 catalogs carry this header. Each record in history.bin is a
// four-byte big-endian byte length followed by the original JSON bytes.
// Receipts come first, then results. No paths are taken from the stream.
// The existing encrypted catalog authenticates both the header and stream.
type historyCounts struct {
	Receipts      int
	Keys          int
	Results       int
	ExpandedBytes int64
}

func (c *historyCounts) valid() bool {
	if c == nil || c.Receipts < 0 || c.Keys < 0 || c.Keys > c.Receipts || c.Results < 0 || c.ExpandedBytes < 0 || c.ExpandedBytes > 2*maxCatalogBytes {
		return false
	}
	// The stored catalog fits 1 TiB. Rebuilding keys at most doubles it.
	if int64(c.Receipts) > c.ExpandedBytes || int64(c.Results) > c.ExpandedBytes {
		return false
	}
	return int64(c.Receipts)+int64(c.Keys)+int64(c.Results) <= c.ExpandedBytes
}

// atomicWrite only publishes a record by renaming its private temporary file.
// Leave interrupted staging files in place for the operator to inspect.
var historyStaging = regexp.MustCompile(`^\.commit-[0-9]{1,10}$`)

var historyDirs = [...]string{"receipts", "results"}

// Read from drained private state in batches. Never retain a directory-sized
// slice of names or a second in-memory copy of the entire history.
func historyNames(ctx context.Context, dir string, visit func(string) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, err := privateDir(dir); err != nil {
		return err
	}
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	for {
		names, err := f.Readdirnames(256)
		for _, name := range names {
			if e := ctx.Err(); e != nil {
				return e
			}
			if historyStaging.MatchString(name) {
				info, e := os.Lstat(filepath.Join(dir, name))
				if e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Sys().(*syscall.Stat_t).Nlink != 1 {
					return errGeneration
				}
				continue
			}
			if e := visit(name); e != nil {
				return e
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func needsPackedHistory(ctx context.Context, from string) (bool, error) {
	left := looseHistoryLimit
	for _, kind := range historyDirs {
		err := historyNames(ctx, filepath.Join(from, kind), func(string) error {
			left--
			if left < 0 {
				return io.EOF
			}
			return nil
		})
		if err == io.EOF {
			return true, nil
		}
		if err != nil {
			return false, err
		}
	}
	return false, nil
}

type checkpointStage struct {
	packed             bool
	bytes, files, dirs uint64
}

// The spool can be a different filesystem from state.
func (st checkpointStage) check(p *protection) error {
	d, err := p.inspect(filepath.Join(p.cfg.DataDir, "spool"))
	if err != nil || !d.fitsHistory(st.bytes, st.files, st.dirs) {
		return errCapacity
	}
	return nil
}

// Downloads can still be active while a generation is being copied. Account
// for credits promised before the fence, then protect the same space from new
// transfers until the private catalog has been removed.
func (st checkpointStage) withTransfers(p *protection, bytes, count uint64) error {
	if bytes > ^uint64(0)-st.bytes || count > ^uint64(0)-st.files-st.dirs {
		return errCapacity
	}
	st.bytes += bytes
	st.files += count
	return st.check(p)
}

func (s *Server) holdStage(stage *checkpointStage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := stage.withTransfers(s.guard, s.transferBytes, uint64(s.transfers)); err != nil {
		return err
	}
	s.checkpoint.stage = stage
	return nil
}

func (s *Server) releaseStage() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.checkpoint.stage = nil
}

func (s *Server) checkStage() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.checkpoint.stage.withTransfers(s.guard, s.transferBytes, uint64(s.transfers))
}

// Count immutable records by metadata only. walkHistory still verifies every
// body, key pair and admission receipt when writing the selected representation.
func measureHistory(ctx context.Context, from string) (historyCounts, int64, error) {
	var h historyCounts
	var stream int64
	for _, kind := range historyDirs {
		dir := filepath.Join(from, kind)
		err := historyNames(ctx, dir, func(name string) error {
			n, err := recordSize(filepath.Join(dir, name))
			if err != nil || n == 0 || n > 2*maxCatalogBytes-h.ExpandedBytes {
				return errGeneration
			}
			h.ExpandedBytes += n
			switch {
			case kind == "results" && jobID.MatchString(name):
				h.Results++
			case kind == "receipts" && operationID.MatchString(name):
				h.Receipts++
			case kind == "receipts" && strings.HasPrefix(name, "key-") && digestPattern.MatchString(name[4:]):
				h.Keys++
				return nil // Packed history rebuilds this duplicate on restore.
			default:
				return errGeneration
			}
			stream += 4 + n
			return nil
		})
		if err != nil {
			return historyCounts{}, 0, err
		}
	}
	return h, stream, nil
}

func (s *Server) planCheckpointHistory(ctx context.Context, m inventory) (checkpointStage, error) {
	if s.guard == nil {
		packed, err := needsPackedHistory(ctx, s.cfg.DataDir)
		return checkpointStage{packed: packed}, err
	}
	h, stream, err := measureHistory(ctx, s.cfg.DataDir)
	if err != nil {
		return checkpointStage{}, err
	}
	if !h.valid() || int64(h.Results) != s.db.Usage.Completed {
		return checkpointStage{}, errGeneration
	}
	st := historyStage(h, stream)
	if st.packed {
		m.Version, m.PackedHistory = 2, &h
	}
	// The two empty manifest maps grow by fixed-width IDs and SHA-256
	// digests. Include quotes, colon and a comma even for the first entry.
	stateBytes := len(encode(s.db))
	manifestBytes := len(encode(m)) + len(s.db.Volumes)*(len(metadataVolume)+len(catalog)+6) +
		(len(s.db.Volumes)+len(s.db.Snapshots))*(len(catalog)+len(m.BinarySHA256)+6)
	if stateBytes > maxHistoryRecord || manifestBytes > maxHistoryRecord {
		return checkpointStage{}, errGeneration
	}
	st.bytes += uint64(stateBytes + manifestBytes)
	if st.bytes > maxCatalogBytes {
		return checkpointStage{}, errGeneration
	}
	return st, nil
}

// Both layouts need the checkpoint root, metadata volume and data directory,
// plus state and manifest. Only loose history needs two more directories.
func historyStage(h historyCounts, stream int64) checkpointStage {
	files := uint64(h.Receipts) + uint64(h.Keys) + uint64(h.Results)
	if files > looseHistoryLimit {
		return checkpointStage{packed: true, bytes: uint64(stream), files: 3, dirs: 3}
	}
	return checkpointStage{bytes: uint64(h.ExpandedBytes), files: files + 2, dirs: 5}
}

// A crash after publishing the two cold files but before the hot state
// replacement may leave identical records in both stores. Conflicting IDs or
// keys would make replay depend on which copy the server happened to read.
func checkHotHistory(ctx context.Context, root string, db state) error {
	keys := make(map[string]bool, len(db.Receipts))
	for id, hot := range db.Receipts {
		if err := ctx.Err(); err != nil {
			return err
		}
		if hot == nil || hot.ID != id || !operationID.MatchString(id) {
			return errGeneration
		}
		names := []string{id}
		if hot.KeyHash != "" {
			if !digestPattern.MatchString(hot.KeyHash) || keys[hot.KeyHash] {
				return errGeneration
			}
			keys[hot.KeyHash] = true
			names = append(names, "key-"+hot.KeyHash)
		}
		for _, name := range names {
			p := filepath.Join(root, "receipts", name)
			if _, err := os.Lstat(p); os.IsNotExist(err) {
				continue
			}
			data, err := readRecordFile(p)
			var cold receipt
			if err != nil || json.Unmarshal(data, &cold) != nil || !bytes.Equal(encode(hot), encode(cold)) {
				return errGeneration
			}
		}
	}
	return nil
}

// Completed jobs can outlive the hot job and receipt indexes. The admission
// receipt must still resolve, or a retry could launch a second job.
func hasAdmission(db state, root string, j Job) bool {
	if !operationID.MatchString(j.OperationID) {
		return false
	}
	if hot := db.Jobs[j.ID]; hot != nil && (hot.OperationID != j.OperationID || hot.VolumeID != j.VolumeID || hot.State != j.State) {
		return false
	}
	op := db.Receipts[j.OperationID]
	if op == nil {
		b, err := readRecordFile(filepath.Join(root, "receipts", j.OperationID))
		var cold receipt
		if err != nil || json.Unmarshal(b, &cold) != nil {
			return false
		}
		op = &cold
	}
	return op.ID == j.OperationID && op.ResourceID == j.ID && op.Status == 202 &&
		(op.Action == "job.start" || op.Action == "template.run") && digestPattern.MatchString(op.KeyHash)
}

func historyID(db state, root, kind string, body []byte) (name, key string, err error) {
	if kind == "results" {
		var j Job
		if json.Unmarshal(body, &j) != nil || !jobID.MatchString(j.ID) || !j.Cleanup || !hasAdmission(db, root, j) {
			return "", "", errGeneration
		}
		switch j.State {
		case "succeeded", "failed", "canceled", "timed_out", "interrupted":
			return j.ID, "", nil
		default:
			return "", "", errGeneration
		}
	}
	var r receipt
	if json.Unmarshal(body, &r) != nil || !operationID.MatchString(r.ID) || (r.State != "succeeded" && r.State != "failed" && r.State != "interrupted") {
		return "", "", errGeneration
	}
	if r.KeyHash != "" {
		if !digestPattern.MatchString(r.KeyHash) {
			return "", "", errGeneration
		}
		key = "key-" + r.KeyHash
	}
	return r.ID, key, nil
}

type historySink func(kind, name, key string, body []byte) error

// Compare every ID record to its key index before taking one copy. Two IDs
// cannot share a byte-identical index (the ID is inside the record), so an
// equal reverse count also rules out any orphan key entry.
func walkHistory(ctx context.Context, from string, db state, emit historySink) (historyCounts, error) {
	var counts historyCounts
	if err := checkHotHistory(ctx, from, db); err != nil {
		return counts, err
	}
	indexes := 0
	for _, kind := range historyDirs {
		dir := filepath.Join(from, kind)
		err := historyNames(ctx, dir, func(name string) error {
			if kind == "receipts" && strings.HasPrefix(name, "key-") {
				if !digestPattern.MatchString(strings.TrimPrefix(name, "key-")) {
					return errGeneration
				}
				indexes++
				return nil
			}
			b, err := readRecordFile(filepath.Join(dir, name))
			if err != nil {
				return err
			}
			id, key, err := historyID(db, from, kind, b)
			if err != nil || name != id {
				return errGeneration
			}
			if key != "" {
				other, err := readRecordFile(filepath.Join(dir, key))
				if err != nil || !bytes.Equal(b, other) {
					return errGeneration
				}
				counts.Keys++
				counts.ExpandedBytes += int64(len(b))
			}
			if kind == "results" {
				counts.Results++
			} else {
				counts.Receipts++
			}
			counts.ExpandedBytes += int64(len(b))
			return emit(kind, name, key, b)
		})
		if err != nil {
			return counts, err
		}
	}
	if counts.Keys != indexes || int64(counts.Results) != db.Usage.Completed {
		return counts, errGeneration
	}
	for id := range db.Jobs {
		if _, err := os.Stat(filepath.Join(from, "results", id)); err != nil {
			return counts, errGeneration
		}
	}
	return counts, nil
}

func packHistory(ctx context.Context, from, to string, db state) (historyCounts, error) {
	f, err := os.OpenFile(filepath.Join(to, historyFile), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return historyCounts{}, err
	}
	w := bufio.NewWriterSize(f, 64<<10)
	counts, err := walkHistory(ctx, from, db, func(_, _, _ string, b []byte) error {
		var n [4]byte
		binary.BigEndian.PutUint32(n[:], uint32(len(b)))
		if _, err := w.Write(n[:]); err != nil {
			return err
		}
		_, err := w.Write(b)
		return err
	})
	if err == nil {
		err = w.Flush()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	return counts, err
}

func unpackHistory(ctx context.Context, from, to string, counts *historyCounts, db state, emit historySink) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !counts.valid() || int64(counts.Results) != db.Usage.Completed {
		return errGeneration
	}
	f, err := os.OpenFile(filepath.Join(from, historyFile), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return errGeneration
	}
	remaining := info.Size()
	r := bufio.NewReaderSize(f, 64<<10)
	keys := 0
	var expanded int64
	for _, kind := range historyDirs {
		count := counts.Receipts
		if kind == "results" {
			count = counts.Results
		}
		for range count {
			if err := ctx.Err(); err != nil {
				return err
			}
			var n [4]byte
			if _, err := io.ReadFull(r, n[:]); err != nil {
				return errGeneration
			}
			length := int64(binary.BigEndian.Uint32(n[:]))
			remaining -= 4 + length
			if length == 0 || length > maxHistoryRecord || remaining < 0 {
				return errGeneration
			}
			b := make([]byte, length)
			if _, err := io.ReadFull(r, b); err != nil {
				return errGeneration
			}
			// Receipts have already been materialized before the first result.
			name, key, err := historyID(db, to, kind, b)
			if err != nil {
				return err
			}
			if key != "" {
				keys++
				expanded += length
			}
			expanded += length
			if expanded > counts.ExpandedBytes {
				return errGeneration
			}
			if err := emit(kind, name, key, b); err != nil {
				return err
			}
		}
	}
	if remaining != 0 || keys != counts.Keys || expanded != counts.ExpandedBytes {
		return errGeneration
	}
	return nil
}

// A restoring directory is private and not yet published. Exclusive creation
// rejects duplicate IDs and duplicate keys. Sync records and both directory
// indexes before publishing the restored state. Temporary v1 staging needs no fsync.
func materializeHistory(ctx context.Context, from, to string, db state, packed *historyCounts, restore bool, report *RecoveryReport) error {
	for _, kind := range historyDirs {
		if err := os.Mkdir(filepath.Join(to, kind), 0700); err != nil {
			return err
		}
	}
	create := func(kind, name string, b []byte) error {
		f, err := os.OpenFile(filepath.Join(to, kind, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		_, err = f.Write(b)
		if err == nil && restore {
			err = f.Sync()
		}
		if e := f.Close(); err == nil {
			err = e
		}
		return err
	}
	emit := func(kind, name, key string, b []byte) error {
		if err := create(kind, name, b); err != nil {
			return err
		}
		if key != "" {
			return create(kind, key, b)
		}
		return nil
	}
	if packed != nil {
		if err := unpackHistory(ctx, from, to, packed, db, emit); err != nil {
			return err
		}
		if err := checkHotHistory(ctx, to, db); err != nil {
			return err
		}
		report.ColdReceipts, report.Results = packed.Receipts, packed.Results
	} else {
		counts, err := walkHistory(ctx, from, db, emit)
		if err != nil {
			return err
		}
		report.ColdReceipts, report.Results = counts.Receipts, counts.Results
	}
	for id := range db.Jobs {
		if _, err := os.Stat(filepath.Join(to, "results", id)); err != nil {
			return errGeneration
		}
	}
	if restore {
		for _, kind := range historyDirs {
			dir, err := os.Open(filepath.Join(to, kind))
			if err != nil {
				return err
			}
			err = dir.Sync()
			dir.Close()
			if err != nil {
				return err
			}
		}
	}
	return nil
}

// Account for both indexes after the catalog has been extracted. Estimate
// one extra block per file for allocation rounding, leaving the ordinary
// production reserve for directory metadata and the final state commit.
func (p *protection) checkHistorySpace(dir string, packed *historyCounts) error {
	var h historyCounts
	if packed != nil {
		h = *packed
	} else {
		var s Summary
		for _, kind := range historyDirs {
			if err := s.count(filepath.Join(dir, kind)); err != nil {
				return err
			}
		}
		h = historyCounts{Receipts: s.ColdReceipts, Keys: s.ColdKeys, Results: s.Results, ExpandedBytes: s.HistoryBytes}
	}
	if !h.valid() {
		return errGeneration
	}
	d, err := p.inspect(p.cfg.DataDir)
	if err != nil {
		return err
	}
	files := uint64(h.Receipts) + uint64(h.Keys) + uint64(h.Results)
	size := uint64(h.ExpandedBytes)
	if !d.fitsHistory(size, files, 2) {
		return errCapacity
	}
	return nil
}

func (d disk) fitsHistory(size, files, dirs uint64) bool {
	return d.fits(size) && d.free-reserveInodes >= files+dirs && d.blockSize != 0 &&
		files <= (d.available-reserveBytes-size)/d.blockSize
}
