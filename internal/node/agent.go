// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"errors"
	"log"
	"os"
	"runtime"
	"slices"
	"strings"
	"time"
)

const (
	pollEvery      = time.Second
	heartbeatEvery = 10 * time.Second
	renewEvery     = 10 * time.Second
)

// Run accepts only the built-in dedicated backend. There is deliberately
// no fallback between runtimes, including while recovering an old journal.
func Run(ctx context.Context, c Config) error {
	if c.Runtime != "dedicated" || c.volumeProject != "" {
		return errConfig
	}
	d, err := localEngine(c.Socket)
	if err != nil {
		return err
	}
	defer d.tr.CloseIdleConnections()
	return run(ctx, c, d)
}

func RunWithHardware(ctx context.Context, c Config, b Backend) error {
	if c.Runtime != "hardware" || c.volumeProject != "" || b == nil {
		return errConfig
	}
	if _, dedicated := b.(*engine); dedicated {
		return errConfig
	}
	return run(ctx, c, b)
}

type agent struct {
	cfg           Config
	bootID        string
	journal       *journal
	backend       Backend
	control       *scheduler
	status        string
	nextHeartbeat time.Time
}

func run(ctx context.Context, c Config, b Backend) error {
	if runtime.GOOS != "linux" || (runtime.GOARCH != "arm64" && runtime.GOARCH != "amd64") ||
		os.Geteuid() <= 0 || os.Getegid() <= 0 || !c.valid() {
		return errConfig
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	bootID := strings.TrimSpace(string(boot))
	if err != nil || !identifier.MatchString(bootID) {
		return errConfig
	}
	j, err := openJournal(c.StateDir, c.NodeID)
	if err != nil {
		return err
	}
	defer j.dir.Close()
	a := &agent{cfg: c, bootID: bootID, journal: j, backend: b}
	// Cleanup must not depend on valid scheduler credentials or connectivity.
	if err = a.recoverLocal(); err != nil {
		return err
	}
	a.control, err = connect(c)
	if err != nil {
		return err
	}
	defer a.control.transport.CloseIdleConnections()
	return a.serve(ctx)
}

func (a *agent) serve(ctx context.Context) error {
	var last error
	delay := pollEvery
	for ctx.Err() == nil {
		err := a.poll(ctx)
		if errors.Is(err, errJournal) {
			return errJournal
		}
		if ctx.Err() != nil {
			break
		}
		if err != nil {
			a.status = ""
			a.nextHeartbeat = time.Time{}
			if err != last {
				log.Print(err)
			}
			delay = min(8*pollEvery, delay*2)
		} else {
			if last != nil {
				log.Print("node reconciliation resumed")
			}
			delay = pollEvery
		}
		last = err
		select {
		case <-ctx.Done():
		case <-time.After(delay):
		}
	}
	if e := a.journal.pending; e != nil && e.Phase != cleaned && e.Phase != requesting {
		return errCleanup
	}
	return nil
}

func (a *agent) check(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	c := a.cfg
	c.Scheduler, c.CA, c.Cert, c.Key, c.StateDir = "", "", "", "", ""
	if err := a.backend.Check(ctx, c); err != nil {
		if errors.Is(err, errArchitecture) {
			return errArchitecture
		}
		return errEngine
	}
	ids, err := a.backend.Inventory(ctx, c.NodeID)
	if err != nil {
		return errCleanup
	}
	if e := a.journal.pending; e != nil && e.Phase == launched {
		if e.VolumeID != "" {
			if len(ids) != 2 || e.ContainerID == e.StageID || !slices.Contains(ids, e.ContainerID) || !slices.Contains(ids, e.StageID) {
				return errCleanup
			}
		} else if len(ids) != 1 || ids[0] != e.ContainerID {
			return errCleanup
		}
	} else if len(ids) != 0 {
		return errCleanup
	}
	if c.volumeProject != "" {
		d, ok := a.backend.(*engine)
		if !ok || d.store == nil || d.store.Check(ctx, c.NodeID) != nil || d.checkScratch(ctx, c.NodeID, a.journal.pending) != nil {
			return errStorage
		}
	}
	return nil
}

func (a *agent) heartbeat(ctx context.Context) error {
	if time.Now().Before(a.nextHeartbeat) {
		return nil
	}
	if err := a.check(ctx); err != nil {
		return err
	}
	inv := inventory{BootID: a.bootID, Attempts: []active{}, Images: []string{a.cfg.Image},
		Runtime: a.cfg.Runtime, HardQuota: true, DefaultDeny: true, Storage: a.cfg.volumeProject != ""}
	if e := a.journal.pending; e != nil && e.Phase != requesting {
		inv.Attempts = append(inv.Attempts, active{AttemptID: e.AttemptID, Generation: e.VolumeGeneration})
	}
	var state string
	if err := a.control.call(ctx, message{Action: "heartbeat", Inventory: &inv}, &state); err != nil {
		return err
	}
	switch state {
	case "ready", "draining", "quarantined":
	default:
		return errControl
	}
	if state != a.status {
		log.Print("node state ", state)
	}
	a.status = state
	a.nextHeartbeat = time.Now().Add(heartbeatEvery)
	return nil
}

// With one slot, two open attempts indicate an inventory mismatch. An order
// never doubles as a grant, even after a claim response was lost.
func (a *agent) orders(ctx context.Context) (*order, error) {
	var items []order
	if err := a.control.call(ctx, message{Action: "orders"}, &items); err != nil {
		return nil, err
	}
	if items == nil || len(items) > 1 {
		return nil, errControl
	}
	if len(items) == 0 {
		return nil, nil
	}
	o := items[0]
	if !identifier.MatchString(o.AttemptID) || !identifier.MatchString(o.RunID) || o.LeaseUntil.IsZero() ||
		(o.Action != "offer" && o.Action != "observe" && o.Action != "stop") {
		return nil, errControl
	}
	return &o, nil
}

func (a *agent) abandon(ctx context.Context, id string) error {
	var ok bool
	if !identifier.MatchString(id) || a.control.call(ctx, message{Action: "abandon", AttemptID: id}, &ok) != nil || !ok {
		return errControl
	}
	return nil
}

func (a *agent) poll(ctx context.Context) error {
	if err := a.recoverLocal(); err != nil {
		return err
	}
	o, err := a.orders(ctx)
	if err != nil {
		return err
	}
	if a.journal.pending != nil {
		return a.reconcile(ctx, o)
	}
	if err = a.heartbeat(ctx); err != nil {
		return err
	}
	if o != nil {
		if o.Action == "offer" || o.Action == "stop" {
			return a.abandon(ctx, o.AttemptID)
		}
		return errStale
	}
	if a.status != "ready" {
		return nil
	}
	var proposal *Offer
	if err = a.control.call(ctx, message{Action: "claim"}, &proposal); err != nil || proposal == nil {
		return err
	}
	return a.accept(ctx, *proposal)
}

func (a *agent) accept(ctx context.Context, o Offer) error {
	j := a.journal
	if a.status != "ready" || j.pending != nil || j.attempts[o.AttemptID] || j.runs[o.RunID] ||
		!o.eligible(a.cfg, time.Now()) {
		return a.abandon(ctx, o.AttemptID)
	}
	if err := a.check(ctx); err != nil {
		_ = a.abandon(ctx, o.AttemptID)
		return err
	}
	e := Job{Runtime: a.cfg.Runtime, NodeID: o.NodeID, ProjectID: o.ProjectID, RunID: o.RunID,
		AttemptID: o.AttemptID, JobID: unique("job_"), LeaseUntil: o.LeaseUntil, Phase: requesting}
	e.VolumeID, e.VolumeGeneration, e.Head, _ = o.volume()
	if d, ok := a.backend.(*engine); ok {
		e.EngineID = d.id
	}
	if err := j.save(e); err != nil {
		return err
	}
	var g Grant
	grantCtx, cancel := context.WithDeadline(ctx, o.LeaseUntil.Add(-clockMargin))
	err := a.control.call(grantCtx, message{Action: "authorizeStart", AttemptID: o.AttemptID}, &g)
	cancel()
	if err != nil || !g.matches(a.cfg, o, time.Now()) {
		return errControl
	}
	e.LeaseUntil, e.StopAt, e.Phase = g.LeaseUntil, g.StopAt, authorized
	if err = j.save(e); err != nil {
		return err
	}

	result, execErr := a.execute(ctx, &e, g)
	// Even if a journal write failed, stop the actual guest. The last durable
	// phase will make recovery verify removal again before any new admission.
	err = a.finalize(ctx, e, result, true)
	if result.pendingStart != nil {
		// Join even when local verification failed.
		execErr = result.pendingStart.wait().err
	}
	if err != nil {
		return err
	}
	if errors.Is(execErr, errJournal) {
		return errJournal
	}
	if e.VolumeID != "" {
		// Keep the journaled slot occupied until the independent fence.
		return execErr
	}
	// Shutdown cancels execution, but a final bounded cleanup report may
	// still settle the attempt within its authorization window.
	if err = a.finish(context.WithoutCancel(ctx)); err != nil {
		return err
	}
	return execErr
}

func (a *agent) recoverLocal() error {
	e := a.journal.pending
	if e == nil {
		return nil
	}
	if e.Runtime != a.cfg.Runtime || (e.VolumeID != "" && e.ProjectID != a.cfg.volumeProject) {
		return errJournal
	}
	if e.Phase == requesting || e.Phase == cleaned {
		return nil
	}
	return a.cleanup(*e, result{outcome: "interrupted"})
}

// A lost grant can leave either an offer or a consumed intent. Never ask
// authorizeStart again. A missing final order cannot prove the outcome of
// a lost finish. Present the discrepancy to the scheduler before retiring
// the local slot and retain a separate unresolved receipt indefinitely.
func (a *agent) reconcile(ctx context.Context, o *order) error {
	e := *a.journal.pending
	if o != nil && (o.AttemptID != e.AttemptID || o.RunID != e.RunID) {
		return errStale
	}
	if e.Phase == requesting {
		if o != nil && (o.Action == "offer" || o.Action == "stop") {
			if err := a.abandon(ctx, e.AttemptID); err == nil {
				e.Phase = returned
				return a.journal.save(e)
			} else if o.Action == "offer" {
				return err
			}
		}
		if err := a.cleanup(e, result{outcome: "interrupted"}); err != nil {
			return err
		}
		e = *a.journal.pending
	}
	if o == nil {
		a.nextHeartbeat = time.Time{}
	}
	if err := a.heartbeat(ctx); err != nil {
		return err
	}
	if o == nil {
		e.Phase = unresolved
		a.nextHeartbeat = time.Time{}
		if err := a.journal.save(e); err != nil {
			return err
		}
		return errStale
	}
	if o.Action == "offer" || a.status == "quarantined" || !time.Now().Before(e.LeaseUntil) {
		return errStale
	}
	if e.VolumeID != "" {
		return a.waitFence(ctx, e, o)
	}
	return a.finish(ctx)
}

func (a *agent) cleanup(e Job, r result) error {
	if e.Phase == published {
		r.outcome = "succeeded"
	}
	// Recovery can remove resources, but may never initiate a publication.
	return a.finalize(context.Background(), e, r, false)
}

// Persist the exact object expected before Docker can accept a create.
// A name lookup may still be empty after a lost reply or process death.
func (a *agent) beginCreate(e *Job, phase phase) error {
	next := *e
	next.Phase = phase
	if err := a.journal.save(next); err != nil {
		return err
	}
	*e = next
	return nil
}

// A pending create needs positive ownership evidence. Record the ID before
// removal so another crash can safely reconcile an already absent object.
func (a *agent) resolveCreate(ctx context.Context, d *engine, e *Job) error {
	if e.Phase != allocating && e.Phase != staging && e.Phase != creating {
		return nil
	}
	if !d.sameEngine(ctx, *e) {
		return errCleanupIdentity
	}
	switch e.Phase {
	case allocating:
		if d.scratch(ctx, *e) != nil {
			return errCleanupCreate
		}
		e.Phase = authorized
	case staging:
		x, err := d.stage(ctx, *e)
		if err != nil {
			return errCleanupCreate
		}
		e.StageID, e.Phase = x.ID, authorized
	case creating:
		x, err := d.inspect(ctx, *e)
		if err != nil {
			return errCleanupCreate
		}
		e.ContainerID, e.Phase = x.ID, created
	}
	return a.journal.save(*e)
}

func (a *agent) finalize(live context.Context, e Job, r result, mayPublish bool) error {
	start := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var proof string
	var err error
	if d, ok := a.backend.(*engine); ok {
		// Check the final inventory once, after any scratch removal below.
		if err := a.resolveCreate(ctx, d, &e); err != nil {
			return err
		}
		limit := 0
		if r.execution == nil {
			limit = r.measureLimit
		}
		var measured *executionMeasurement
		measured, err = d.removeGuest(ctx, e, limit)
		if err != nil {
			return err
		}
		if measured != nil {
			r.execution = measured
		}
	} else {
		proof, err = a.backend.Remove(ctx, e)
	}
	if err != nil || (e.Runtime == "hardware" && !identifier.MatchString(proof)) ||
		(e.Runtime == "dedicated" && proof != "") {
		return errCleanup
	}
	var storeErr error
	if e.VolumeID != "" {
		d, ok := a.backend.(*engine)
		if !ok || d.store == nil {
			return errStorage
		}
		if mayPublish && r.outcome == "succeeded" {
			storeErr = a.commitWorkspace(live, d, &e)
			if storeErr != nil && e.PublishedRevision == "" {
				r.outcome = "interrupted"
			}
		}
		// Store I/O and the one-shot CAS must never consume the time
		// reserved for destroying and checking scratch.
		cleanupCtx, release := context.WithTimeout(context.Background(), 15*time.Second)
		defer release()
		ctx = cleanupCtx
		if d.removeScratch(ctx, e) != nil {
			return errCleanupScratch
		}
	}
	ids, err := a.backend.Inventory(ctx, e.NodeID)
	if err != nil || len(ids) != 0 {
		return errCleanupInventory
	}
	cleanupMS := time.Since(start).Milliseconds()
	if r.pendingStart != nil {
		// No local cleanup result can stand in for a launch acknowledgement.
		ack := r.pendingStart.wait()
		if ack.err != nil {
			r.execution = nil
		} else {
			r.supportsExecutionStart = ack.supportsExecutionStart
			if ack.canceled {
				r.outcome = "canceled"
			}
		}
	}
	e.Phase = cleaned
	e.Completion = &completion{Outcome: r.outcome, Receipt: unique("cleanup_"),
		CleanupMS: cleanupMS, DestructionReceipt: proof}
	if m := r.execution; m != nil {
		e.Completion.DurationMS = &m.durationMS
		if r.supportsExecutionStart && !m.startedAt.IsZero() {
			e.Completion.ExecutionStartedAt = executionStart(m.startedAt.UTC().Format(executionStartLayout))
		}
	}
	if err := a.journal.save(e); err != nil {
		return err
	}
	if e.VolumeID != "" {
		a.nextHeartbeat = time.Time{}
	}
	return storeErr
}

func (a *agent) finish(ctx context.Context) error {
	e := *a.journal.pending
	if e.Phase != cleaned || e.Completion == nil {
		return errJournal
	}
	var v runView
	err := a.control.report(ctx, message{Action: "finish", AttemptID: e.AttemptID, Completion: e.Completion}, &v)
	if err != nil {
		return err
	}
	if !v.Cleanup || v.State != e.Completion.Outcome || v.RunID != e.RunID || v.ProjectID != e.ProjectID ||
		v.NodeID != e.NodeID || v.JobID != "" && v.JobID != e.JobID {
		return errControl
	}
	e.Phase = settled
	if e.VolumeID != "" {
		a.nextHeartbeat = time.Time{}
	}
	return a.journal.save(e)
}
