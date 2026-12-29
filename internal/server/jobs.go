// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

type launch struct {
	VolumeID string   `json:"volumeId"`
	Command  []string `json:"command"`
	Timeout  int      `json:"timeoutSeconds"`
	CPUs     int      `json:"cpus"`
	Memory   int      `json:"memoryMB"`
}

func (s *Server) start(q request) reply {
	l := s.cfg.Limits
	req := launch{CPUs: 1, Memory: min(256, l.MemoryMB), Timeout: min(60, l.TimeoutSeconds)}
	if !decode(q.body, &req) || len(req.Command) == 0 || req.Command[0] == "" || len(req.Command) > 256 ||
		req.CPUs < 1 || req.CPUs > l.CPUs || req.Memory < 32 || req.Memory > l.MemoryMB || req.Timeout < 1 || req.Timeout > l.TimeoutSeconds {
		return invalid
	}
	for _, arg := range req.Command {
		if strings.ContainsRune(arg, 0) {
			return invalid
		}
	}
	if !q.allows(req.VolumeID) {
		return denied
	}
	v := s.db.Volumes[req.VolumeID]
	if req.VolumeID != "" {
		if v == nil {
			return missing
		}
		if !s.available(v) {
			return busy
		}
	}
	count := 0
	for _, job := range s.db.Jobs {
		if !job.Cleanup {
			count++
		}
	}
	if count >= l.Concurrent {
		return fail(429, "concurrency_limit", "Wait for an active job to finish")
	}
	if !q.runnerReady {
		return fail(503, "runner_unavailable", "Check the local Docker engine, resource controls and image")
	}
	if v != nil {
		v.changed()
		v.State = "busy"
	}
	j := &Job{ID: id("job"), OperationID: q.op.ID, VolumeID: req.VolumeID, State: "running", ExitCode: -1, CreatedAt: now(),
		CPUs: req.CPUs, MemoryMB: req.Memory, TimeoutSeconds: req.Timeout, Image: s.cfg.Image, Network: "none"}
	q.op.ResourceID = j.ID
	s.db.Jobs[j.ID] = j
	ctx, cancel := context.WithTimeout(s.ctx, time.Duration(req.Timeout)*time.Second)
	s.jobs[j.ID] = cancel
	s.wg.Add(1)
	go s.execute(ctx, cancel, *j, req.Command)
	return reply{status: 202, data: *j}
}

func workspace(j Job) string {
	if j.VolumeID != "" {
		return j.VolumeID
	}
	return "env_" + strings.TrimPrefix(j.ID, "job_")
}

func (s *Server) execute(ctx context.Context, cancel context.CancelFunc, j Job, argv []string) {
	defer s.wg.Done()
	defer cancel()
	// The admission transaction holds mu until the running job and its receipt
	// have reached stable storage. A disconnected HTTP caller cannot cancel it.
	s.mu.Lock()
	failed := s.fault != nil
	s.mu.Unlock()
	if failed {
		return
	}
	vol := workspace(j)
	var err error
	if j.VolumeID == "" {
		err = s.store.Create(vol)
	}
	if err == nil {
		_, err = s.store.Usage(vol)
	}
	result := runner.Result{ExitCode: -1}
	if err == nil {
		result, err = s.backend.Run(ctx, runner.Spec{ID: j.ID, Image: j.Image, Workspace: s.store.Path(vol), Command: argv,
			CPUs: j.CPUs, MemoryMB: j.MemoryMB, Pids: 128, OutputBytes: s.cfg.Limits.OutputBytes, Network: "none"})
	}
	end := now()
	j.FinishedAt = &end
	j.Stdout, j.Stderr, j.ExitCode, j.Truncated = result.Stdout, result.Stderr, result.ExitCode, result.Truncated
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		j.State = "timed_out"
		j.Error = "deadline_exceeded"
	case ctx.Err() != nil:
		j.State = "canceled"
		j.Error = "canceled"
	case err != nil:
		j.State = "failed"
		j.Error = "execution_failed"
	case j.ExitCode != 0:
		j.State = "failed"
		j.Error = "nonzero_exit"
	default:
		j.State = "succeeded"
	}
	j.Cleanup = s.cleanup(j)
	if !j.Cleanup {
		j.State = "recovery"
		j.Error = "cleanup_pending"
	} else if j.VolumeID != "" {
		if _, e := s.store.Usage(vol); e != nil {
			j.State = "failed"
			j.Error = "workspace_check_failed"
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.jobs, j.ID)
	if term := s.shells[j.ID]; term != nil {
		term.cancel()
		delete(s.shells, j.ID)
	}
	s.finish(j)
	s.save()
}

// Always confirm the old container is gone before removing scratch data or
// granting write access to a persistent volume. Unknown outcomes stay fenced.
func (s *Server) cleanup(j Job) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	if err := s.backend.Cleanup(ctx, j.ID); err != nil {
		return false
	}
	if j.VolumeID != "" {
		return true
	}
	err := s.store.Delete(workspace(j))
	return err == nil || errors.Is(err, os.ErrNotExist)
}

func (s *Server) finish(j Job) {
	s.measure(j)
	if v := s.db.Volumes[j.VolumeID]; v != nil {
		v.State = "recovery"
		if j.Cleanup {
			v.State = "ready"
		}
	}
	if op := s.db.Receipts[j.OperationID]; op != nil {
		op.State = "failed"
		if j.State == "succeeded" || j.State == "interrupted" {
			op.State = j.State
		}
		op.Error = j.Error
		op.FinishedAt = j.FinishedAt
	}
	if j.Cleanup {
		if err := atomicWrite(filepath.Join(s.cfg.DataDir, "results", j.ID), encode(j)); err != nil {
			s.fault = err
			return
		}
		// Keep only the index in the frequently rewritten file.
		j.Stdout, j.Stderr = "", ""
	}
	s.db.Jobs[j.ID] = &j
	if len(s.db.Jobs) > 128 {
		var finished []*Job
		for _, item := range s.db.Jobs {
			if item.Cleanup {
				finished = append(finished, item)
			}
		}
		slices.SortFunc(finished, func(a, b *Job) int { return a.CreatedAt.Compare(b.CreatedAt) })
		for _, old := range finished[:max(len(finished)-100, 0)] {
			delete(s.db.Jobs, old.ID)
		}
	}
}

var jobID = regexp.MustCompile(`^job_[0-9a-f]{32}$`)

func (s *Server) getJob(key string) (*Job, error) {
	if !jobID.MatchString(key) {
		return nil, nil
	}
	if j := s.db.Jobs[key]; j != nil && !j.Cleanup {
		return j, nil
	}
	b, err := os.ReadFile(filepath.Join(s.cfg.DataDir, "results", key))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var j Job
	if err = json.Unmarshal(b, &j); err != nil {
		return nil, err
	}
	return &j, nil
}
