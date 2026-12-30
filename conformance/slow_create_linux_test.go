// SPDX-License-Identifier: Apache-2.0

package conformance

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

// Interpose only on this daemon's PATH. Record the invocation times of three
// fixed operations through file timestamps. Never record IDs, input or argv.
const delayedCLI = `#!/bin/sh
set -eu
dir=${0%/*}
if [ "$1" = container ]; then
	case "$2" in
		create)
			if [ ! -f "$dir/hold" ]; then sleep 7; fi
			: >"$dir/create" ;;
		start)
			: >"$dir/start"
			if [ -f "$dir/hold" ]; then exec sleep 45; fi ;;
		exec) : >"$dir/exec" ;;
	esac
fi
exec "$dir/real" "$@"
`

func delayedDocker(t *testing.T, hold bool) (instance, string) {
	t.Helper()
	if os.Getenv("SANDBOXD_TEST_BIN") == "" {
		t.Skip("set SANDBOXD_TEST_BIN for the live Linux test")
	}
	real, err := exec.LookPath("docker")
	if err != nil || !filepath.IsAbs(real) {
		t.Fatal("an absolute Docker CLI path is required")
	}
	root := t.TempDir()
	dir := filepath.Join(root, "slow-create")
	require(t, os.Mkdir(dir, 0700))
	require(t, os.Symlink(real, filepath.Join(dir, "real")))
	require(t, os.WriteFile(filepath.Join(dir, "docker"), []byte(delayedCLI), 0700))
	if hold {
		require(t, os.WriteFile(filepath.Join(dir, "hold"), nil, 0600))
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	return launchQuiet(t, filepath.Join(root, "data"), ""), dir
}

func TestDockerTerminalSlowCreate(t *testing.T) {
	a, dir := delayedDocker(t, false)
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	started, err := a.StartJob(ctx, sdk.NewKey(), sdk.JobRequest{TimeoutSeconds: 60, Command: []string{"sh", "-ec", `
		while [ ! -e ready ]; do sleep .1; done
		cat runs
	`}})
	checkRequest(t, err)
	id := started.Value.ID
	var finished sdk.Job
	defer func() {
		if !finished.Cleanup {
			cancelLiveJob(t, a.Client, id)
		}
	}()

	// Send immediately after admission. A later line on the same shell
	// lets the job count all appends, including any duplicate input.
	sent := time.Now()
	defer func() {
		for _, op := range []string{"create", "start", "exec"} {
			if marker, err := os.Stat(filepath.Join(dir, op)); err == nil {
				t.Logf("Docker %s invoked %v after initial send began", op, marker.ModTime().Sub(sent).Round(time.Millisecond))
			} else {
				t.Errorf("no Docker %s marker", op)
			}
		}
	}()
	key := sdk.NewKey()
	const line = "echo once >> runs && echo sent\n"
	first, err := a.SendTerminal(ctx, key, id, line)
	checkRequest(t, err)
	replay, err := a.SendTerminal(ctx, key, id, line)
	checkRequest(t, err)
	if !first.Value.Accepted || !replay.Value.Accepted || first.OperationID == "" || first.OperationID != replay.OperationID {
		t.Fatal("replayed input did not recover the original receipt")
	}
	waitFirstWrite(t, ctx, a.Client, id, "sent\n")
	if marker, err := os.Stat(filepath.Join(dir, "create")); err != nil || marker.ModTime().Sub(sent) <= 5*time.Second {
		t.Fatal("did not exercise a container create delay beyond five seconds")
	}
	sendLine(t, ctx, a.Client, id, "touch ready; exit")
	finished, err = a.WaitJob(ctx, id)
	checkRequest(t, err)
	if finished.State != "succeeded" || finished.ExitCode != 0 || !finished.Cleanup ||
		finished.Truncated || finished.Stdout != "once\n" || finished.Stderr != "" {
		t.Fatalf("expected one write and clean exit (stdoutBytes=%d stderrBytes=%d truncated=%t exit=%d cleanup=%t)",
			len(finished.Stdout), len(finished.Stderr), finished.Truncated, finished.ExitCode, finished.Cleanup)
	}
	require(t, a.cmd.Process.Signal(os.Interrupt))
	require(t, a.cmd.Wait())
}

func TestDockerTerminalCancelDuringStartup(t *testing.T) {
	// Docker creates and verifies the container. Hold only its start, so
	// cancellation has to interrupt a shell waiting on a real created job.
	a, dir := delayedDocker(t, true)
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	started, err := a.StartJob(ctx, sdk.NewKey(), sdk.JobRequest{TimeoutSeconds: 60, Command: []string{"sleep", "30"}})
	checkRequest(t, err)
	id := started.Value.ID
	var final sdk.Job
	defer func() {
		if !final.Cleanup {
			cancelLiveJob(t, a.Client, id)
		}
	}()
	sendLine(t, ctx, a.Client, id, "echo pending")
	for {
		if _, err := os.Stat(filepath.Join(dir, "start")); err == nil {
			break
		} else if !errors.Is(err, os.ErrNotExist) || ctx.Err() != nil {
			t.Fatal("did not reach container start")
		}
		time.Sleep(50 * time.Millisecond)
	}
	_, err = a.CancelJob(ctx, sdk.NewKey(), id)
	checkRequest(t, err)
	_, err = a.SendTerminal(ctx, sdk.NewKey(), id, "echo late\n")
	var api *sdk.APIError
	if !errors.As(err, &api) || api.StatusCode != 409 || api.Code != "finished" {
		t.Fatal("expected new terminal input to be refused after cancellation")
	}
	final, err = a.WaitJob(ctx, id)
	checkRequest(t, err)
	if final.State != "canceled" || !final.Cleanup {
		t.Fatal("cancellation did not clean up the waiting container")
	}
	require(t, a.cmd.Process.Signal(os.Interrupt))
	require(t, a.cmd.Wait())
	if _, err := os.Stat(filepath.Join(dir, "exec")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("could not confirm absence of shell execution")
	}
}
