// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

// The shell and sample project live entirely inside the disposable job.
const demoBuild = `set -eu
printf '%s\n' 'Hello, Sandbox!' > title.txt
printf '<h1>%s</h1>\n' "$(cat title.txt)" > index.html
grep -qx '<h1>Hello, Sandbox!</h1>' index.html
printf 'Ramulus Sandbox build report\nBuilt index.html (%s bytes)\nTitle check passed\n' "$(wc -c < index.html)"`

func (a *app) run(ctx context.Context) (reply, error) {
	var r reply
	if a.action == "job wait" {
		r.jobID = a.args[0]
	} else {
		// Avoid starting a new job for an output path that already exists.
		if a.path != "" {
			if _, err := os.Lstat(a.path); err == nil {
				return r, fmt.Errorf("%s already exists, choose a new --out file", a.path)
			} else if !errors.Is(err, os.ErrNotExist) {
				return r, err
			}
		}
		a.job.Command = a.argv
		if a.action == "demo" {
			a.job.Command = []string{"sh", "-c", demoBuild}
		}
		started, err := a.client.StartJob(ctx, a.key, a.job)
		r, err = mutation(started, err)
		if err != nil {
			return r, err
		}
		r.jobID = started.Value.ID
		if r.jobID == "" {
			return r, errors.New("server returned an empty job ID")
		}
		if a.detach {
			return r, nil
		}
		if !a.json {
			fmt.Fprintf(a.errOut, "Job %s  ·  Reconnect with sandbox job wait %s\n", r.jobID, r.jobID)
		}
	}
	if a.wait > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, a.wait)
		defer cancel()
	}
	job, err := a.client.WaitJob(ctx, r.jobID)
	if err != nil {
		return r, err
	}
	r.Value = job
	r.failed = job.State != "succeeded" || job.ExitCode != 0 || !job.Cleanup
	if a.path != "" && !r.failed {
		if job.Truncated {
			return r, errors.New("output was truncated, report not saved")
		}
		if a.action == "demo" && (job.VolumeID != "" || strings.TrimSpace(job.Stdout) == "") {
			return r, errors.New("expected a disposable job with a nonempty build report")
		}
		if err := saveNew(a.path, func(w io.Writer) error {
			_, err := io.WriteString(w, job.Stdout)
			return err
		}); err != nil {
			return r, err
		}
		r.Path = a.path
	}
	return r, nil
}
