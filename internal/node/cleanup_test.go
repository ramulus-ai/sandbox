// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestUnconfirmedStartLeavesTimeForExit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, tc := range []struct {
			name                            string
			remaining, work, reply, elapsed time.Duration
			pending, timedOut               bool
		}{
			{"prompt", 2650, 2150, 30, 30, false, false},
			{"short final lease", 2650, 2150, 2400, 1650, true, true},
			{"slow startup", 400, 300, 390, 200, true, true},
			{"earlier work cutoff", 7000, 5600, 5700, 5600, true, false},
		} {
			start := time.Now()
			f := &startFlight{done: make(chan struct{})}
			go func() { time.Sleep(tc.reply * time.Millisecond); close(f.done) }()
			ctx, cancel := context.WithTimeout(t.Context(), tc.work*time.Millisecond)
			reply, pending := f.untilCleanup(ctx, start.Add(tc.remaining*time.Millisecond))
			cancel()
			if time.Since(start) != tc.elapsed*time.Millisecond || (pending != nil) != tc.pending || (reply.err == errTimeBudget) != tc.timedOut {
				t.Errorf("%s elapsed=%s pending=%t err=%v", tc.name, time.Since(start), pending != nil, reply.err)
			}
			f.wait()
		}
	})
}

// The engine only releases either reply after it has seen both requests.
// This checks overlap without a performance assertion about the test host.
func TestCleanupEvidence(t *testing.T) {
	for _, tc := range []struct {
		name                       string
		deleted, cleaned, measured bool
	}{
		{"matching", true, true, true},
		{"legacy", true, true, true},
		{"late matching", true, true, true},
		{"late legacy", true, true, true},
		{"late cancellation", true, true, true},
		{"late rejection", true, true, false},
		{"different engine", false, false, false},
		{"foreign job", false, false, false},
		{"inventory busy", true, false, false},
		{"delete failed", true, false, false},
		{"wait unavailable", true, true, false},
		{"status mismatch", true, true, false},
		{"invalid status", true, true, false},
		{"never acknowledged", true, true, false},
		{"already expired", true, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			e := Job{Runtime: "dedicated", NodeID: f.cfg.NodeID, EngineID: "engine", ProjectID: f.offer.ProjectID,
				RunID: f.offer.RunID, AttemptID: f.offer.AttemptID, JobID: unique("job_"), Phase: requesting, LeaseUntil: time.Now().Add(3 * time.Second)}
			if tc.name == "already expired" {
				e.LeaseUntil = time.Now().Add(-time.Second)
			}
			var inspected, deleted, inventory, waits atomic.Int32
			info, waiting := make(chan struct{}, 1), make(chan struct{}, 1)
			needWait := tc.name != "never acknowledged" && tc.name != "already expired"
			both := func(here, other chan struct{}) {
				select {
				case here <- struct{}{}:
				default:
					t.Error("duplicate read")
				}
				select {
				case <-other:
				case <-time.After(2 * time.Second):
					t.Error("serial stop and identity checks")
				}
			}
			id := strings.Repeat("a", 64)
			path := "/v1.44/containers/" + id
			removed := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Method + " " + r.URL.Path {
				case "GET /v1.44/info":
					if needWait {
						both(info, waiting)
					}
					if tc.name == "different engine" {
						io.WriteString(w, `{"ID":"other"}`)
						return
					}
					io.WriteString(w, `{"ID":"engine"}`)
				case "POST " + path + "/wait":
					waits.Add(1)
					if needWait {
						both(waiting, info)
					}
					switch tc.name {
					case "wait unavailable":
						w.WriteHeader(503)
					case "status mismatch":
						io.WriteString(w, `{"StatusCode":1}`)
					case "invalid status":
						io.WriteString(w, `{"StatusCode":-1}`)
					default:
						io.WriteString(w, `{"StatusCode":137}`)
					}
				case "GET " + path + "/json":
					inspected.Add(1)
					x := container{ID: id, Name: "/" + name(e)}
					x.Config.Labels = map[string]string{ownerLabel: e.NodeID, jobLabel: e.JobID, attemptLabel: e.AttemptID}
					if tc.name == "foreign job" {
						x.Config.Labels[jobLabel] = "other"
					}
					exit := 137
					if tc.name == "invalid status" {
						exit = -1
					}
					start := time.Unix(900, 0)
					x.State = ProcessState{Status: "exited", ExitCode: &exit, StartedAt: start, FinishedAt: start.Add(420 * time.Millisecond)}
					json.NewEncoder(w).Encode(x)
				case "DELETE " + path:
					if r.URL.Query().Get("force") != "true" || inspected.Load() != 1 {
						t.Error("unverified removal")
					}
					deleted.Add(1)
					if tc.name == "delete failed" {
						w.WriteHeader(503)
						return
					}
					w.WriteHeader(204)
				case "GET /v1.44/containers/json":
					if inventory.Add(1) == 1 {
						close(removed)
					}
					if deleted.Load() != 1 || r.URL.Query().Get("all") != "1" {
						t.Error("incomplete inventory")
					}
					if tc.name == "inventory busy" {
						json.NewEncoder(w).Encode([]map[string]string{{"ID": id}})
						return
					}
					io.WriteString(w, "[]")
				default:
					t.Error("unexpected engine operation")
					w.WriteHeader(400)
				}
			}))
			defer server.Close()
			reader, writer := io.Pipe()
			defer reader.Close()
			d := &engine{id: e.EngineID, input: writer, tr: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
			}}}
			defer d.tr.CloseIdleConnections()
			a := f.agent(t, d)
			if err := a.journal.save(e); err != nil {
				t.Fatal(err)
			}
			e.StopAt, e.Phase, e.ContainerID = e.LeaseUntil, launched, id
			if err := a.journal.save(e); err != nil {
				t.Fatal(err)
			}
			negotiated := !strings.HasSuffix(tc.name, "legacy") && tc.name != "never acknowledged"
			r := result{outcome: "timed_out", measureLimit: 3, supportsExecutionStart: negotiated}
			if tc.name == "never acknowledged" {
				r.measureLimit = 0
			}
			if strings.HasPrefix(tc.name, "late ") {
				// The execution cutoff has passed. The actual start reply can
				// only arrive after the Docker exit measurement and removal.
				f.consumed = true
				f.beforeStartedReply = func(ctx context.Context) {
					select {
					case <-removed:
					case <-ctx.Done():
						t.Error("start reply expired before cleanup")
					}
				}
				if negotiated {
					f.startedFields = map[string]any{"supportsExecutionStart": true}
				}
				if tc.name == "late cancellation" {
					f.startedFields["state"] = "canceling"
				}
				if tc.name == "late rejection" {
					f.startedFields["jobId"] = "other"
				}
				work, cancel := context.WithCancel(t.Context())
				cancel()
				r.supportsExecutionStart = false
				_, r.pendingStart = a.confirmStart(t.Context(), work, e, e.StopAt.Add(-clockMargin-finalReportMargin))
				if r.pendingStart == nil {
					t.Fatal("missing pending start")
				}
			}
			err := a.finalize(t.Context(), e, r, false)
			if d.input != nil || (deleted.Load() == 1) != tc.deleted || (waits.Load() == 1) != needWait {
				t.Fatalf("wrong gate or cleanup operation count, delete %d wait %d", deleted.Load(), waits.Load())
			}
			onDisk := journalEntry(t, f.cfg, e.AttemptID)
			if !tc.cleaned {
				if !errors.Is(err, errCleanup) || onDisk.Phase != launched || onDisk.Completion != nil {
					t.Fatal("invalid proof advanced journal")
				}
				return
			}
			if err != nil || inventory.Load() != 1 || inspected.Load() != 1 || onDisk.Phase != cleaned || onDisk.Completion == nil {
				t.Fatal("missing cleanup evidence")
			}
			if (tc.name == "late cancellation") != (onDisk.Completion.Outcome == "canceled") {
				t.Fatal("wrong cancellation outcome")
			}
			ms := onDisk.Completion.DurationMS
			if (ms != nil) != tc.measured || ms != nil && *ms != 420 {
				t.Fatal("invalid duration evidence")
			}
			var want executionStart
			if negotiated && tc.measured {
				want = "1970-01-01T00:15:00.000Z"
			}
			if onDisk.Completion.ExecutionStartedAt != want {
				t.Fatal("cleanup recorded the wrong execution start")
			}
		})
	}
}

type signalGuest struct {
	guest
	removed chan struct{}
}

func (g *signalGuest) Remove(ctx context.Context, e Job) (string, error) {
	defer close(g.removed)
	return g.guest.Remove(ctx, e)
}

func TestSlowStartReportDoesNotDelayTeardown(t *testing.T) {
	for _, drop := range []bool{false, true} {
		mode := "confirmed"
		if drop {
			mode = "lost"
		}
		t.Run(mode, func(t *testing.T) {
			f := newFixture(t)
			f.offer.Timeout = 3
			f.startedFields = map[string]any{"supportsExecutionStart": true}
			g := &signalGuest{guest: guest{hold: true}, removed: make(chan struct{})}
			// Require local removal before acknowledging launch. Neither the
			// scheduler nor the guest can move the execution deadline.
			f.beforeStartedReply = func(ctx context.Context) {
				select {
				case <-g.removed:
				case <-ctx.Done():
					t.Error("launch report canceled before removal")
				case <-time.After(4 * time.Second):
					t.Error("local cleanup waited for the scheduler")
				}
			}
			if drop {
				f.drop = "started"
			}
			a := f.agent(t, g)
			err := a.poll(t.Context())
			if (err != nil) != drop || (err != nil && !errors.Is(err, errControl)) {
				t.Fatalf("unexpected launch error %v", err)
			}
			e := journalEntry(t, f.cfg, f.offer.AttemptID)
			if g.starts != 1 || g.removes != 1 || f.count("authorizeStart") != 1 || f.count("started") != 1 || f.count("finish") != 1 ||
				e.Phase != settled || e.Completion.Outcome != "timed_out" || e.Completion.DurationMS != nil ||
				e.Completion.ExecutionStartedAt != "" || !time.Now().Before(e.LeaseUntil) {
				t.Fatal("delayed launch reply changed the lease, usage or execution count")
			}
		})
	}
}
