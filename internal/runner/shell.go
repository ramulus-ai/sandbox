// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"context"
	"errors"
	"io"
)

// ShellTarget belongs to a single Run. Both the optional shell and the job
// can arrive first. Publish only after verifying the created container and
// never make a job wait for a terminal client.
type ShellTarget struct {
	created   chan struct{}
	host, job string
	container managed
}

func NewShellTarget() *ShellTarget {
	return &ShellTarget{created: make(chan struct{})}
}

func (t *ShellTarget) publish(host, job, id, attempt string) {
	t.host, t.job = host, job
	t.container = managed{id: id, attempt: attempt}
	close(t.created)
}

// RunShell waits through workspace preparation and Docker startup under the
// job's deadline. The server calls it once and cancels ctx on every job exit,
// including a preparation failure before the target could be published.
func (d Docker) RunShell(ctx context.Context, t *ShellTarget, in io.Reader, out io.Writer) error {
	if _, ok := ctx.Deadline(); !ok || t == nil || t.created == nil {
		return errors.New("a job target and deadline are required")
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.created:
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	c, err := d.connect(ctx)
	if err != nil {
		return err
	}
	defer c.close()
	if c.host != t.host {
		return errors.New("job engine changed")
	}
	job, err := c.waitRunning(ctx, t.job, &t.container)
	if err != nil {
		return err
	}
	return c.exec(ctx, job.id, []string{"sh"}, in, out, out)
}
