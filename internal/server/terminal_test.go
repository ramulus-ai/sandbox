// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/internal/runner"
)

type waitingShell struct {
	*testEngine
	opened   chan *runner.ShellTarget
	ended    chan struct{}
	cleaning chan struct{}
	release  chan struct{}
}

func (e *waitingShell) RunShell(ctx context.Context, target *runner.ShellTarget, _ io.Reader, _ io.Writer) error {
	e.opened <- target
	<-ctx.Done()
	close(e.ended)
	return ctx.Err()
}

func (e *waitingShell) Cleanup(ctx context.Context, _ string) error {
	close(e.cleaning)
	select {
	case <-e.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestLineShellEndsBeforeCleanup(t *testing.T) {
	e := &waitingShell{
		testEngine: new(testEngine), opened: make(chan *runner.ShellTarget, 1),
		ended: make(chan struct{}), cleaning: make(chan struct{}), release: make(chan struct{}),
	}
	f := setup(t, config(t), e)
	defer close(e.release)
	id := field(f.post("jobs", "line-start", `{"command":["hold"]}`, 202), "id")
	path := "jobs/" + id + "/terminal"
	const body = `{"input":"hello\n"}`
	f.post(path, "first-line", body, 200)
	select {
	case target := <-e.opened:
		if target == nil {
			t.Fatal("missing launch target")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shell startup blocked")
	}
	f.post("jobs/"+id+"/cancel", "line-stop", "{}", 200)
	for _, done := range []chan struct{}{e.cleaning, e.ended} {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("waiting shell outlived cancellation")
		}
	}
	// The persisted job still reads running until cleanup is confirmed.
	// Old receipts can be recovered, but no new input can be accepted.
	f.post(path, "first-line", body, 200)
	if !strings.Contains(f.post(path, "next-line", body, 409), `"finished"`) {
		t.Fatal("canceled job accepted new terminal input during cleanup")
	}
}
