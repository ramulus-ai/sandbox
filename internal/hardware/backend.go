// SPDX-License-Identifier: AGPL-3.0-only

package hardware

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/ramulus-ai/sandbox/internal/hardware/guest"
	"github.com/ramulus-ai/sandbox/internal/node"
)

var _ node.Backend = (*Backend)(nil)

type hostChecks interface {
	verify(context.Context, policy, string) error
	bootID() (string, error)
}
type localHost struct{ path string }

// Backend owns one execution slot. The node journal is the durable authority.
// Recovery can inventory or destroy a guest, never replay a launch.
type Backend struct {
	policy           policy
	policyID         string
	host             hostChecks
	engine, verifier http.RoundTripper

	mu     sync.Mutex
	config node.Config
	slot   *attempt
}

type attempt struct {
	job                 node.Job
	grant               node.Grant
	entry               project
	vm, lease           string
	attempted, launched bool
}

func sameJob(a, b node.Job) bool {
	return a.NodeID == b.NodeID && a.Runtime == b.Runtime && a.ProjectID == b.ProjectID &&
		a.AttemptID == b.AttemptID && a.RunID == b.RunID && a.JobID == b.JobID
}

func (b *Backend) ready(ctx context.Context, c node.Config) error {
	if !b.policy.accepts(c, time.Now()) || b.host.verify(ctx, b.policy, b.policyID) != nil {
		return errHost
	}
	if err := b.checkEngine(ctx, c); err != nil {
		return err
	}
	if _, err := b.verify(ctx, challenge{Action: "ready"}); err != nil {
		return err
	}
	if !time.Now().Before(b.policy.ValidUntil) {
		return errHost
	}
	return nil
}

// Check verifies live host evidence before advertising capacity.
func (b *Backend) Check(ctx context.Context, c node.Config) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.config = node.Config{}
	if err := b.ready(ctx, c); err != nil {
		return err
	}
	b.config = node.Config{NodeID: c.NodeID, Socket: c.Socket, Image: c.Image, Runtime: c.Runtime,
		MaxCPUs: c.MaxCPUs, MaxMemoryMB: c.MaxMemoryMB, MaxTimeout: c.MaxTimeout}
	return nil
}

// Create reserves the slot before the first potentially ambiguous operation.
// Only immutable image metadata and the trusted gate reach the Engine here.
func (b *Backend) Create(ctx context.Context, j node.Job, g node.Grant) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	entry, err := b.policy.authorize(b.config, j, g, time.Now())
	if err != nil || b.slot != nil {
		return "", errGrant
	}
	ctx, cancel := context.WithDeadline(ctx, j.LeaseUntil.Add(-margin))
	defer cancel()
	if err := b.ready(ctx, b.config); err != nil {
		return "", err
	}
	if ids, err := b.Inventory(ctx, j.NodeID); err != nil || len(ids) != 0 {
		return "", errCleanup
	}

	b.slot = &attempt{job: j, entry: entry}
	var out struct {
		ID       string
		Warnings []string
	}
	if b.call(ctx, "POST", "/containers/create?name="+name(j), spec(j, g), 201, &out) != nil ||
		!engineID.MatchString(out.ID) || len(out.Warnings) > 0 {
		return "", errEngine
	}
	j.ContainerID = out.ID
	x, err := b.inspect(ctx, j)
	if err != nil || !x.matches(j, g) || x.State.Status != "created" || !x.State.StartedAt.IsZero() {
		return "", errHost
	}
	g.Command = slices.Clone(g.Command)
	b.slot.job, b.slot.grant = j, g
	return out.ID, nil
}

// Start first boots only the gate. No tenant input crosses the boundary
// until the independent verifier sees this VM and arms its lease watchdog.
func (b *Backend) Start(ctx context.Context, j node.Job) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	a := b.slot
	if a == nil || a.attempted || !sameJob(a.job, j) || a.job.ContainerID != j.ContainerID ||
		j.ContainerID == "" {
		return errGrant
	}
	a.attempted = true
	g := a.grant
	a.grant.Command = nil
	defer clear(g.Command)
	pending := j
	pending.ContainerID = ""
	if _, err := b.policy.authorize(b.config, pending, g, time.Now()); err != nil {
		return err
	}
	ctx, cancel := context.WithDeadline(ctx, j.LeaseUntil.Add(-margin))
	defer cancel()
	if err := b.ready(ctx, b.config); err != nil {
		return err
	}
	x, err := b.inspect(ctx, j)
	if err != nil || x.State.Status != "created" || !x.State.StartedAt.IsZero() || !x.matches(j, g) {
		return errHost
	}
	if b.call(ctx, "POST", "/containers/"+j.ContainerID+"/start", nil, 204, nil) != nil {
		return errEngine
	}
	x, err = b.inspect(ctx, j)
	if err != nil || !x.matches(j, g) || x.State.Status != "running" || x.State.StartedAt.IsZero() {
		return errHost
	}
	q := forJob("lease", j)
	q.CPUs, q.MemoryMB, q.SecretRef = g.CPUs, g.MemoryMB, a.entry.SecretRef
	proof, err := b.verify(ctx, q)
	if err != nil {
		return err
	}
	defer clear(proof.Secret)
	a.vm, a.lease = proof.VM, proof.Lease
	admission := j.LeaseUntil.Add(-margin)
	if proof.ValidUntil.Before(admission) {
		admission = proof.ValidUntil
	}
	ctx, stop := context.WithDeadline(ctx, admission)
	defer stop()
	if err := b.deliver(ctx, j.ContainerID, guest.Launch{Command: g.Command, CPUs: g.CPUs,
		MemoryMB: g.MemoryMB, AdmitUntil: admission, StopAt: j.StopAt, Secret: proof.Secret}); err != nil {
		return err
	}
	a.launched = true
	return nil
}

// State can extend the independent watchdog only for a renewed durable
// scheduler lease. A failed renewal cannot revive an expired VM.
func (b *Backend) State(ctx context.Context, j node.Job) (node.ProcessState, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	a := b.slot
	if a == nil || !a.launched || !sameJob(a.job, j) || j.ContainerID != a.job.ContainerID ||
		!j.StopAt.Equal(a.job.StopAt) || j.LeaseUntil.Before(a.job.LeaseUntil) ||
		j.LeaseUntil.After(j.StopAt) || j.LeaseUntil.After(time.Now().Add(30*time.Second+margin)) {
		return node.ProcessState{}, errGrant
	}
	x, err := b.inspect(ctx, j)
	if err != nil || !x.matches(j, a.grant) || x.State.StartedAt.IsZero() {
		return node.ProcessState{}, errHost
	}
	switch x.State.Status {
	case "exited":
		if x.State.ExitCode == nil || x.State.FinishedAt.Before(x.State.StartedAt) {
			return node.ProcessState{}, errEngine
		}
	case "running":
		if !time.Now().Before(a.job.LeaseUntil) {
			return node.ProcessState{}, errGrant
		}
		if j.LeaseUntil.After(a.job.LeaseUntil) {
			ctx, cancel := context.WithDeadline(ctx, a.job.LeaseUntil)
			defer cancel()
			q := forJob("renew", j)
			q.VM, q.Lease = a.vm, a.lease
			if _, err := b.verify(ctx, q); err != nil {
				return node.ProcessState{}, err
			}
			a.job.LeaseUntil = j.LeaseUntil
		}
	default:
		return node.ProcessState{}, errEngine
	}
	return x.State, nil
}

// Remove works with a new backend and a journal entry alone. A 404 or
// successful DELETE alone never releases the slot or confirms destruction.
func (b *Backend) Remove(ctx context.Context, j node.Job) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.policy.owns(j) || (b.slot != nil && !sameJob(b.slot.job, j)) {
		return "", errCleanup
	}
	if b.slot != nil {
		clear(b.slot.grant.Command)
		b.slot.attempted = true
		b.slot.launched = false
		if known := b.slot.job.ContainerID; known != "" {
			if j.ContainerID != "" && j.ContainerID != known {
				return "", errCleanup
			}
			j.ContainerID = known
		}
	} else {
		b.slot = &attempt{job: j, attempted: true}
	}
	x, err := b.inspect(ctx, j)
	if err == nil {
		j.ContainerID = x.ID
		b.slot.job.ContainerID = x.ID
		err = b.call(ctx, "DELETE", "/containers/"+x.ID+"?force=1&v=0", nil, 204, nil)
		if err != nil {
			return "", errCleanup
		}
		if _, err := b.inspect(ctx, j); !errors.Is(err, errAbsent) {
			return "", errCleanup
		}
	} else if !errors.Is(err, errAbsent) {
		return "", errCleanup
	}
	if ids, err := b.Inventory(ctx, j.NodeID); err != nil || len(ids) != 0 {
		return "", errCleanup
	}
	q := forJob("destroy", j)
	q.VM, q.Lease = b.slot.vm, b.slot.lease
	proof, err := b.verify(ctx, q)
	if err != nil {
		return "", errCleanup
	}
	b.slot = nil
	return proof.Receipt, nil
}
