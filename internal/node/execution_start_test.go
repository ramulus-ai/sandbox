// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"strings"
	"testing"
	"time"
)

type exitGuest struct {
	guest
	state ProcessState
}

func (g *exitGuest) State(context.Context, Job) (ProcessState, error) {
	return g.state, nil
}

func TestExecutionStartAndFinishReplay(t *testing.T) {
	for _, mode := range []string{"legacy", "supported"} {
		t.Run(mode, func(t *testing.T) {
			f := newFixture(t)
			f.startedFields = map[string]any{"otherRunDetail": "ignored"}
			var want executionStart
			if mode == "supported" {
				f.startedFields["supportsExecutionStart"] = true
				want = "2026-01-02T03:04:05.123Z"
			}
			// Truncating the two endpoints before subtraction would give 3 ms.
			start := time.Date(2026, 1, 2, 11, 4, 5, 123900000, time.FixedZone("local", 8*3600))
			g := &exitGuest{state: ProcessState{Status: "exited", ExitCode: new(int),
				StartedAt: start, FinishedAt: start.Add(2300 * time.Microsecond)}}
			f.drop = "finish"
			a := f.agent(t, g)
			if err := a.poll(t.Context()); !errors.Is(err, errControl) || f.count("finish") != 1 {
				t.Fatalf("expected one unconfirmed finish, got %v", err)
			}
			first := <-f.final
			e := journalEntry(t, f.cfg, f.offer.AttemptID)
			if first.ExecutionStartedAt != want || first.DurationMS == nil || *first.DurationMS != 2 ||
				e.Phase != cleaned || !reflect.DeepEqual(e.Completion, &first) {
				t.Fatal("wire and journal must use the same negotiated exit observation")
			}
			a.journal.dir.Close()

			// The scheduler still has an active order after the lost response.
			// Resume from disk without a new grant, start or capability check.
			f.mu.Lock()
			f.closed, f.drop, f.startedFields = false, "", nil
			f.mu.Unlock()
			a = f.agent(t, g)
			if err := a.poll(t.Context()); err != nil {
				t.Fatal(err)
			}
			if f.count("finish") != 2 || f.count("authorizeStart") != 1 || f.count("started") != 1 ||
				g.starts != 1 || a.journal.pending != nil || !reflect.DeepEqual(<-f.final, first) {
				t.Fatal("replay changed the receipt or repeated the launch")
			}
		})
	}
}

func TestExecutionStartRequiresMatchingAckAndMeasurement(t *testing.T) {
	for _, tc := range []struct {
		name, state string
		override    map[string]any
		badAck      bool
	}{
		{"disabled", "succeeded", map[string]any{"supportsExecutionStart": false}, false},
		{"wrong job", "interrupted", map[string]any{"jobId": "other"}, true},
		{"invalid status", "interrupted", map[string]any{"state": "finished"}, true},
		{"string capability", "interrupted", map[string]any{"supportsExecutionStart": "true"}, true},
		{"null capability", "interrupted", map[string]any{"supportsExecutionStart": nil}, true},
		{"unknown duration", "succeeded", nil, false},
		{"canceled before launch", "canceled", nil, false},
		{"sub-millisecond exit", "succeeded", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.startedFields = map[string]any{"supportsExecutionStart": true}
			maps.Copy(f.startedFields, tc.override)
			start := time.Unix(900, 0)
			g := &exitGuest{state: ProcessState{Status: "exited", ExitCode: new(int),
				StartedAt: start, FinishedAt: start.Add(time.Microsecond)}}
			f.stop = tc.name == "canceled before launch"
			if tc.name == "unknown duration" {
				g.state.FinishedAt = start.Add(-time.Millisecond)
			}
			a := f.agent(t, g)
			if err := a.poll(t.Context()); (err != nil) != tc.badAck || err != nil && !errors.Is(err, errControl) {
				t.Fatalf("unexpected launch result: %v", err)
			}
			if f.count("finish") != 1 {
				t.Fatal("missing finish")
			}
			c := <-f.final
			var want executionStart
			if tc.name == "sub-millisecond exit" {
				want = "1970-01-01T00:15:00.000Z"
			}
			known := tc.name == "disabled" || tc.name == "sub-millisecond exit" || f.stop
			if c.Outcome != tc.state || c.ExecutionStartedAt != want || (c.DurationMS != nil) != known ||
				c.DurationMS != nil && *c.DurationMS != 0 {
				t.Fatal("incorrect start evidence or zero-duration semantics")
			}
		})
	}
}

func TestCancelingAckKeepsCleanupMeasurementEnabled(t *testing.T) {
	f := newFixture(t)
	f.claimed, f.consumed = true, true
	f.startedFields = map[string]any{"state": "canceling", "supportsExecutionStart": true}
	a := f.agent(t, &guest{})
	e := Job{Runtime: "dedicated", NodeID: f.cfg.NodeID, ProjectID: f.offer.ProjectID, RunID: f.offer.RunID,
		AttemptID: f.offer.AttemptID, JobID: unique("job_"), LeaseUntil: f.offer.LeaseUntil, Phase: requesting}
	if err := a.journal.save(e); err != nil {
		t.Fatal(err)
	}
	e.Phase, e.StopAt = authorized, e.LeaseUntil.Add(time.Second)
	if err := a.journal.save(e); err != nil {
		t.Fatal(err)
	}
	g := Grant{Offer: f.offer, Command: f.cmd, StopAt: e.StopAt, Network: "none"}
	r, err := a.execute(t.Context(), &e, g)
	if err != nil || r.outcome != "canceled" || !r.supportsExecutionStart || r.measureLimit != g.Timeout || r.execution != nil {
		t.Fatal("canceling acknowledgment must leave measurement to cleanup")
	}
	if err := a.finalize(t.Context(), e, r, true); err != nil {
		t.Fatal(err)
	}
	if c := a.journal.pending.Completion; c.ExecutionStartedAt != "" || c.DurationMS != nil {
		t.Fatal("reported a start without an observed exit")
	}
}

func TestExecutionStartProtocolScope(t *testing.T) {
	for _, dst := range []any{&Offer{}, &Grant{}, &message{}, &report{}} {
		for _, field := range []string{`{"supportsExecutionStart":true}`, `{"executionStartedAt":"2026-01-02T03:04:05.123Z"}`} {
			if strict([]byte(field), dst) == nil {
				t.Errorf("execution timing extension accepted in %T", dst)
			}
		}
	}
}

func TestExecutionStartJournalFormat(t *testing.T) {
	// The checksum covers these exact v1 data bytes.
	const legacy = `{"runtime":"dedicated","nodeId":"node","attemptId":"attempt","projectId":"p","runId":"r",` +
		`"jobId":"job_0123456789abcdef0123456789abcdef","containerId":"guest","leaseUntil":"2026-01-02T03:04:35Z",` +
		`"stopAt":"2026-01-02T03:04:35Z","phase":"cleaned","completion":{"outcome":"succeeded","durationMs":0,` +
		`"cleanupMs":1,"cleanupReceipt":"receipt"}}`
	var old Job
	if strict([]byte(legacy), &old) != nil || !old.valid("node") {
		t.Fatal("legacy receipt rejected")
	}
	if b, err := json.Marshal(old); err != nil || string(b) != legacy {
		t.Fatal("legacy receipt bytes changed")
	}
	for _, raw := range []string{
		`null`, `""`, `123`, `"2026-01-02T03:04:05Z"`, `"2026-01-02T03:04:05.1Z"`,
		`"2026-01-02T03:04:05.1234Z"`, `"2026-01-02T03:04:05.123+00:00"`,
		`"2026-01-02T03:04:05,123Z"`, `"2026-02-30T03:04:05.123Z"`, `"0001-01-01T00:00:00.000Z"`,
	} {
		data := strings.TrimSuffix(legacy, "}}") + `,"executionStartedAt":` + raw + "}}"
		var e Job
		if strict([]byte(data), &e) == nil && e.valid("node") {
			t.Errorf("malformed execution start accepted: %s", raw)
		}
	}
	old.Completion.ExecutionStartedAt = "2026-01-02T03:04:05.000Z"
	if !old.valid("node") {
		t.Fatal("measured zero rejected")
	}
	old.Completion.DurationMS = nil
	if old.valid("node") {
		t.Fatal("start accepted without a duration")
	}
	old.Completion.DurationMS = new(int64)
	old.ContainerID = ""
	if old.valid("node") {
		t.Fatal("start accepted without a guest")
	}
}
