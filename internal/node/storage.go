// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"time"
)

// VolumeStore exposes immutable, scoped archives. The node never receives
// an authoritative filesystem path, a mutable reference or a fence port.
type VolumeStore interface {
	Check(context.Context, string) error
	ProjectID() string
	Location() string
	Checkout(context.Context, Job, string, io.Writer) error
	Snapshot(context.Context, Job, io.Reader) (string, error)
}

var errStorage = errors.New("volume unavailable or publication unconfirmed")

func scopeID(id string) bool {
	return id != "." && id != ".." && identifier.MatchString(id)
}

func decimal(s string) bool {
	n, err := strconv.ParseInt(s, 10, 64)
	return err == nil && n > 0 && strconv.FormatInt(n, 10) == s
}

// RunWithStorage binds this worker to one operator-provisioned location and
// project. Plain Run and the hardware entry point have no storage authority.
func RunWithStorage(ctx context.Context, c Config, store VolumeStore, project, location string) error {
	if c.Runtime != "dedicated" || store == nil || !scopeID(project) || !scopeID(location) ||
		store.ProjectID() != project || store.Location() != location || !scopeID(c.NodeID) {
		return errConfig
	}
	d, err := localEngine(c.Socket)
	if err != nil {
		return err
	}
	defer d.tr.CloseIdleConnections()
	c.volumeProject, d.store = project, store
	return run(ctx, c, d)
}

func (o Offer) volume() (volume, generation, head string, ok bool) {
	if o.VolumeID == nil && o.Generation == nil && o.Head == nil {
		return "", "", "", true
	}
	if json.Unmarshal(o.VolumeID, &volume) != nil || !scopeID(volume) ||
		json.Unmarshal(o.Generation, &generation) != nil || !decimal(generation) ||
		o.Head != nil && (json.Unmarshal(o.Head, &head) != nil || !digest.MatchString(head)) {
		return "", "", "", false
	}
	return volume, generation, head, true
}

func (o Offer) volumeEligible(c Config) bool {
	id, _, _, ok := o.volume()
	return ok && (c.volumeProject == "" || c.volumeProject == o.ProjectID) &&
		(id == "" || c.Runtime == "dedicated" && c.volumeProject != "" &&
			scopeID(o.RunID) && scopeID(o.AttemptID))
}

func (o Offer) sameVolume(other Offer) bool {
	id, g, h, ok := o.volume()
	oid, og, oh, valid := other.volume()
	return ok && valid && id == oid && g == og && h == oh
}

func (e Job) sameScope(next Job) bool {
	return e.VolumeID == next.VolumeID && e.VolumeGeneration == next.VolumeGeneration && e.Head == next.Head &&
		(e.StageID == "" || e.StageID == next.StageID) && (e.ContainerID == "" || e.ContainerID == next.ContainerID) &&
		(e.CandidateHead == "" || e.CandidateHead == next.CandidateHead) &&
		(e.PublishedRevision == "" || e.PublishedRevision == next.PublishedRevision)
}

func (e Job) validVolume() bool {
	if e.VolumeID == "" {
		return e.VolumeGeneration == "" && e.Head == "" && e.StageID == "" && e.CandidateHead == "" &&
			e.PublishedRevision == "" && e.Phase != publishing && e.Phase != published
	}
	if e.Runtime != "dedicated" || !scopeID(e.VolumeID) || !decimal(e.VolumeGeneration) ||
		!scopeID(e.RunID) || !scopeID(e.AttemptID) || !scopeID(e.ProjectID) || !scopeID(e.NodeID) || e.EngineID == "" ||
		(e.Head != "" && !digest.MatchString(e.Head)) || (e.StageID != "" && !containerPattern.MatchString(e.StageID)) ||
		(e.ContainerID != "" && (!containerPattern.MatchString(e.ContainerID) || e.StageID == "" || e.StageID == e.ContainerID)) {
		return false
	}
	switch e.Phase {
	case requesting, returned:
		if e.StageID != "" {
			return false
		}
	case publishing:
		if e.CandidateHead == "" || e.PublishedRevision != "" {
			return false
		}
	case published:
		if e.PublishedRevision == "" {
			return false
		}
	case cleaned, settled, unresolved:
		if e.Completion == nil || (e.Completion.Outcome == "succeeded") != (e.PublishedRevision != "") {
			return false
		}
	}
	if e.CandidateHead != "" {
		return e.ContainerID != "" && digest.MatchString(e.CandidateHead) &&
			(e.Phase == publishing || e.Phase == published || e.Completion != nil) &&
			(e.PublishedRevision == "" || decimal(e.PublishedRevision))
	}
	return e.PublishedRevision == ""
}

// Persist the candidate before the only CAS. A lost response must leave
// evidence for the operator. Never guess the head, nor retry an old write.
func (a *agent) publish(ctx context.Context, e *Job, head string) error {
	if ctx.Err() != nil || !digest.MatchString(head) || e.Phase != launched || e.VolumeID == "" || e.CandidateHead != "" ||
		!validLease(e.LeaseUntil, time.Now()) {
		return errStorage
	}
	e.Phase, e.CandidateHead = publishing, head
	if err := a.journal.save(*e); err != nil {
		return err
	}
	expected := json.RawMessage("null")
	if e.Head != "" {
		expected, _ = json.Marshal(e.Head)
	}
	m := message{Action: "publishVolume", AttemptID: e.AttemptID, Generation: e.VolumeGeneration, Expected: expected, Head: head}
	var revision string
	if a.control.call(ctx, m, &revision) != nil || !decimal(revision) {
		return errStorage
	}
	e.Phase, e.PublishedRevision = published, revision
	return a.journal.save(*e)
}

// While an operator verifies absence retain the slot and the exact active
// generation. Only the scheduler can accept a fence. A stop order may also
// mean cancellation, in which case the server still refuses an unfenced finish.
func (a *agent) waitFence(ctx context.Context, e Job, o *order) error {
	if e.CandidateHead != "" && e.PublishedRevision == "" {
		return errStorage
	}
	if !validLease(e.LeaseUntil, time.Now()) || !o.LeaseUntil.Equal(e.LeaseUntil) || o.AttemptID != e.AttemptID || o.RunID != e.RunID {
		return errStale
	}
	if o.Action == "stop" {
		err := a.finish(ctx)
		if errors.Is(err, errFencePending) {
			return nil
		}
		return err
	}
	if o.Action != "observe" {
		return errStale
	}
	if time.Until(e.LeaseUntil) > leaseSpan-renewEvery || e.LeaseUntil.Equal(e.StopAt) {
		return nil
	}
	renewCtx, cancel := leaseContext(ctx, e)
	defer cancel()
	var until time.Time
	if a.control.report(renewCtx, message{Action: "renew", AttemptID: e.AttemptID}, &until) != nil ||
		renewCtx.Err() != nil || !validLease(until, time.Now()) || until.Before(e.LeaseUntil) || until.After(e.StopAt) {
		return errStale
	}
	e.LeaseUntil = until
	return a.journal.save(e)
}

func (a *agent) commitWorkspace(parent context.Context, d *engine, e *Job) error {
	ctx, cancel := leaseContext(parent, *e)
	defer cancel()
	stop, err := a.observe(ctx, *e)
	if err != nil || stop {
		return errStorage
	}
	head, err := d.snapshot(ctx, *e)
	if err != nil {
		return errStorage
	}
	return a.publish(ctx, e, head)
}
