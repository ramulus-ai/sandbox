// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"
)

// Summary is an allowlist, not a redacted state dump. It is safe to inspect
// even when the runner is down. Counters for cold files are best effort if
// concurrent archival crosses the atomic state read.
type Summary struct {
	StagedHistory       int       `json:"stagedHistory"`
	NextCatalogVersion  int       `json:"nextCatalogVersion"`
	At                  time.Time `json:"at"`
	Schema              int       `json:"schema"`
	Revision            uint64    `json:"revision"`
	Production          bool      `json:"production"`
	StateBytes          int64     `json:"stateBytes"`
	HistoryBytes        int64     `json:"historyBytes"`
	HotReceipts         int       `json:"hotReceipts"`
	ColdReceipts        int       `json:"coldReceipts"`
	ColdKeys            int       `json:"coldKeys"`
	Results             int       `json:"results"`
	Running             int       `json:"running"`
	CleanupPending      int       `json:"cleanupPending"`
	RecoveryVolumes     int       `json:"recoveryVolumes"`
	DirtyVolumes        int       `json:"dirtyVolumes"`
	OldestChangeSeconds int64     `json:"oldestChangeSeconds"`
	BackupErrors        int       `json:"backupErrors"`
	InvalidSnapshots    int       `json:"invalidSnapshots"`
	Interrupted         int64     `json:"interruptedJobs"`
}

func Diagnostics(dir string) (Summary, error) {
	var db state
	var out Summary
	if _, err := privateDir(dir); err != nil {
		return out, errDisk
	}
	if err := checkRestoreMarker(dir); err != nil {
		return out, err
	}
	b, err := readRecordFile(filepath.Join(dir, "state.json"))
	if err != nil || json.Unmarshal(b, &db) != nil || !db.valid() {
		return out, errGeneration
	}
	out.At, out.Schema, out.Revision, out.Production, out.StateBytes = now(), db.Schema, db.Revision, db.Schema == 2, int64(len(b))
	out.HotReceipts, out.Interrupted = len(db.Receipts), db.Usage.Interrupted
	for _, j := range db.Jobs {
		if j == nil {
			return Summary{}, errGeneration
		}
		if j.State == "running" {
			out.Running++
		} else if !j.Cleanup {
			out.CleanupPending++
		}
	}
	for _, v := range db.Volumes {
		if v == nil {
			return Summary{}, errGeneration
		}
		if v.State == "recovery" {
			out.RecoveryVolumes++
		}
		if v.DirtySince != nil {
			out.DirtyVolumes++
			out.OldestChangeSeconds = max(out.OldestChangeSeconds, int64(out.At.Sub(*v.DirtySince)/time.Second))
		}
		if v.BackupError != "" {
			out.BackupErrors++
		}
	}
	for _, s := range db.Snapshots {
		if s == nil {
			return Summary{}, errGeneration
		}
		if s.Invalid {
			out.InvalidSnapshots++
		}
	}
	for _, kind := range []string{"receipts", "results"} {
		if err := out.count(filepath.Join(dir, kind)); err != nil {
			return Summary{}, errors.New("unable to inventory local history")
		}
	}
	out.NextCatalogVersion = 1
	if out.ColdReceipts+out.ColdKeys+out.Results > looseHistoryLimit {
		out.NextCatalogVersion = 2
	}
	return out, nil
}

func (s *Summary) count(dir string) error {
	if _, err := privateDir(dir); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	for {
		batch, err := d.ReadDir(256)
		for _, entry := range batch {
			name := entry.Name()
			switch {
			case historyStaging.MatchString(name):
				s.StagedHistory++
				continue
			case operationID.MatchString(name):
				s.ColdReceipts++
			case len(name) == 68 && name[:4] == "key-" && digestPattern.MatchString(name[4:]):
				s.ColdKeys++
			case jobID.MatchString(name):
				s.Results++
			default:
				return errGeneration
			}
			info, err := entry.Info()
			if err != nil || !info.Mode().IsRegular() {
				return errGeneration
			}
			s.HistoryBytes += info.Size()
		}
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}
