// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

var (
	errJournal       = errors.New("node journal unavailable, already in use or inconsistent")
	jobPattern       = regexp.MustCompile(`^job_[0-9a-f]{32}$`)
	containerPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func unique(prefix string) string {
	var b [16]byte
	rand.Read(b[:])
	return prefix + hex.EncodeToString(b[:])
}

type phase string

const (
	requesting phase = "requesting" // persisted before the one-shot RPC
	authorized phase = "authorized" // no command or guest output in the journal
	allocating phase = "allocating" // Docker may still register the scratch volume
	staging    phase = "staging"    // scratch holder creation in flight
	creating   phase = "creating"   // workload creation in flight
	created    phase = "created"    // verified, immutable ID before the only start
	launched   phase = "launched"
	publishing phase = "publishing" // one-shot CAS intent
	published  phase = "published"  // acknowledged revision
	cleaned    phase = "cleaned"    // local removal verified, remote outcome pending
	settled    phase = "settled"
	returned   phase = "returned"   // scheduler positively confirmed no delivery
	unresolved phase = "unresolved" // no matching order, retain for review
)

type Job struct {
	Runtime           string      `json:"runtime"`
	EngineID          string      `json:"engineId,omitempty"`
	NodeID            string      `json:"nodeId"`
	AttemptID         string      `json:"attemptId"`
	ProjectID         string      `json:"projectId"`
	RunID             string      `json:"runId"`
	JobID             string      `json:"jobId"`
	ContainerID       string      `json:"containerId,omitempty"`
	VolumeID          string      `json:"volumeId,omitempty"`
	VolumeGeneration  string      `json:"volumeGeneration,omitempty"`
	Head              string      `json:"head,omitempty"`
	StageID           string      `json:"stageId,omitempty"`
	CandidateHead     string      `json:"candidateHead,omitempty"`
	PublishedRevision string      `json:"publishedRevision,omitempty"`
	LeaseUntil        time.Time   `json:"leaseUntil"`
	StopAt            time.Time   `json:"stopAt,omitempty"`
	Phase             phase       `json:"phase"`
	Completion        *completion `json:"completion,omitempty"`
}

func (e Job) pending() bool {
	return e.Phase != settled && e.Phase != returned && e.Phase != unresolved
}

func (e Job) valid(nodeID string) bool {
	if !e.validVolume() || (e.Runtime != "hardware" && e.Runtime != "dedicated") || e.NodeID != nodeID || !identifier.MatchString(e.ProjectID) || !identifier.MatchString(e.RunID) ||
		!identifier.MatchString(e.AttemptID) || !jobPattern.MatchString(e.JobID) ||
		e.LeaseUntil.IsZero() || (e.EngineID != "" && !identifier.MatchString(e.EngineID)) || (e.ContainerID != "" && !identifier.MatchString(e.ContainerID)) {
		return false
	}
	switch e.Phase {
	case requesting, returned:
		return e.ContainerID == "" && e.Completion == nil
	case authorized:
		return !e.StopAt.IsZero() && e.ContainerID == "" && e.Completion == nil
	case allocating, staging, creating:
		if e.Runtime != "dedicated" || e.EngineID == "" || e.StopAt.IsZero() || e.ContainerID != "" || e.Completion != nil {
			return false
		}
		if e.Phase == creating {
			return e.VolumeID == "" || e.StageID != ""
		}
		return e.VolumeID != "" && e.StageID == ""
	case created, launched, publishing, published:
		return !e.StopAt.IsZero() && e.ContainerID != "" && e.Completion == nil
	case cleaned, settled, unresolved:
		c := e.Completion
		if c == nil || (e.Runtime == "hardware" && !identifier.MatchString(c.DestructionReceipt)) || (e.Runtime == "dedicated" && c.DestructionReceipt != "") || !identifier.MatchString(c.Receipt) || c.CleanupMS < 0 ||
			!c.ValidTiming(e.ContainerID, e.StopAt) {
			return false
		}
		switch c.Outcome {
		case "succeeded", "failed", "interrupted", "timed_out", "canceled":
			return true
		}
	}
	return false
}

// Keep one small receipt per attempt, including completed attempts. Neither a
// control-plane restore nor a lost terminal reply may authorize a second start.
type journal struct {
	dir      *os.File
	nodeID   string
	attempts map[string]bool
	runs     map[string]bool
	pending  *Job
}

func receiptName(id string) string { return fmt.Sprintf("%x.json", sha256.Sum256([]byte(id))) }

type receipt struct {
	Version  int             `json:"version"`
	Data     json.RawMessage `json:"data"`
	Checksum string          `json:"checksum"`
}

func openJournal(path, nodeID string) (*journal, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || !filepath.IsAbs(path) || path != resolved || path == "/" {
		return nil, errJournal
	}
	dir, err := os.Open(path)
	if err != nil {
		return nil, errJournal
	}
	j := &journal{dir: dir, nodeID: nodeID, attempts: map[string]bool{}, runs: map[string]bool{}}
	info, err := dir.Stat()
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 ||
		int(info.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() ||
		syscall.Flock(int(dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil || j.load() != nil {
		dir.Close()
		return nil, errJournal
	}
	return j, nil
}

func (j *journal) load() error {
	for {
		names, err := j.dir.Readdirnames(256)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return errJournal
		}
		for _, name := range names {
			path := filepath.Join(j.dir.Name(), name)
			info, err := os.Lstat(path)
			if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 ||
				info.Size() > 8192 || info.Sys().(*syscall.Stat_t).Nlink != 1 ||
				int(info.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
				return errJournal
			}
			// A crash before rename leaves the previous committed phase in
			// force. No external effect starts before the directory sync.
			if name == ".sandbox-node.pending" {
				if os.Remove(path) != nil {
					return errJournal
				}
				continue
			}
			if !strings.HasSuffix(name, ".json") {
				return errJournal
			}
			b, err := os.ReadFile(path)
			var r receipt
			var e Job
			if err != nil || strict(b, &r) != nil || r.Version != 1 ||
				fmt.Sprintf("%x", sha256.Sum256(r.Data)) != r.Checksum || strict(r.Data, &e) != nil ||
				!e.valid(j.nodeID) || name != receiptName(e.AttemptID) ||
				e.pending() && j.pending != nil || e.Phase != returned && j.runs[e.RunID] {
				return errJournal
			}
			j.index(e)
		}
	}
}

func (j *journal) index(e Job) {
	j.attempts[e.AttemptID] = true
	if e.Phase != returned {
		j.runs[e.RunID] = true
	}
	if e.pending() {
		j.pending = &e
	} else if j.pending != nil && j.pending.AttemptID == e.AttemptID {
		j.pending = nil
		if e.Phase == returned {
			delete(j.runs, e.RunID)
		}
	}
}

func (j *journal) save(e Job) error {
	if !e.valid(j.nodeID) || (j.pending == nil && (j.runs[e.RunID] || j.attempts[e.AttemptID] || e.Phase != requesting)) ||
		(j.pending != nil && (j.pending.Runtime != e.Runtime || j.pending.EngineID != e.EngineID || j.pending.AttemptID != e.AttemptID || j.pending.JobID != e.JobID ||
			j.pending.RunID != e.RunID || j.pending.ProjectID != e.ProjectID || !j.pending.sameScope(e))) {
		return errJournal
	}
	data, err := json.Marshal(e)
	if err != nil {
		return errJournal
	}
	b, err := json.Marshal(receipt{1, data, fmt.Sprintf("%x", sha256.Sum256(data))})
	if err != nil {
		return errJournal
	}
	path := filepath.Join(j.dir.Name(), ".sandbox-node.pending")
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errJournal
	}
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if f.Close() != nil || err != nil ||
		os.Rename(path, filepath.Join(j.dir.Name(), receiptName(e.AttemptID))) != nil ||
		j.dir.Sync() != nil {
		return errJournal
	}
	j.index(e)
	return nil
}
