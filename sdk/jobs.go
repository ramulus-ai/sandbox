// SPDX-License-Identifier: Apache-2.0

package sdk

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"time"
)

func (c *Client) StartJob(ctx context.Context, key string, job JobRequest) (Result[Job], error) {
	if len(job.Command) == 0 || job.Command[0] == "" {
		return Result[Job]{}, errors.New("command must include an executable")
	}
	if job.TimeoutSeconds < 0 || job.CPUs < 0 || job.MemoryMB < 0 {
		return Result[Job]{}, errors.New("job limits cannot be negative")
	}
	return post[Job](ctx, c, key, "jobs", job)
}

func (c *Client) ListJobs(ctx context.Context) ([]Job, error) {
	return list[Job](ctx, c, "jobs")
}

func (c *Client) GetJob(ctx context.Context, id string) (Job, error) {
	return get[Job](ctx, c, "jobs/"+url.PathEscape(id))
}

func (c *Client) CancelJob(ctx context.Context, key, id string) (Result[Job], error) {
	return post[Job](ctx, c, key, "jobs/"+url.PathEscape(id)+"/cancel", struct{}{})
}

// WaitJob reconnects by ID using only GET. It returns every terminal state
// (including recovery) for the caller to inspect. Canceling ctx stops polling
// and leaves the job on the server. On error it returns the last known job.
func (c *Client) WaitJob(ctx context.Context, id string) (Job, error) {
	last := Job{ID: id}
	delay := 150 * time.Millisecond
	failures := 0
	for {
		job, err := c.GetJob(ctx, id)
		if err != nil {
			failures++
			if !transient(err) || failures >= 5 {
				return last, err
			}
		} else {
			failures = 0
			if job.ID != id {
				return last, errors.New("unexpected job ID in response")
			}
			last = job
			switch job.State {
			case "running":
			case "succeeded", "failed", "canceled", "timed_out", "interrupted", "recovery":
				return job, nil
			default:
				return job, fmt.Errorf("unexpected job state %q", job.State)
			}
		}
		if err := pause(ctx, delay); err != nil {
			return last, err
		}
		delay = min(2*delay, 2*time.Second)
	}
}
