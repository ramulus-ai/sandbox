// SPDX-License-Identifier: AGPL-3.0-only

package node

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

type gatePipe struct{ bytes.Buffer }

func (*gatePipe) Close() error { return nil }

func TestInertRegistrationOutlivesWorkCutoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		d := &engine{tr: new(http.Transport)}
		calls := 0
		d.tr.RegisterProtocol("http", engineTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			return replyAfter(r, 3*time.Second, 201, `{"ID":"created"}`)
		}))
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		var reply struct{ ID string }
		if err := d.register(ctx, "/containers/create", struct{}{}, &reply); err != nil || reply.ID != "created" || ctx.Err() == nil {
			t.Fatal("cleanup overtook an in-flight inert create")
		}
		if d.register(ctx, "/containers/create", struct{}{}, &reply) == nil || calls != 1 {
			t.Fatal("new create after cutoff")
		}
	})
}

func TestAmbiguousCreateReplies(t *testing.T) {
	for _, tc := range []struct {
		status    int
		body      string
		ambiguous bool
	}{
		{201, `{"ID":`, true}, {503, "", true}, {408, "", true}, {400, "", false},
	} {
		d := &engine{tr: new(http.Transport)}
		d.tr.RegisterProtocol("http", engineTransport(func(r *http.Request) (*http.Response, error) {
			return replyAfter(r, 0, tc.status, tc.body)
		}))
		var reply struct{ ID string }
		err := d.register(t.Context(), "/containers/create", struct{}{}, &reply)
		if err == nil || errors.Is(err, errLostReply) != tc.ambiguous {
			t.Errorf("status %d, unexpected result %v", tc.status, err)
		}
	}
}

func TestRecoveryWaitsForLateRegistration(t *testing.T) {
	f := newFixture(t)
	e := Job{Runtime: "dedicated", EngineID: "engine", NodeID: f.cfg.NodeID, JobID: unique("job_"), ProjectID: f.offer.ProjectID,
		AttemptID: f.offer.AttemptID, RunID: f.offer.RunID, Phase: requesting, LeaseUntil: f.offer.LeaseUntil}
	d := &engine{tr: new(http.Transport)}
	a := f.agent(t, d)
	if err := a.journal.save(e); err != nil {
		t.Fatal(err)
	}
	e.StopAt = e.LeaseUntil
	if err := a.beginCreate(&e, creating); err != nil {
		t.Fatal(err)
	}
	a.journal.dir.Close()
	a = f.agent(t, d)
	x := container{ID: strings.Repeat("c", 64), Name: "/" + name(e)}
	x.Config.Labels = map[string]string{ownerLabel: e.NodeID, jobLabel: e.JobID, attemptLabel: e.AttemptID}
	body, err := json.Marshal(x)
	if err != nil {
		t.Fatal(err)
	}
	visible, deleted := false, 0
	d.tr.RegisterProtocol("http", engineTransport(func(r *http.Request) (*http.Response, error) {
		switch r.Method + " " + r.URL.Path {
		case "GET /v1.44/info":
			return replyAfter(r, 0, 200, `{"ID":"engine"}`)
		case "GET /v1.44/containers/" + name(e) + "/json", "GET /v1.44/containers/" + x.ID + "/json":
			if !visible {
				return replyAfter(r, 0, 404, "")
			}
			return replyAfter(r, 0, 200, string(body))
		case "DELETE /v1.44/containers/" + x.ID:
			if a.journal.pending.ContainerID != x.ID || a.journal.pending.Phase != created {
				t.Error("removing without durable identity")
			}
			deleted++
			visible = false
			return replyAfter(r, 0, 204, "")
		case "GET /v1.44/containers/json":
			return replyAfter(r, 0, 200, "[]")
		default:
			t.Errorf("unexpected operation %s", r.Method)
			return nil, errEngine
		}
	}))
	if !errors.Is(a.recoverLocal(), errCleanup) || a.journal.pending.Phase != creating || deleted != 0 {
		t.Fatal("premature absence accepted")
	}
	visible = true
	if err := a.recoverLocal(); err != nil {
		t.Fatal(err)
	}
	entry := journalEntry(t, f.cfg, e.AttemptID)
	if deleted != 1 || entry.Phase != cleaned || entry.ContainerID != x.ID || entry.Completion.DurationMS != nil || entry.Completion.Outcome != "interrupted" {
		t.Fatal("late registration was not cleaned conservatively")
	}
}

func TestSlowSingleStart(t *testing.T) {
	for _, tc := range []struct {
		name         string
		grant, delay time.Duration
		started      bool
	}{
		{"slow start", 15 * time.Second, 6 * time.Second, true},
		{"caller cutoff", 4 * time.Second, 6 * time.Second, false},
		{"unresponsive engine", 25 * time.Second, time.Minute, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				e := Job{Runtime: "dedicated", ContainerID: strings.Repeat("a", 64), StopAt: start.Add(tc.grant), LeaseUntil: start.Add(tc.grant)}
				d := &engine{prepared: e.ContainerID, command: []string{"true"}, tr: new(http.Transport)}
				pipe := new(gatePipe)
				var starts int
				path := "/v1.44/containers/" + e.ContainerID
				d.tr.RegisterProtocol("http", engineTransport(func(r *http.Request) (*http.Response, error) {
					switch r.Method + " " + r.URL.Path {
					case "POST " + path + "/attach":
						return &http.Response{StatusCode: 101, Header: http.Header{"Upgrade": {"tcp"}}, Body: pipe}, nil
					case "POST " + path + "/start":
						starts++
						return replyAfter(r, tc.delay, 204, "")
					default:
						t.Fatal("unexpected request")
						return nil, errEngine
					}
				}))
				ctx, cancel := context.WithTimeout(t.Context(), tc.grant)
				defer cancel()
				err := d.Start(ctx, e)
				if (err == nil) != tc.started || strings.HasSuffix(pipe.String(), "start\n") != tc.started || starts != 1 || time.Since(start) > min(10*time.Second, tc.grant) {
					t.Fatalf("error=%v starts=%d elapsed=%s", err, starts, time.Since(start))
				}
				if d.Start(ctx, e) == nil || starts != 1 {
					t.Fatal("replayed launch")
				}
			})
		})
	}
}

// Use the real request deadlines with a virtual clock. A reply delay is
// independent of the time Docker actually acted on a request.
type engineTransport func(*http.Request) (*http.Response, error)

func (fn engineTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	return fn(r)
}

func replyAfter(r *http.Request, delay time.Duration, code int, body string) (*http.Response, error) {
	if delay > 0 {
		select {
		case <-r.Context().Done():
			return nil, r.Context().Err()
		case <-time.After(delay):
		}
	}
	return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestCleanupTransportRecovery(t *testing.T) {
	for _, tc := range []struct {
		name                string
		confirmed, measured bool
		deletes             int
	}{
		{"slow identity", true, false, 1},
		{"identity still unavailable", false, false, 0},
		{"changed identity", false, false, 0},
		{"lost delete", true, false, 1},
		{"lost delete still present", false, false, 1},
		{"lost delete changed identity", false, false, 1},
		{"lost inventory", true, false, 1},
		{"lost inspection", true, false, 1},
		{"late exit", true, true, 1},
		{"late during inspection", true, true, 1},
		{"wait error", true, false, 1},
		{"conflicting exit", true, false, 1},
		{"wait never returns", true, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				now := time.Now()
				e := Job{Runtime: "dedicated", EngineID: "original", NodeID: "node", JobID: "job",
					AttemptID: "attempt", ContainerID: strings.Repeat("a", 64), LeaseUntil: now.Add(1050 * time.Millisecond)}
				x := container{ID: e.ContainerID, Name: "/" + name(e)}
				x.Config.Labels = map[string]string{ownerLabel: e.NodeID, jobLabel: e.JobID, attemptLabel: e.AttemptID}
				code := 137
				x.State = ProcessState{Status: "exited", ExitCode: &code, StartedAt: now.Add(-time.Second), FinishedAt: now}
				body, err := json.Marshal(x)
				if err != nil {
					t.Fatal(err)
				}
				infos, deletes, inventories, waits, inspections := 0, 0, 0, 0, 0
				reader, writer := io.Pipe()
				defer reader.Close()
				d := &engine{id: e.EngineID, input: writer, tr: new(http.Transport)}
				path := "/v1.44/containers/" + e.ContainerID
				timing := tc.measured || tc.name == "conflicting exit" || tc.name == "wait never returns" || tc.name == "wait error"
				d.tr.RegisterProtocol("http", engineTransport(func(r *http.Request) (*http.Response, error) {
					switch r.Method + " " + r.URL.Path {
					case "GET /v1.44/info":
						infos++
						var delay time.Duration
						if tc.name == "identity still unavailable" || (infos == 1 && (tc.name == "slow identity" || tc.name == "changed identity")) {
							delay = 12 * time.Second
						}
						if infos > 1 && strings.HasSuffix(tc.name, "changed identity") {
							return replyAfter(r, 0, 200, `{"ID":"different"}`)
						}
						if timing && tc.name != "late during inspection" {
							delay = 900 * time.Millisecond
						}
						return replyAfter(r, delay, 200, `{"ID":"original"}`)
					case "POST " + path + "/wait":
						waits++
						if tc.name == "wait error" {
							return replyAfter(r, 0, 200, `{"StatusCode":137,"Error":{"Message":"wait failed"}}`)
						}
						if tc.name == "wait never returns" {
							return replyAfter(r, time.Minute, 200, `{"StatusCode":137}`)
						}
						if tc.name == "conflicting exit" {
							return replyAfter(r, 800*time.Millisecond, 200, `{"StatusCode":1}`)
						}
						return replyAfter(r, 800*time.Millisecond, 200, `{"StatusCode":137}`)
					case "GET " + path + "/json":
						inspections++
						if tc.name == "lost inspection" && inspections == 1 {
							return nil, io.EOF
						}
						if tc.name == "late during inspection" {
							return replyAfter(r, 200*time.Millisecond, 200, string(body))
						}
						if deletes > 0 && tc.name != "lost delete still present" {
							return replyAfter(r, 0, 404, "")
						}
						return replyAfter(r, 0, 200, string(body))
					case "DELETE " + path:
						deletes++
						if strings.HasPrefix(tc.name, "lost delete") {
							return nil, io.EOF
						}
						return replyAfter(r, 0, 204, "")
					case "GET /v1.44/containers/json":
						inventories++
						if tc.name == "lost inventory" && inventories == 1 {
							return nil, io.ErrUnexpectedEOF
						}
						return replyAfter(r, 0, 200, "[]")
					default:
						t.Error("unexpected engine request")
						return nil, errEngine
					}
				}))
				ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
				defer cancel()
				var measurement *executionMeasurement
				if timing {
					measurement, err = d.removeGuest(ctx, e, 4)
					if err == nil {
						_, err = d.Inventory(ctx, e.NodeID)
					}
					if time.Since(now) > 900*time.Millisecond || waits != 1 {
						t.Fatal("measurement delayed mandatory cleanup or repeated wait")
					}
				} else {
					_, err = d.Remove(ctx, e)
				}
				if (err == nil) != tc.confirmed || err != nil && !errors.Is(err, errCleanup) || deletes != tc.deletes || infos > 2 || inventories > 2 || tc.confirmed && inventories == 0 {
					t.Fatalf("cleanup=%v identity=%d delete=%d inventory=%d", err, infos, deletes, inventories)
				}
				if (measurement != nil) != tc.measured || measurement != nil && (measurement.durationMS != 1000 || !measurement.startedAt.Equal(x.State.StartedAt)) {
					t.Fatal("wrong execution evidence")
				}
			})
		})
	}
}
