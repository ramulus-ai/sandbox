// SPDX-License-Identifier: AGPL-3.0-only

// Package nodestore retains immutable workspace objects on a dedicated trusted
// host. The control plane owns the head pointer. Guests receive only a bounded
// tar copy, never a writable capability for this directory.
package nodestore

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"regexp"
	"strconv"
)

var (
	// A process that reopens the journal may retire an interrupted attempt
	// but cannot adopt the previous process's scratch for a new snapshot.
	writerID      = rand.Text()
	entryName     = regexp.MustCompile(`^(object-[0-9a-f]{64}|generation-[0-9a-f]{64}\.json)$`)
	ErrStorage    = errors.New("private node store unavailable or inconsistent")
	ErrBusy       = errors.New("node store in use")
	ErrBinding    = errors.New("node storage identity or head mismatch")
	ErrGeneration = errors.New("unconfirmed removal, stale generation or used attempt")
	identifier    = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,128}$`)
	digest        = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
	jobID         = regexp.MustCompile(`^job_[0-9a-f]{32}$`)
	nonce         = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

type Scope struct {
	NodeID     string `json:"nodeId"`
	ProjectID  string `json:"projectId"`
	VolumeID   string `json:"volumeId"`
	Generation string `json:"volumeGeneration"`
	RunID      string `json:"runId"`
	AttemptID  string `json:"attemptId"`
	JobID      string `json:"jobId"`
}

func validIDs(ids ...string) bool {
	for _, id := range ids {
		if id == "." || id == ".." || !identifier.MatchString(id) {
			return false
		}
	}
	return true
}

func generation(s string) int64 {
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n <= 0 || strconv.FormatInt(n, 10) != s {
		return 0
	}
	return n
}

func (a Scope) valid() bool {
	return validIDs(a.NodeID, a.ProjectID, a.VolumeID, a.RunID, a.AttemptID) &&
		jobID.MatchString(a.JobID) && generation(a.Generation) > 0
}

type identity struct {
	Version                              int
	StoreID, NodeID, ProjectID, Location string
}

type Store struct {
	root string
	info fs.FileInfo
	id   identity
}

// Init is an explicit operator action, never part of Open or recovery.
func Init(root, nodeID, projectID, location string) error {
	if !validIDs(nodeID, projectID, location) {
		return ErrBinding
	}
	d, err := locked(root)
	if err != nil {
		return err
	}
	defer d.close()
	if _, err = d.dir.Readdirnames(1); err != io.EOF {
		return ErrStorage
	}
	var id [16]byte
	rand.Read(id[:])
	return d.put(identityFile, identity{1, hex.EncodeToString(id[:]), nodeID, projectID, location}, false)
}

func Open(root string) (*Store, error) {
	d, err := locked(root)
	if err != nil {
		return nil, err
	}
	defer d.close()
	s := &Store{root: root, info: d.info}
	if d.get(identityFile, &s.id) != nil || s.id.Version != 1 || !nonce.MatchString(s.id.StoreID) ||
		!validIDs(s.id.NodeID, s.id.ProjectID, s.id.Location) {
		return nil, ErrStorage
	}
	// A prior host's scratch or an unexpected directory requires review.
	// Do not walk it, adopt it or try to clean it on startup.
	for {
		entries, err := d.dir.ReadDir(128)
		for _, e := range entries {
			if !e.Type().IsRegular() || e.Name() != identityFile && !entryName.MatchString(e.Name()) {
				return nil, ErrStorage
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *Store) ProjectID() string { return s.id.ProjectID }
func (s *Store) Location() string  { return s.id.Location }

func (s *Store) lock(ctx context.Context, nodeID, projectID string) (*directory, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.id.NodeID != nodeID || s.id.ProjectID != projectID {
		return nil, ErrBinding
	}
	d, err := locked(s.root)
	if err != nil {
		return nil, err
	}
	var id identity
	if !os.SameFile(s.info, d.info) || d.get(identityFile, &id) != nil || id != s.id {
		d.close()
		return nil, ErrStorage
	}
	return d, nil
}

func (s *Store) Check(ctx context.Context, nodeID string) error {
	d, err := s.lock(ctx, nodeID, s.id.ProjectID)
	if err != nil {
		return err
	}
	defer d.close()
	return d.dir.Sync()
}

// The generation record is a local replay guard. A snapshot is only a
// candidate until an independent operator reconciles the scheduler pointer.
type state struct {
	Scope
	StoreID   string
	Phase     string
	Previous  string
	Candidate string
	Confirmed string
	Removal   string
	Writer    string `json:",omitempty"`
}

func stateName(volumeID string) string { return "generation-" + sum([]byte(volumeID)) + ".json" }

func (s *Store) current(d *directory, volumeID string) (state, error) {
	var v state
	err := d.get(stateName(volumeID), &v)
	if errors.Is(err, fs.ErrNotExist) {
		return state{}, nil
	}
	if err != nil || !v.valid() || v.StoreID != s.id.StoreID || v.NodeID != s.id.NodeID ||
		v.ProjectID != s.id.ProjectID || v.VolumeID != volumeID ||
		(v.Previous != "" && !digest.MatchString(v.Previous)) ||
		(v.Candidate != "" && !digest.MatchString(v.Candidate)) {
		return state{}, ErrStorage
	}
	switch v.Phase {
	case "issuing", "issued", "saving":
		if v.Candidate != "" {
			return state{}, ErrStorage
		}
	case "stored":
		if v.Candidate == "" {
			return state{}, ErrStorage
		}
	case "removed":
		if !digest.MatchString(v.Removal) || !v.permits(v.Confirmed) {
			return state{}, ErrStorage
		}
		return v, nil
	default:
		return state{}, ErrStorage
	}
	if v.Removal != "" || v.Confirmed != "" {
		return state{}, ErrStorage
	}
	return v, nil
}

func (v state) permits(head string) bool {
	return head == v.Previous || head != "" && head == v.Candidate
}

func (v state) next(a Scope, head string) error {
	if v.Phase != "" && (v.Phase != "removed" || generation(a.Generation) <= generation(v.Generation) ||
		v.AttemptID == a.AttemptID || v.JobID == a.JobID || v.RunID == a.RunID) {
		return ErrGeneration
	}
	if head != v.Confirmed {
		return ErrBinding
	}
	return nil
}

// Checkout consumes the generation before streaming, even for an empty head.
// A short write or crash cannot be turned into a second launch authorization.
func (s *Store) Checkout(ctx context.Context, a Scope, head string, output io.Writer) error {
	if !a.valid() || output == nil || (head != "" && !digest.MatchString(head)) {
		return ErrBinding
	}
	d, err := s.lock(ctx, a.NodeID, a.ProjectID)
	if err != nil {
		return err
	}
	defer d.close()
	prior, err := s.current(d, a.VolumeID)
	if err != nil {
		return err
	}
	if err = prior.next(a, head); err != nil {
		return err
	}
	v := state{Scope: a, StoreID: s.id.StoreID, Phase: "issuing", Previous: head, Writer: writerID}
	name := stateName(a.VolumeID)
	if err = d.put(name, v, prior.Phase != ""); err != nil {
		return err
	}
	if err = s.object(ctx, d, a.VolumeID, head, output); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	v.Phase = "issued"
	return d.put(name, v, true)
}

// Snapshot stores a candidate once, after the workload has been removed.
// It never updates a scheduler pointer or releases a generation.
func (s *Store) Snapshot(ctx context.Context, a Scope, source io.Reader) (string, error) {
	if !a.valid() || source == nil {
		return "", ErrBinding
	}
	d, err := s.lock(ctx, a.NodeID, a.ProjectID)
	if err != nil {
		return "", err
	}
	defer d.close()
	v, err := s.current(d, a.VolumeID)
	if err != nil {
		return "", err
	}
	if v.Scope != a || v.Phase != "issued" || v.Writer != writerID {
		return "", ErrGeneration
	}
	v.Writer = ""
	v.Phase = "saving"
	name := stateName(a.VolumeID)
	if err = d.put(name, v, true); err != nil {
		return "", err
	}
	head, err := s.saveObject(ctx, d, a.VolumeID, source)
	if err != nil {
		return "", err
	}
	v.Candidate, v.Phase = head, "stored"
	if err = d.put(name, v, true); err != nil {
		return "", err
	}
	return head, nil
}
