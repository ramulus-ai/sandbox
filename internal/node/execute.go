// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

type result struct {
	outcome                string
	execution              *executionMeasurement
	supportsExecutionStart bool
	// A pending acknowledgement permits local measurement only.
	// Never persist the measurement without a matching confirmation.
	measureLimit int
	pendingStart *startFlight
}

// Keep both values from the same exit observation. A nil measurement means
// unknown usage. A proven pre-start failure has zero duration and no start.
type executionMeasurement struct {
	startedAt  time.Time
	durationMS int64
}

func measureExecution(s ProcessState, seconds int) *executionMeasurement {
	if s.Status != "exited" || s.Error != "" || s.StartedAt.IsZero() || s.FinishedAt.Before(s.StartedAt) {
		return nil
	}
	ms := s.FinishedAt.Sub(s.StartedAt).Milliseconds()
	if ms > int64(seconds)*1000 {
		return nil
	}
	return &executionMeasurement{startedAt: s.StartedAt, durationMS: ms}
}

// Use a monotonic timer for each accepted lease. A new lease can replace it
// only while the old timer is live. A wall-clock jump cannot lift stopAt.
func leaseContext(ctx context.Context, e Job) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, time.Until(e.LeaseUntil)-clockMargin)
}

// stopAt also caps the scheduler lease. Include guest teardown, the
// durable receipt and the final network round trip in the job's budget.
// On slow cleanup a stale report still requires operator reconciliation.
var errTimeBudget = errors.New("execution budget exhausted")

const finalReportMargin = 100 * time.Millisecond
const exitWaitLimit = time.Second

func cleanupReserve(seconds int) time.Duration {
	return clockMargin + min(1500*time.Millisecond, time.Duration(seconds)*time.Second/5)
}

func interrupted(ctx context.Context, e Job) result {
	if errors.Is(context.Cause(ctx), errTimeBudget) || !time.Now().Add(clockMargin).Before(e.StopAt) {
		return result{outcome: "timed_out"}
	}
	return result{outcome: "interrupted"}
}

func (a *agent) observe(ctx context.Context, e Job) (bool, error) {
	o, err := a.orders(ctx)
	if err != nil {
		return false, err
	}
	if o == nil || o.AttemptID != e.AttemptID || o.RunID != e.RunID || o.Action == "offer" {
		return false, errStale
	}
	if o.Action == "stop" {
		return true, nil
	}
	if !o.LeaseUntil.Equal(e.LeaseUntil) || !validLease(e.LeaseUntil, time.Now()) {
		return false, errStale
	}
	return false, nil
}

// Only this live call can establish that it never asked the backend to
// start. A failed Start or an on-disk "created" phase after a crash cannot.
// The cleanup receipt still requires verified removal and empty inventory.
func beforeStart(ctx context.Context, e Job) result {
	r := interrupted(ctx, e)
	r.execution = &executionMeasurement{}
	return r
}

type startReply struct {
	canceled               bool
	supportsExecutionStart bool
	err                    error
}

// A startFlight has exactly one writer. The completion channel publishes
// its immutable reply to cleanup and the caller's error path.
type startFlight struct {
	done  chan struct{}
	reply startReply
}

func (f *startFlight) wait() startReply {
	<-f.done
	return f.reply
}

func (a *agent) started(ctx context.Context, e Job) startReply {
	var v struct {
		runView
		SupportsExecutionStart json.RawMessage `json:"supportsExecutionStart"`
	}
	if err := a.control.report(ctx, message{Action: "started", AttemptID: e.AttemptID, JobID: e.JobID}, &v); err != nil {
		return startReply{err: err}
	}
	if v.Cleanup || v.ProjectID != e.ProjectID || v.RunID != e.RunID || v.NodeID != e.NodeID ||
		v.JobID != e.JobID || (v.State != "running" && v.State != "canceling") {
		return startReply{err: errControl}
	}
	support := string(v.SupportsExecutionStart)
	if support != "" && support != "true" && support != "false" {
		return startReply{err: errControl}
	}
	return startReply{canceled: v.State == "canceling", supportsExecutionStart: support == "true"}
}

// A slow reply must not keep the guest running. For ephemeral jobs on
// their final lease the one in-flight report can finish during local
// teardown. Its deadline is monotonic and still leaves the reporting
// margin. No lease extension, renewal, retry or second start is involved.
func (a *agent) confirmStart(parent, work context.Context, e Job, deadline time.Time) (startReply, *startFlight) {
	if e.Runtime != "dedicated" || e.VolumeID != "" || !e.LeaseUntil.Equal(e.StopAt) {
		return a.started(work, e), nil
	}
	ctx, cancel := context.WithDeadline(parent, deadline)
	flight := &startFlight{done: make(chan struct{})}
	go func() {
		defer cancel()
		ack := a.started(ctx, e)
		if ctx.Err() != nil || !time.Now().Before(deadline) {
			ack = startReply{err: errStale}
		}
		flight.reply = ack
		close(flight.done)
	}()
	return flight.untilCleanup(work, deadline)
}

// With an outstanding launch report a short final lease can otherwise
// leave less time than the exit wait itself before the report must stop.
// Reserve up to one exit wait, never more than half the remaining time.
// A prompt acknowledgement still gets the full original execution budget.
func (f *startFlight) untilCleanup(work context.Context, deadline time.Time) (startReply, *startFlight) {
	remaining := time.Until(deadline)
	cutoff := time.After(remaining - min(exitWaitLimit, remaining/2))
	select {
	case <-f.done:
		return f.reply, nil
	case <-work.Done():
		return startReply{}, f
	case <-cutoff:
		return startReply{err: errTimeBudget}, f
	}
}

func (a *agent) execute(parent context.Context, e *Job, g Grant) (result, error) {
	now := time.Now()
	stopAt := now.Add(e.StopAt.Sub(now))
	bounded, stop := context.WithDeadlineCause(parent, stopAt.Add(-cleanupReserve(g.Timeout)), errTimeBudget)
	defer stop()
	ctx, cancel := leaseContext(bounded, *e)
	defer cancel()
	if ctx.Err() != nil {
		return beforeStart(ctx, *e), errStale
	}
	if e.VolumeID != "" {
		d, ok := a.backend.(*engine)
		if !ok || d.store == nil {
			return beforeStart(ctx, *e), errStorage
		}
		stage, err := a.createScratch(ctx, d, e, g)
		if err != nil {
			if errors.Is(err, errJournal) {
				return beforeStart(ctx, *e), err
			}
			if !errors.Is(err, errLostReply) {
				e.Phase = authorized
			}
			return beforeStart(ctx, *e), errStorage
		}
		e.StageID, e.Phase = stage, authorized
		if err = a.journal.save(*e); err != nil {
			return beforeStart(ctx, *e), err
		}
		if err = d.checkout(ctx, *e, g); err != nil {
			return beforeStart(ctx, *e), errStorage
		}
	}
	if _, ok := a.backend.(*engine); ok {
		if err := a.beginCreate(e, creating); err != nil {
			return beforeStart(ctx, *e), err
		}
	}
	id, err := a.backend.Create(ctx, *e, g)
	if err != nil || !identifier.MatchString(id) {
		if !errors.Is(err, errLostReply) {
			e.Phase = authorized
		}
		return beforeStart(ctx, *e), errEngine
	}
	e.ContainerID, e.Phase = id, created
	if err = a.journal.save(*e); err != nil {
		return beforeStart(ctx, *e), err
	}
	// Account for cancellation, fencing or lease loss while preparing the
	// guest. There is exactly one path to Start and it is never retried.
	canceled, err := a.observe(ctx, *e)
	if err != nil || ctx.Err() != nil {
		return beforeStart(ctx, *e), errStale
	}
	if canceled {
		// No start call was made. The scheduler can release the entire hold.
		return result{outcome: "canceled", execution: &executionMeasurement{}}, nil
	}
	if a.backend.Start(ctx, *e) != nil {
		return interrupted(ctx, *e), errEngine
	}
	e.Phase = launched
	if err = a.journal.save(*e); err != nil {
		return interrupted(ctx, *e), err
	}
	ack, pending := a.confirmStart(parent, ctx, *e, stopAt.Add(-clockMargin-finalReportMargin))
	if pending != nil {
		r := interrupted(ctx, *e)
		if ack.err == errTimeBudget && ctx.Err() == nil {
			r.outcome = "timed_out"
		}
		r.measureLimit, r.pendingStart = g.Timeout, pending
		return r, nil
	}
	if ack.err != nil {
		return interrupted(ctx, *e), ack.err
	}
	r := result{outcome: "canceled"}
	if !ack.canceled {
		r, err = a.monitor(bounded, e, g.Timeout)
	}
	r.measureLimit = g.Timeout
	r.supportsExecutionStart = ack.supportsExecutionStart
	return r, err
}

func (a *agent) monitor(parent context.Context, e *Job, seconds int) (result, error) {
	ctx, cancel := leaseContext(parent, *e)
	defer func() { cancel() }()
	poll := time.NewTicker(pollEvery)
	defer poll.Stop()
	state := time.NewTicker(200 * time.Millisecond)
	defer state.Stop()
	renew := time.NewTicker(renewEvery)
	defer renew.Stop()
	for ctx.Err() == nil && time.Now().Add(clockMargin).Before(e.LeaseUntil) {
		select {
		case <-ctx.Done():
			return interrupted(ctx, *e), nil
		case <-state.C:
			s, err := a.backend.State(ctx, *e)
			if ctx.Err() != nil {
				return interrupted(ctx, *e), nil
			}
			if err != nil || s.Error != "" {
				return interrupted(ctx, *e), errEngine
			}
			if s.Status == "running" {
				continue
			}
			if s.Status != "exited" || s.ExitCode == nil || *s.ExitCode < 0 || *s.ExitCode > 255 {
				return interrupted(ctx, *e), errEngine
			}
			r := result{outcome: "failed"}
			if *s.ExitCode == 0 {
				r.outcome = "succeeded"
			}
			r.execution = measureExecution(s, seconds)
			if e.VolumeID != "" && r.outcome == "succeeded" && r.execution == nil {
				return interrupted(ctx, *e), errEngine
			}
			return r, nil
		case <-poll.C:
			canceled, err := a.observe(ctx, *e)
			if err != nil {
				return interrupted(ctx, *e), err
			}
			if canceled {
				return result{outcome: "canceled"}, nil
			}
			if err = a.heartbeat(ctx); err != nil {
				return interrupted(ctx, *e), err
			}
			if a.status == "quarantined" {
				return interrupted(ctx, *e), errStale
			}
		case <-renew.C:
			var until time.Time
			err := a.control.report(ctx, message{Action: "renew", AttemptID: e.AttemptID}, &until)
			now := time.Now()
			if err != nil || ctx.Err() != nil || !now.Add(clockMargin).Before(e.LeaseUntil) ||
				!validLease(until, now) || until.Before(e.LeaseUntil) || until.After(e.StopAt) {
				return interrupted(ctx, *e), errStale
			}
			e.LeaseUntil = until
			if err = a.journal.save(*e); err != nil {
				return interrupted(ctx, *e), err
			}
			if ctx.Err() != nil {
				return interrupted(ctx, *e), errStale
			}
			cancel()
			ctx, cancel = leaseContext(parent, *e)
		}
	}
	return interrupted(ctx, *e), nil
}
