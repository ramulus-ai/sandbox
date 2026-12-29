// SPDX-License-Identifier: Apache-2.0

// Command ci builds a small project in a disposable job and saves its report.
// The only integration is the public Go SDK over HTTP.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

// The sample input travels as an argv entry. The runner needs only a POSIX
// shell and basic utilities. Replace the sample with your own build inputs.
const source = `printf 'release-%s\n' "$1"`
const build = `set -eu
printf '%s\n' "$1" > build.sh
sh -n build.sh
sh build.sh 42 > artifact.txt
test "$(cat artifact.txt)" = release-42
printf 'Build passed\nArtifact: %s\nChecks: syntax, release label\n' "$(cat artifact.txt)"`

func pipeline(ctx context.Context, log io.Writer, key, id, path string) error {
	client, err := sdk.NewFromEnv()
	if err != nil {
		return err
	}
	if id == "" {
		fmt.Fprintln(log, "Submission key", key)
		started, err := client.StartJob(ctx, key, sdk.JobRequest{
			Command: []string{"sh", "-c", build, "ci", source},
			CPUs:    1, MemoryMB: 128, TimeoutSeconds: 30,
		})
		if err != nil {
			return err
		}
		id = started.Value.ID
		fmt.Fprintf(log, "Operation %s  ·  resume with --job %s\n", started.OperationID, id)
	}
	job, err := client.WaitJob(ctx, id)
	if err != nil {
		return fmt.Errorf("waiting for job %s: %w", id, err)
	}
	fmt.Fprintf(log, "Job %s  ·  %s  ·  exit %d  ·  cleanup %t\n", id, job.State, job.ExitCode, job.Cleanup)
	if job.VolumeID != "" || job.State != "succeeded" || job.ExitCode != 0 || !job.Cleanup || job.Truncated || job.Stdout == "" {
		return fmt.Errorf("build or report incomplete, inspect job %s", id)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.WriteString(f, job.Stdout)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(path)
		return err
	}
	fmt.Fprintln(log, "Saved", path)
	return nil
}

func main() {
	path := flag.String("out", "ci-report.txt", "new local report file")
	key := flag.String("key", sdk.NewKey(), "stable key for this build submission")
	id := flag.String("job", "", "resume an accepted job by ID")
	flag.Parse()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if err := pipeline(ctx, os.Stdout, *key, *id, *path); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
