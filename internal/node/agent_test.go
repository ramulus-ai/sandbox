// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type guest struct {
	creates, starts, removes                           int
	failCheck, failCreate, failStart, failRemove, hold bool
	id, proof                                          string
	onStart                                            func(Job)
}

func (g *guest) Check(_ context.Context, c Config) error {
	if g.failCheck || c.Key != "" || c.StateDir != "" {
		return errEngine
	}
	return nil
}
func (g *guest) Inventory(context.Context, string) ([]string, error) {
	if g.id != "" {
		return []string{g.id}, nil
	}
	return []string{}, nil
}
func (g *guest) Create(_ context.Context, e Job, x Grant) (string, error) {
	if x.Command[0] == "" || e.JobID == "" || e.Runtime != x.Isolation || e.Phase != authorized {
		return "", errEngine
	}
	g.creates++
	if g.failCreate {
		return "", errEngine
	}
	g.id = "guest"
	return g.id, nil
}
func (g *guest) Start(_ context.Context, e Job) error {
	g.starts++
	if g.onStart != nil {
		g.onStart(e)
	}
	if g.failStart {
		return errEngine
	}
	return nil
}
func (g *guest) State(ctx context.Context, _ Job) (ProcessState, error) {
	if g.hold {
		<-ctx.Done()
		return ProcessState{}, ctx.Err()
	}
	code := 0
	now := time.Now()
	return ProcessState{Status: "exited", ExitCode: &code, StartedAt: now.Add(-time.Second), FinishedAt: now}, nil
}
func (g *guest) Remove(ctx context.Context, e Job) (string, error) {
	g.removes++
	if g.failRemove || ctx.Err() != nil || g.id != "" && e.ContainerID != g.id {
		return "", errCleanup
	}
	g.id = ""
	return g.proof, nil
}

func journalEntry(t *testing.T, c Config, attempt string) Job {
	t.Helper()
	path := filepath.Join(c.StateDir, receiptName(attempt))
	b, err := os.ReadFile(path)
	var r receipt
	var e Job
	if err != nil || json.Unmarshal(b, &r) != nil || json.Unmarshal(r.Data, &e) != nil {
		t.Fatal("journal unavailable")
	}
	if strings.Contains(string(b), "synthetic-command") {
		t.Fatal("command persisted")
	}
	return e
}

func TestDurableIntentAndDeduplication(t *testing.T) {
	f := newFixture(t)
	g := &guest{}
	a := f.agent(t, g)
	g.onStart = func(e Job) {
		onDisk := journalEntry(t, f.cfg, e.AttemptID)
		if onDisk.Phase != created || onDisk.JobID != e.JobID || onDisk.ContainerID != g.id {
			t.Fatal("start before durable identity")
		}
	}
	if err := a.poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	done := journalEntry(t, f.cfg, f.offer.AttemptID)
	if done.Phase != settled || done.Completion.Outcome != "succeeded" || *done.Completion.DurationMS != 1000 ||
		f.count("started") != 1 || f.count("finish") != 1 || g.removes != 1 {
		t.Fatal("job not settled")
	}
	a.journal.dir.Close()
	a = f.agent(t, g)
	a.status = "ready"
	if a.journal.pending != nil {
		t.Fatal("reopened settled work")
	}
	// A restore may deliver either the old attempt or a new ID for its run.
	for _, id := range []string{done.AttemptID, "new_attempt"} {
		f.mu.Lock()
		f.offer.AttemptID = id
		f.consumed = false
		f.closed = false
		o := f.offer
		f.mu.Unlock()
		if err := a.accept(t.Context(), o); err != nil {
			t.Fatal(err)
		}
	}
	if g.starts != 1 || f.count("authorizeStart") != 1 || f.count("abandon") != 2 {
		t.Fatal("replayed a command")
	}
}

func TestLostSchedulerRepliesNeverReplay(t *testing.T) {
	for _, action := range []string{"claim", "authorizeStart", "started", "finish"} {
		t.Run(action, func(t *testing.T) {
			f := newFixture(t)
			f.drop = action
			g := &guest{}
			a := f.agent(t, g)
			if err := a.poll(t.Context()); err == nil {
				t.Fatal("lost response accepted")
			}
			a.journal.dir.Close()
			f.mu.Lock()
			f.drop = ""
			f.mu.Unlock()
			a = f.agent(t, g)
			err := a.poll(t.Context())
			if action == "finish" {
				if !errors.Is(err, errStale) || journalEntry(t, f.cfg, f.offer.AttemptID).Phase != unresolved {
					t.Fatal("claimed a definitive result from missing order")
				}
			} else if err != nil {
				t.Fatal(err)
			}
			if action == "claim" && (g.creates != 0 || f.count("abandon") != 1) {
				t.Fatal("lost claim consumed")
			}
			if action == "authorizeStart" && (g.starts != 0 || f.count("finish") != 1) {
				t.Fatal("lost grant replayed")
			}
			if action == "started" && journalEntry(t, f.cfg, f.offer.AttemptID).Completion.Outcome != "interrupted" {
				t.Fatal("unconfirmed startup treated as success")
			}
			if g.id != "" || g.starts > 1 || f.count("authorizeStart") > 1 || f.count("finish") > 1 || a.journal.pending != nil {
				t.Fatal("recovery invariant")
			}
		})
	}
}

func TestRuntimeAndStorageFencing(t *testing.T) {
	for _, tc := range []string{"draining", "quarantined", "unhealthy", "orphan", "volume", "hardware", "mismatch", "network", "expired", "oversized", "cancel"} {
		t.Run(tc, func(t *testing.T) {
			f := newFixture(t)
			g := &guest{}
			switch tc {
			case "quarantined", "draining":
				f.status = tc
			case "unhealthy":
				g.failCheck = true
			case "orphan":
				g.id = "stray"
			case "volume":
				f.offer.VolumeID = json.RawMessage(`"v"`)
				f.offer.Generation = json.RawMessage(`"1"`)
			case "hardware":
				f.offer.Isolation = "hardware"
			case "mismatch":
				f.changeGrant = func(x *Grant) { x.ProjectID = "different" }
			case "network":
				f.changeGrant = func(x *Grant) { x.Network = "egress" }
			case "expired":
				f.changeGrant = func(x *Grant) { x.LeaseUntil = time.Now() }
			case "oversized":
				f.changeGrant = func(x *Grant) { x.Command = []string{strings.Repeat("a", 65537)} }
			case "cancel":
				f.stop = true
			}
			a := f.agent(t, g)
			_ = a.poll(t.Context())
			if g.starts != 0 || f.count("started") != 0 {
				t.Fatal("started ineligible attempt")
			}
			switch tc {
			case "quarantined", "draining", "unhealthy", "orphan":
				if f.count("claim") != 0 {
					t.Fatal("unready claimed")
				}
			case "hardware", "volume":
				if f.count("authorizeStart") != 0 || f.count("abandon") != 1 {
					t.Fatal("consumed ineligible grant")
				}
			case "cancel":
				if g.removes != 1 || f.count("finish") != 1 || (<-f.final).Outcome != "canceled" {
					t.Fatal("cancellation lost")
				}
			default:
				if g.creates != 0 {
					t.Fatal("created unauthorized guest")
				}
			}
		})
	}
}

func TestRecoveryWithoutSchedulingAuthority(t *testing.T) {
	f := newFixture(t)
	g := &guest{failStart: true, failRemove: true}
	a := f.agent(t, g)
	if err := a.poll(t.Context()); !errors.Is(err, errCleanup) || a.journal.pending.Phase != created {
		t.Fatal("missing cleanup fence")
	}
	a.journal.dir.Close()
	a = f.agent(t, g)
	if !errors.Is(a.poll(t.Context()), errCleanup) || f.count("claim") != 1 || f.count("finish") != 0 {
		t.Fatal("reused uncertain capacity")
	}
	g.failRemove = false
	stopped, cancel := context.WithCancel(t.Context())
	cancel()
	if err := a.poll(stopped); err == nil || g.id != "" || a.journal.pending.Phase != cleaned {
		t.Fatal("cleanup required scheduler access")
	}
	if err := a.poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	if g.starts != 1 || f.count("finish") != 1 || f.count("started") != 0 || (<-f.final).DurationMS != nil {
		t.Fatal("unconfirmed attempt replayed or billed")
	}
}

func TestHardwareNeedsIndependentProof(t *testing.T) {
	f := newFixture(t)
	f.cfg.Runtime = "hardware"
	f.offer.Isolation = "hardware"
	g := &guest{}
	a := f.agent(t, g)
	if !errors.Is(a.poll(t.Context()), errCleanup) || a.journal.pending == nil || f.count("finish") != 0 {
		t.Fatal("released hardware without proof")
	}
	a.cfg.Runtime = "dedicated"
	if !errors.Is(a.recoverLocal(), errJournal) {
		t.Fatal("downgraded recovery")
	}
	a.cfg.Runtime = "hardware"
	g.proof = "verified-proof"
	if err := a.poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	if f.count("finish") != 1 || (<-f.final).DestructionReceipt != g.proof || g.starts != 1 {
		t.Fatal("incorrect destruction receipt")
	}
	if Run(t.Context(), f.cfg) == nil || RunWithHardware(t.Context(), f.cfg, nil) == nil {
		t.Fatal("missing hardware fallback")
	}
}

func TestJournalExclusiveAndFailClosed(t *testing.T) {
	f := newFixture(t)
	a := f.agent(t, &guest{})
	if j, err := openJournal(f.cfg.StateDir, f.cfg.NodeID); err == nil {
		j.dir.Close()
		t.Fatal("concurrent writer")
	}
	e := Job{Runtime: "dedicated", ProjectID: "p", RunID: "r", AttemptID: "a", NodeID: f.cfg.NodeID,
		LeaseUntil: time.Now(), JobID: unique("job_"), Phase: requesting}
	if err := a.journal.save(e); err != nil {
		t.Fatal(err)
	}
	a.journal.dir.Close()
	if _, err := openJournal(f.cfg.StateDir, "other"); err == nil {
		t.Fatal("journal moved to other identity")
	}
	path := filepath.Join(f.cfg.StateDir, receiptName("a"))
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte(strings.Replace(string(b), "requesting", "returned", 1)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := openJournal(f.cfg.StateDir, f.cfg.NodeID); err == nil {
		t.Fatal("corrupt evidence accepted")
	}
	if err = os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(f.cfg.Cert, path); err != nil {
		t.Fatal(err)
	}
	if _, err := openJournal(f.cfg.StateDir, f.cfg.NodeID); err == nil {
		t.Fatal("symlink followed")
	}
}

func TestLeaseInterruptsBlockedGuest(t *testing.T) {
	f := newFixture(t)
	f.changeGrant = func(g *Grant) {
		g.LeaseUntil = time.Now().UTC().Add(800 * time.Millisecond)
		f.offer.LeaseUntil = g.LeaseUntil
	}
	g := &guest{hold: true}
	a := f.agent(t, g)
	start := time.Now()
	_ = a.poll(t.Context())
	if time.Since(start) > 2*time.Second || g.id != "" || g.removes != 1 || f.count("finish") != 1 || (<-f.final).Outcome != "interrupted" {
		t.Fatal("guest outlived lease or missing cleanup")
	}
}

func TestFinalLeaseReservesTimeForCleanup(t *testing.T) {
	f := newFixture(t)
	f.offer.Timeout = 1
	g := &guest{hold: true}
	a := f.agent(t, g)
	if err := a.poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	done := journalEntry(t, f.cfg, f.offer.AttemptID)
	if g.starts != 1 || g.removes != 1 || done.Phase != settled || done.Completion.Outcome != "timed_out" ||
		done.Completion.DurationMS != nil || !done.StopAt.Equal(done.LeaseUntil) || !time.Now().Before(done.StopAt) {
		t.Fatal("final execution lease did not leave time for a verified cleanup report")
	}
}

func TestOnlyLivePreStartFailureProvesZeroExecution(t *testing.T) {
	for _, tc := range []struct {
		name       string
		failCreate bool
		starts     int
	}{{"create", true, 0}, {"start", false, 1}} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			g := &guest{failCreate: tc.failCreate, failStart: !tc.failCreate}
			a := f.agent(t, g)
			if err := a.poll(t.Context()); !errors.Is(err, errEngine) || g.starts != tc.starts || g.removes != 1 || f.count("finish") != 1 || f.count("started") != 0 {
				t.Fatalf("unexpected lifecycle after %s failure: %v", tc.name, err)
			}
			c := <-f.final
			if c.Outcome != "interrupted" || c.Receipt == "" || (tc.failCreate && (c.DurationMS == nil || *c.DurationMS != 0)) || (!tc.failCreate && c.DurationMS != nil) {
				t.Fatal("cleanup lost the distinction between a skipped and an uncertain launch")
			}
		})
	}
}
