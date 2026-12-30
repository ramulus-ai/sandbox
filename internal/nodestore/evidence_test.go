// SPDX-License-Identifier: AGPL-3.0-only

package nodestore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func receipt(t *testing.T, a Scope, head string) (job, Verification) {
	t.Helper()
	j := job{Scope: a, Runtime: "dedicated", EngineID: "engine", ContainerID: strings.Repeat("b", 64),
		StageID: strings.Repeat("c", 64), LeaseUntil: time.Now().Add(time.Minute).UTC(), Phase: "cleaned",
		CandidateHead: head, Completion: &completion{Outcome: "succeeded", Receipt: "cleanup_a"}}
	q := Verification{a.NodeID, a.ProjectID, "local", a.VolumeID, a.Generation, a.AttemptID, head, private(t), "/test/socket"}
	journal(t, q, j)
	return j, q
}

func journal(t *testing.T, q Verification, j job) string {
	t.Helper()
	b, err := json.Marshal(j)
	require(t, err)
	return writeJournal(t, q, b)
}

func writeJournal(t *testing.T, q Verification, b []byte) string {
	t.Helper()
	data, err := json.Marshal(map[string]any{"version": 1, "data": json.RawMessage(b), "checksum": sum(b)})
	require(t, err)
	path := filepath.Join(q.StateDir, sum([]byte(q.AttemptID))+".json")
	require(t, os.WriteFile(path, data, 0600))
	return path
}

type engineReply map[string]string

func (r engineReply) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Method != "GET" || req.Host != "localhost" {
		return nil, ErrEvidence
	}
	value, ok := r[req.URL.RequestURI()]
	if !ok {
		return nil, ErrEvidence
	}
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(value))}, nil
}

func emptyEngine() engineReply {
	return engineReply{
		"/v1.44/info":                  `{"ID":"engine","OSType":"linux"}`,
		"/v1.44/containers/json?all=1": `[]`,
		"/v1.44/volumes":               `{"Volumes":[],"Warnings":null}`,
	}
}
func absent(ctx context.Context, _ string, j job) error { return inventory(ctx, emptyEngine(), j) }

func TestIndependentRemoval(t *testing.T) {
	s := store(t)
	head := candidate(t, s, scope(1))
	j, q := receipt(t, scope(1), head)
	const containers = "/v1.44/containers/json?all=1"
	const volumes = "/v1.44/volumes"
	other := strings.Repeat("d", 64)
	row := func(id, name, labels, mounts string) string {
		return `[{"Id":"` + id + `","Names":["/` + name + `"],"Labels":` + labels + `,"Mounts":` + mounts + `}]`
	}
	for label, test := range map[string][2]string{
		"wrong daemon":     {"/v1.44/info", `{"ID":"other","OSType":"linux"}`},
		"stopped workload": {containers, row(j.ContainerID, "changed", "{}", "[]")},
		"helper":           {containers, row(j.StageID, "changed", "{}", "[]")},
		"workload name":    {containers, row(other, j.workload(), "{}", "[]")},
		"helper name":      {containers, row(other, j.helper(), "{}", "[]")},
		"attempt":          {containers, row(other, "name", `{"dev.ramulus.node.attempt":"attempt_1"}`, "[]")},
		"node":             {containers, row(other, "name", `{"dev.ramulus.node.owner":"node"}`, "[]")},
		"mount":            {containers, row(other, "name", "{}", `[{"Name":"`+j.scratch()+`"}]`)},
		"volume":           {volumes, `{"Volumes":[{"Name":"` + j.scratch() + `"}]}`},
		"volume label":     {volumes, `{"Volumes":[{"Name":"renamed","Labels":{"dev.ramulus.node.job":"` + j.JobID + `"}}]}`},
		"warning":          {volumes, `{"Volumes":[],"Warnings":["offline"]}`},
		"missing response": {volumes, `{}`},
		"absent response":  {containers, "null"},
	} {
		t.Run(label, func(t *testing.T) {
			r := emptyEngine()
			r[test[0]] = test[1]
			_, err := s.verify(t.Context(), q, func(ctx context.Context, _ string, j job) error { return inventory(ctx, r, j) })
			if !errors.Is(err, ErrEvidence) {
				t.Fatal(err)
			}
		})
	}
	if _, err := s.VerifyRemoval(t.Context(), q); err == nil {
		t.Fatal("accepted absent socket")
	}
	if err := s.Checkout(t.Context(), scope(3), head, io.Discard); err == nil {
		t.Fatal("unconfirmed removal released generation")
	}
	_, err := s.verify(t.Context(), q, absent)
	require(t, err)
	_, err = s.verify(t.Context(), q, func(context.Context, string, job) error { return ErrEvidence })
	if !errors.Is(err, ErrEvidence) {
		t.Fatal("trusted cached receipt")
	}
}

func TestRemovalMeasuredExecution(t *testing.T) {
	s := store(t)
	head := candidate(t, s, scope(1))
	j, q := receipt(t, scope(1), head)
	j.StopAt = j.LeaseUntil
	j.Completion.DurationMS = new(int64) // A measured sub-millisecond job.
	const start = "2026-01-02T03:04:05.123Z"
	// Write the actual node journal extension, independent of the reader's type.
	save := func(j job, extension string) {
		t.Helper()
		raw, err := json.Marshal(j)
		require(t, err)
		b := append(raw[:len(raw)-2], extension+"}}"...)
		writeJournal(t, q, b)
	}
	for _, invalid := range []string{
		`,"executionStartedAt":null`, `,"executionStartedAt":""`,
		`,"executionStartedAt":"2026-01-02T03:04:05Z"`,
		`,"executionStartedAt":"2026-02-30T03:04:05.123Z"`,
		`,"executionStartedAt":"2026-01-02T03:04:05.123+00:00"`,
		`,"unknownTimingField":true`,
	} {
		save(j, invalid)
		if _, err := s.verify(t.Context(), q, absent); !errors.Is(err, ErrEvidence) {
			t.Fatalf("invalid completion %s: %v", invalid, err)
		}
	}
	const measured = `,"executionStartedAt":"` + start + `"`
	for _, drop := range []func(*job){
		func(j *job) { j.ContainerID = "" },
		func(j *job) { j.StopAt = time.Time{} },
		func(j *job) { j.Completion.DurationMS = nil },
	} {
		x, c := j, *j.Completion
		x.Completion = &c
		drop(&x)
		save(x, measured)
		if _, err := s.verify(t.Context(), q, absent); !errors.Is(err, ErrEvidence) {
			t.Fatalf("incomplete execution evidence: %v", err)
		}
	}
	save(j, measured)
	proof, err := s.verify(t.Context(), q, absent)
	require(t, err)
	data, err := json.Marshal(proof.Completion)
	require(t, err)
	if !bytes.Contains(data, []byte(measured)) {
		t.Fatal("removal evidence lost measured start")
	}
	j.Phase = "settled"
	save(j, measured)
	again, err := s.verify(t.Context(), q, absent)
	require(t, err)
	if proof.Fence != again.Fence {
		t.Fatal("settlement changed the removal receipt")
	}
}

func TestJournalAndOperatorBinding(t *testing.T) {
	s := store(t)
	head := candidate(t, s, scope(1))
	j, q := receipt(t, scope(1), head)
	for _, change := range []func(*Verification){
		func(v *Verification) { v.ProjectID = "foreign" }, func(v *Verification) { v.VolumeID = "v2" },
		func(v *Verification) { v.NodeID = "other" }, func(v *Verification) { v.Location = "elsewhere" },
		func(v *Verification) { v.AttemptID = "a2" }, func(v *Verification) { v.Generation = "2" },
		func(v *Verification) { v.Head = "sha256:" + strings.Repeat("a", 64) },
	} {
		v := q
		change(&v)
		if _, err := s.verify(t.Context(), v, absent); err == nil {
			t.Fatal(v)
		}
	}
	for _, change := range []func(*job){
		func(x *job) { x.Phase = "launched" }, func(x *job) { x.Completion = nil }, func(x *job) { x.Runtime = "hardware" },
		func(x *job) { x.Head = head }, func(x *job) { x.Generation = "2" }, func(x *job) { x.NodeID = "foreign" },
		func(x *job) { x.CandidateHead = "sha256:" + strings.Repeat("a", 64) }, func(x *job) { x.RunID = "other" },
	} {
		x := j
		change(&x)
		journal(t, q, x)
		if _, err := s.verify(t.Context(), q, absent); err == nil {
			t.Fatal(x)
		}
	}
	name := journal(t, q, j)
	b, err := os.ReadFile(name)
	require(t, err)
	require(t, os.WriteFile(name, bytes.Replace(b, []byte("cleanup_a"), []byte("cleanup_b"), 1), 0600))
	if _, err = s.verify(t.Context(), q, absent); err == nil {
		t.Fatal("accepted bad checksum")
	}
	journal(t, q, j)
	_, err = s.verify(t.Context(), q, func(context.Context, string, job) error {
		x := j
		x.Phase = "unresolved"
		journal(t, q, x)
		return nil
	})
	if err == nil {
		t.Fatal("accepted journal change")
	}
	j.PublishedRevision = "2"
	journal(t, q, j)
	q.Head = ""
	if _, err = s.verify(t.Context(), q, absent); err == nil {
		t.Fatal("accepted old head after confirmed publication")
	}
	q.Head = head
	_, err = s.verify(t.Context(), q, absent)
	require(t, err)
}

func TestNeverCheckedOutAndUnknownPublish(t *testing.T) {
	s := store(t)
	j, q := receipt(t, scope(1), "")
	j.ContainerID = ""
	j.StageID = ""
	j.Completion.Outcome = "interrupted"
	journal(t, q, j)
	_, err := s.verify(t.Context(), q, absent)
	require(t, err)
	if s.Checkout(t.Context(), scope(1), "", io.Discard) == nil {
		t.Fatal("replayed unknown start")
	}
	head := candidate(t, s, scope(3))
	j, q = receipt(t, scope(3), head)
	q.Head = ""
	// The operator confirmed that the lost publish did not change the pointer.
	e, err := s.verify(t.Context(), q, absent)
	require(t, err)
	if e.Candidate != head || e.Confirmed != "" || e.PublishedRevision != "" {
		t.Fatal("inferred success")
	}
	s = reopen(t, s.root)
	if s.Checkout(t.Context(), scope(5), head, io.Discard) == nil {
		t.Fatal("adopted unconfirmed candidate")
	}
	require(t, s.Checkout(t.Context(), scope(5), "", io.Discard))
}
