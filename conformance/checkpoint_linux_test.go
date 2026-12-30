// SPDX-License-Identifier: Apache-2.0

package conformance

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

// SDK errors can include request URLs and idempotency keys.
func checkRequest(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		var api *sdk.APIError
		if errors.As(err, &api) {
			t.Fatalf("request failed (HTTP %d)", api.StatusCode)
		}
		t.Fatalf("request failed (%T)", err)
	}
}

func launchQuiet(t *testing.T, data, key string) instance {
	t.Helper()
	discard, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	require(t, err)
	defer discard.Close()
	return launchWith(t, data, "", key, discard)
}

func cancelLiveJob(t *testing.T, c *sdk.Client, id string) {
	t.Helper()
	stop, done := context.WithTimeout(context.Background(), 10*time.Second)
	defer done()
	c.CancelJob(stop, sdk.NewKey(), id)
	if job, err := c.WaitJob(stop, id); err != nil || !job.Cleanup {
		t.Error("could not confirm cleanup after cancellation")
	}
}

func sendLine(t *testing.T, ctx context.Context, c *sdk.Client, id, line string) {
	t.Helper()
	ack, err := c.SendTerminal(ctx, sdk.NewKey(), id, line+"\n")
	checkRequest(t, err)
	if !ack.Value.Accepted {
		t.Fatal("terminal input was not accepted")
	}
}

func waitFirstWrite(t *testing.T, parent context.Context, c *sdk.Client, id, want string) {
	t.Helper()
	start := time.Now()
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	defer cancel()
	var last sdk.TerminalOutput
	reason := "timed out"
	for ctx.Err() == nil {
		out, err := c.ReadTerminal(ctx, id, 0)
		if err != nil {
			if ctx.Err() == nil {
				reason = "read failed"
			}
			break
		}
		last = out
		// Cursor zero returns the entire prefix, even across split writes.
		if out.Closed {
			reason = "terminal closed"
			break
		}
		if out.Truncated {
			reason = "output truncated"
			break
		}
		if !strings.HasPrefix(want, string(out.Data)) {
			reason = "unexpected output"
			break
		}
		if len(out.Data) == len(want) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	elapsed := time.Since(start).Round(time.Millisecond)
	probe, stop := context.WithTimeout(parent, time.Second)
	defer stop()
	job, err := c.GetJob(probe, id)
	t.Fatalf("first container write failed after %v (%s, bytes=%d expected=%d cursor=%d closed=%t truncated=%t jobKnown=%t running=%t exit=%d cleanup=%t)",
		elapsed, reason, len(last.Data), len(want), last.Cursor, last.Closed, last.Truncated,
		err == nil, job.State == "running", job.ExitCode, job.Cleanup)
}

func TestDockerLiveCheckpoint(t *testing.T) {
	bin := os.Getenv("SANDBOXD_TEST_BIN")
	if bin == "" {
		t.Skip("set SANDBOXD_TEST_BIN for the live Linux test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	root := t.TempDir()
	source, target := filepath.Join(root, "original"), t.TempDir()
	log, err := os.CreateTemp(root, "events-")
	require(t, err)
	t.Cleanup(func() { log.Close() })
	a := launchWith(t, source, target, "", log, "-checkpoint-on-signal")
	key, err := os.ReadFile(filepath.Join(source, "recovery.key"))
	require(t, err)
	keyPath := filepath.Join(root, "escrow")
	require(t, os.WriteFile(keyPath, key, 0600))
	volume, err := a.CreateVolume(ctx, sdk.NewKey(), "notes")
	checkRequest(t, err)
	v := volume.Value.ID
	overlap := os.Getenv("SANDBOX_CHECKPOINT_COPY_TEST") == "1"
	if overlap {
		// Keep the actual copy observable on fast local disks. The check
		// requires the copying phase on both sides of the acknowledged edit.
		payload := make([]byte, 8<<20)
		for _, path := range []string{"one", "two", "three", "four"} {
			_, err := a.UploadFile(ctx, sdk.NewKey(), v, path, bytes.NewReader(payload))
			checkRequest(t, err)
		}
	}
	jobKey, later := sdk.NewKey(), sdk.NewKey()
	// The job owns the volume from the first visible write until the terminal
	// releases it. A copy of its initial bytes would restore a partial result.
	job := sdk.JobRequest{VolumeID: v, TimeoutSeconds: 60, Command: []string{"sh", "-ec", `
		echo before > notes
		while [ ! -e ready ]; do sleep .1; done
		echo after >> notes
		cat notes
	`}}
	started, err := a.StartJob(ctx, jobKey, job)
	checkRequest(t, err)
	id := started.Value.ID
	settled := false
	defer func() {
		if !settled {
			cancelLiveJob(t, a.Client, id)
		}
	}()
	wait := func(label string, ok func() bool) {
		t.Helper()
		for until := time.Now().Add(20 * time.Second); time.Now().Before(until) && ctx.Err() == nil; time.Sleep(50 * time.Millisecond) {
			if ok() {
				return
			}
		}
		t.Fatalf("timed out waiting for %s", label)
	}
	sendLine(t, ctx, a.Client, id, "while [ ! -s notes ]; do sleep .1; done; cat notes")
	waitFirstWrite(t, ctx, a.Client, id, "before\n")
	require(t, a.cmd.Process.Signal(syscall.SIGUSR1))
	wait("drain while job owns volume", func() bool {
		u, err := a.Usage(ctx)
		checkRequest(t, err)
		return u.Operator != nil && u.Operator.CheckpointPhase == "draining" && u.AdmissionPaused && u.Running == 1
	})
	write := func() error {
		_, err := a.UploadFile(ctx, later, v, "notes", strings.NewReader("new edit"))
		return err
	}
	var api *sdk.APIError
	if err := write(); !errors.As(err, &api) || api.StatusCode != 429 || api.Code != "checkpoint_busy" || api.OperationID != "" {
		t.Fatal("new file edit was not declined before admission")
	}
	sendLine(t, ctx, a.Client, id, "touch ready")
	var during string
	if overlap {
		during = saveDuringCopy(t, ctx, a.Client, v, later)
	}
	const want = "before\nafter\n"
	finished, err := a.WaitJob(ctx, id)
	checkRequest(t, err)
	if !finished.Cleanup || finished.State != "succeeded" || finished.Stdout != want {
		t.Fatal("incomplete live job")
	}
	settled = true

	var report struct {
		Generation    string
		CatalogSHA256 string
		Point         time.Time
	}
	wait("independent completion record", func() bool {
		b, err := os.ReadFile(log.Name())
		require(t, err)
		if bytes.Contains(b, []byte("Checkpoint failed")) {
			t.Fatal("checkpoint failed")
		}
		for _, line := range strings.Split(string(b), "\n") {
			if _, record, ok := strings.Cut(line, "Checkpoint complete "); ok && json.Valid([]byte(record)) {
				require(t, json.Unmarshal([]byte(record), &report))
				return true
			}
		}
		return false
	})
	u, err := a.Usage(ctx)
	checkRequest(t, err)
	if !regexp.MustCompile("^checkpoint-[0-9a-f]{32}$").MatchString(report.Generation) || len(report.CatalogSHA256) != 64 || u.AdmissionPaused || u.Operator == nil || u.Operator.LastCheckpointPoint == nil || !u.Operator.LastCheckpointPoint.Equal(report.Point) {
		t.Fatal("completion and current service point disagree")
	}
	checkRequest(t, write())
	if overlap {
		op, err := a.GetOperationByKey(ctx, later)
		checkRequest(t, err)
		if op.ID != during || op.State != "succeeded" {
			t.Fatal("replay changed the live receipt")
		}
	}
	require(t, a.cmd.Process.Kill())
	a.cmd.Wait()
	fresh := filepath.Join(root, "restored")
	restore := exec.CommandContext(ctx, bin, "-data", fresh, "-key-file", keyPath, "-restore-state", filepath.Join(target, report.Generation), "-expect-sha256", report.CatalogSHA256)
	require(t, restore.Run())
	b := launchQuiet(t, fresh, keyPath)
	var content bytes.Buffer
	checkRequest(t, b.DownloadFile(ctx, v, "notes", &content))
	recovered, err := b.GetJob(ctx, id)
	checkRequest(t, err)
	receipt, err := b.GetOperationByKey(ctx, jobKey)
	checkRequest(t, err)
	if content.String() != want || recovered.Stdout != want || !recovered.Cleanup || recovered.State != "succeeded" || receipt.ID != started.OperationID || receipt.State != "succeeded" {
		t.Fatal("restored file, settled job or original receipt disagrees")
	}
	if _, err = b.GetOperationByKey(ctx, later); !errors.As(err, &api) || api.StatusCode != 404 {
		t.Fatal("later write present or lookup failed")
	}
	require(t, b.cmd.Process.Signal(os.Interrupt))
	require(t, b.cmd.Wait())
	t.Log("job finished during drain, file, output and receipt recovered after abrupt shutdown, later edit absent")
}

// The refused key is safe to reuse only after a definitive pre-admission
// response. Any lost acknowledgement or unknown effect fails the exercise.
func saveDuringCopy(t *testing.T, ctx context.Context, c *sdk.Client, v, key string) string {
	t.Helper()
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		u, err := c.Usage(ctx)
		checkRequest(t, err)
		if u.Operator == nil || !u.AdmissionPaused {
			break
		}
		if u.Operator.CheckpointPhase != "copying" {
			continue
		}
		edit, err := c.UploadFile(ctx, key, v, "notes", strings.NewReader("new edit"))
		var api *sdk.APIError
		if errors.As(err, &api) && api.StatusCode == 429 && api.Code == "checkpoint_busy" && api.OperationID == "" {
			continue
		}
		checkRequest(t, err)
		var live bytes.Buffer
		checkRequest(t, c.DownloadFile(ctx, v, "notes", &live))
		u, err = c.Usage(ctx)
		checkRequest(t, err)
		if u.Operator == nil || u.Operator.CheckpointPhase != "copying" || !u.AdmissionPaused || live.String() != "new edit" || edit.OperationID == "" {
			t.Fatal("could not confirm the acknowledged edit during copying")
		}
		t.Log("edit accepted and read back while the whole-service copy was still in progress")
		return edit.OperationID
	}
	t.Fatal("no observed save during the whole-service copy")
	return ""
}
