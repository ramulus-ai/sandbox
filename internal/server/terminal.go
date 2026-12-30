// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

// A line-oriented pipe to a single shell inside an already limited job. The
// shell belongs to the job rather than to an HTTP connection. No host PTY or
// shell is opened. Each write gets an independent, durable operation receipt.
type shellBackend interface {
	RunShell(context.Context, *runner.ShellTarget, io.Reader, io.Writer) error
}

type terminal struct {
	mu     sync.Mutex
	input  chan string
	cancel context.CancelFunc
	data   []byte
	cursor uint64
	limit  int
	closed bool
}

func (t *terminal) Write(b []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n := len(b)
	t.cursor += uint64(n)
	if n > t.limit {
		b = b[n-t.limit:]
	}
	t.data = append(t.data, b...)
	if extra := len(t.data) - t.limit; extra > 0 {
		copy(t.data, t.data[extra:])
		t.data = t.data[:t.limit]
	}
	return n, nil
}

func (s *Server) openShell(target string, job *jobRuntime) (*terminal, error) {
	in, out, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(job.ctx)
	t := &terminal{input: make(chan string, 8), limit: s.cfg.Limits.OutputBytes, cancel: cancel}
	if s.shells == nil {
		s.shells = map[string]*terminal{}
	}
	s.shells[target] = t
	s.wg.Add(2)
	go func() {
		defer s.wg.Done()
		defer out.Close()
		for {
			select {
			case <-ctx.Done():
				return
			case b := <-t.input:
				if _, err := io.WriteString(out, b); err != nil {
					return
				}
			}
		}
	}()
	go func() {
		defer s.wg.Done()
		defer in.Close()
		defer cancel()
		err := s.backend.(shellBackend).RunShell(ctx, job.shell, in, t)
		if err != nil && ctx.Err() == nil {
			io.WriteString(t, "\n[Shell disconnected. Check the running task before sending more input.]\n")
		}
		t.mu.Lock()
		t.closed = true
		t.mu.Unlock()
	}()
	return t, nil
}

func (s *Server) canAttach(p principal, key string) bool {
	j := s.db.Jobs[key]
	if j == nil || !p.allows(j.VolumeID) {
		return false
	}
	op := s.db.Receipts[j.OperationID]
	return op != nil && (p.sees(op) || j.VolumeID != "" && p.scope == j.VolumeID)
}

func (s *Server) sendInput(q request) reply {
	if _, ok := s.backend.(shellBackend); !ok {
		return fail(501, "unsupported", "Shell access unavailable")
	}
	job, problem := s.attachment(q.principal, q.target)
	if job == nil {
		return problem
	}
	var data struct {
		Input *string `json:"input"`
	}
	if !decode(q.body, &data) || data.Input == nil || len(*data.Input) > 4096 || strings.ContainsRune(*data.Input, 0) {
		return invalid
	}
	if err := s.save(); err != nil {
		return storageFault
	}
	term := s.shells[q.target]
	if term == nil {
		var err error
		term, err = s.openShell(q.target, job)
		if err != nil {
			return fail(503, "shell_error", "Could not open the task shell")
		}
	}
	term.mu.Lock()
	defer term.mu.Unlock()
	if job.ctx.Err() != nil {
		return fail(409, "finished", "Task is no longer running")
	}
	if term.closed {
		return fail(409, "shell_closed", "Task shell has exited")
	}
	if *data.Input != "" {
		select {
		case term.input <- *data.Input:
		default:
			return fail(429, "shell_busy", "Wait for the shell to read its input")
		}
	}
	return success(map[string]bool{"accepted": true})
}

func (s *Server) shellOutput(p principal, r *http.Request) reply {
	key := r.PathValue("id")
	if !s.canAttach(p, key) {
		return missing
	}
	if s.db.Jobs[key].State != "running" {
		return fail(409, "finished", "Task is no longer running")
	}
	term := s.shells[key]
	if term == nil {
		return missing
	}
	var cursor uint64
	if val := r.URL.Query().Get("cursor"); val != "" {
		n, err := strconv.ParseUint(val, 10, 64)
		if err != nil {
			return invalid
		}
		cursor = n
	}
	term.mu.Lock()
	defer term.mu.Unlock()
	if cursor > term.cursor {
		return invalid
	}
	start := term.cursor - uint64(len(term.data))
	data := term.data[max(cursor, start)-start:]
	return success(map[string]any{"cursor": term.cursor, "data": append([]byte{}, data...), "truncated": cursor < start, "closed": term.closed})
}

func (s *Server) features() []string {
	features := []string{"jobs", "files", "volumes", "snapshots", "credentials", "operations", "pairing", "usage"}
	if _, ok := s.backend.(shellBackend); ok {
		features = append(features, "terminal")
	}
	if _, ok := s.backend.(ptyBackend); ok && s.cfg.PTY {
		features = append(features, "pty")
	}
	if s.cfg.PreviewListen != "" {
		features = append(features, "preview")
	}
	return features
}
