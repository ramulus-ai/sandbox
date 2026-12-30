// SPDX-License-Identifier: AGPL-3.0-only

package nodestore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"regexp"
	"time"
)

var (
	ErrEvidence = errors.New("dedicated workspace removal is unconfirmed")
	containerID = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// Verification supplies independently obtained expectations. Head is the
// current scheduler pointer, not a guess based on an attempted publication.
type Verification struct {
	NodeID, ProjectID, Location, VolumeID, Generation, AttemptID, Head string
	StateDir, Socket                                                   string
}

type completion struct {
	Outcome            string `json:"outcome"`
	DurationMS         *int64 `json:"durationMs"`
	CleanupMS          int64  `json:"cleanupMs"`
	Receipt            string `json:"cleanupReceipt"`
	DestructionReceipt string `json:"destructionReceipt,omitempty"`
}

type job struct {
	Scope
	Runtime           string      `json:"runtime"`
	EngineID          string      `json:"engineId"`
	ContainerID       string      `json:"containerId,omitempty"`
	StageID           string      `json:"stageId,omitempty"`
	LeaseUntil        time.Time   `json:"leaseUntil"`
	StopAt            time.Time   `json:"stopAt,omitempty"`
	Head              string      `json:"head,omitempty"`
	CandidateHead     string      `json:"candidateHead,omitempty"`
	PublishedRevision string      `json:"publishedRevision,omitempty"`
	Phase             string      `json:"phase"`
	Completion        *completion `json:"completion"`
}

func (j job) workload() string { return "ramulus-node-" + j.JobID }
func (j job) helper() string   { return "ramulus-stage-" + j.JobID }
func (j job) scratch() string  { return "ramulus-scratch-" + j.JobID }

func (j job) matches(q Verification) bool {
	if !j.valid() || j.Runtime != "dedicated" || !validIDs(j.EngineID) ||
		j.NodeID != q.NodeID || j.ProjectID != q.ProjectID || j.VolumeID != q.VolumeID ||
		j.Generation != q.Generation || j.AttemptID != q.AttemptID || j.LeaseUntil.IsZero() ||
		(j.Phase != "cleaned" && j.Phase != "unresolved" && j.Phase != "settled") ||
		j.ContainerID != "" && !containerID.MatchString(j.ContainerID) ||
		j.StageID != "" && (!containerID.MatchString(j.StageID) || j.StageID == j.ContainerID) ||
		j.Head != "" && !digest.MatchString(j.Head) ||
		j.CandidateHead != "" && !digest.MatchString(j.CandidateHead) ||
		j.PublishedRevision != "" && (generation(j.PublishedRevision) == 0 || j.CandidateHead == "" || q.Head != j.CandidateHead) {
		return false
	}
	c := j.Completion
	if c == nil || c.DestructionReceipt != "" || !validIDs(c.Receipt) ||
		c.CleanupMS < 0 || c.CleanupMS > 86400000 ||
		c.DurationMS != nil && (*c.DurationMS < 0 || *c.DurationMS > 86400000) {
		return false
	}
	switch c.Outcome {
	case "succeeded", "failed", "canceled", "timed_out", "interrupted":
		return true
	}
	return false
}

func strict(b []byte, v any) bool {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	return dec.Decode(v) == nil && dec.Decode(new(any)) == io.EOF
}

func readJob(dir *directory, q Verification) (job, string, error) {
	var r struct {
		Version int `json:"version"`
		record
	}
	b, err := dir.read(sum([]byte(q.AttemptID))+".json", 0600, 8192)
	var j job
	if err != nil || !strict(b, &r) || r.Version != 1 || sum(r.Data) != r.Checksum ||
		!strict(r.Data, &j) || !j.matches(q) {
		return job{}, "", ErrEvidence
	}
	return j, r.Checksum, nil
}

// FenceProof is for an operator to review and submit independently. This
// package has no scheduler client, write token or fence RPC.
type FenceProof struct {
	AttemptID  string `json:"attemptId"`
	ProjectID  string `json:"projectId"`
	VolumeID   string `json:"volumeId"`
	Generation string `json:"generation"`
	Receipt    string `json:"receipt"`
	Method     string `json:"method"`
}

type Evidence struct {
	Scope
	Location          string      `json:"location"`
	EngineID          string      `json:"engineId"`
	ContainerID       string      `json:"containerId,omitempty"`
	StageID           string      `json:"stageId,omitempty"`
	Workload          string      `json:"absentWorkload"`
	Helper            string      `json:"absentHelper"`
	Scratch           string      `json:"absentVolume"`
	Previous          string      `json:"previousHead"`
	Candidate         string      `json:"candidateHead,omitempty"`
	PublishedRevision string      `json:"publishedRevision,omitempty"`
	Confirmed         string      `json:"confirmedHead"`
	Completion        *completion `json:"completion"`
	JournalChecksum   string      `json:"journalSha256"`
	CheckedAt         time.Time   `json:"checkedAt"`
	Fence             FenceProof  `json:"manualFence"`
}

// VerifyRemoval records local retirement only after checking a terminal
// journal receipt and independently observing absence on the same engine.
// It never removes data or publishes, resolves or fences an attempt.
func (s *Store) VerifyRemoval(ctx context.Context, q Verification) (Evidence, error) {
	return s.verify(ctx, q, checkEngine)
}

func (s *Store) verify(ctx context.Context, q Verification, observe func(context.Context, string, job) error) (Evidence, error) {
	if !validIDs(q.AttemptID, q.VolumeID) || generation(q.Generation) == 0 ||
		q.Location != s.id.Location || q.Head != "" && !digest.MatchString(q.Head) || q.Socket == "" {
		return Evidence{}, ErrBinding
	}
	d, err := s.lock(ctx, q.NodeID, q.ProjectID)
	if err != nil {
		return Evidence{}, err
	}
	defer d.close()
	for _, pair := range [][2]string{{q.StateDir, s.root}, {s.root, q.StateDir}} {
		if rel, e := filepath.Rel(pair[0], pair[1]); e != nil || filepath.IsLocal(rel) {
			return Evidence{}, ErrEvidence
		}
	}
	journal, err := openDirectory(q.StateDir)
	if err != nil {
		return Evidence{}, ErrEvidence
	}
	defer journal.close()
	j, checksum, err := readJob(journal, q)
	if err != nil {
		return Evidence{}, err
	}
	v, err := s.current(d, q.VolumeID)
	if err != nil {
		return Evidence{}, err
	}
	exists := v.Phase != ""
	if v.Scope != j.Scope {
		// A lost authorization reply can leave a durable cleanup receipt
		// before any local checkout. Retire that exact generation too.
		if v.next(j.Scope, j.Head) != nil || j.CandidateHead != "" || j.Completion.Outcome == "succeeded" {
			return Evidence{}, ErrGeneration
		}
		v = state{Scope: j.Scope, StoreID: s.id.StoreID, Previous: j.Head}
	}
	if v.Previous != j.Head || j.CandidateHead != "" && v.Candidate != j.CandidateHead ||
		q.Head != j.Head && (q.Head == "" || q.Head != j.CandidateHead) || !v.permits(q.Head) {
		return Evidence{}, ErrBinding
	}
	if err = s.object(ctx, d, q.VolumeID, q.Head, io.Discard); err != nil {
		return Evidence{}, err
	}
	if err = observe(ctx, q.Socket, j); err != nil {
		return Evidence{}, err
	}
	if _, again, e := readJob(journal, q); e != nil || again != checksum {
		return Evidence{}, ErrEvidence
	}
	if err = ctx.Err(); err != nil {
		return Evidence{}, err
	}

	// The local receipt stays stable across rechecks and a cleaned ->
	// settled journal transition. Recheck the engine even on replay.
	evidence := Evidence{Scope: j.Scope, Location: q.Location, EngineID: j.EngineID, ContainerID: j.ContainerID,
		StageID: j.StageID, Workload: j.workload(), Helper: j.helper(), Scratch: j.scratch(),
		Previous: j.Head, Candidate: j.CandidateHead, PublishedRevision: j.PublishedRevision,
		Confirmed: q.Head, Completion: j.Completion}
	b, err := json.Marshal(evidence)
	if err != nil {
		return Evidence{}, err
	}
	receipt := "sha256:" + sum(append([]byte("sandbox-removal-v1\n"+s.id.StoreID+"\n"), b...))
	if v.Phase == "removed" {
		if v.Removal != receipt || v.Confirmed != q.Head {
			return Evidence{}, ErrGeneration
		}
	} else {
		v.Writer = ""
		v.Phase, v.Removal, v.Confirmed = "removed", receipt, q.Head
		if err = d.put(stateName(q.VolumeID), v, exists); err != nil {
			return Evidence{}, err
		}
	}
	evidence.CheckedAt = time.Now().UTC()
	evidence.JournalChecksum = checksum
	evidence.Fence = FenceProof{j.AttemptID, j.ProjectID, j.VolumeID, j.Generation, receipt, "storage_revoked"}
	return evidence, nil
}
