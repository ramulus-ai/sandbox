// SPDX-License-Identifier: Apache-2.0

// Command ide saves an uncommitted draft and verifies recovery on a new volume.
// The source volume and snapshot remain available for a deliberate rollback.
package main

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

const filename = "draft.txt"
const draft = "Uncommitted edits\nSecond line with UTF-8 text ✓\n"

func save(ctx context.Context, log io.Writer) (string, error) {
	client, err := sdk.NewFromEnv()
	if err != nil {
		return "", err
	}
	created, err := client.CreateVolume(ctx, sdk.NewKey(), "ide-draft")
	if err != nil {
		return "", err
	}
	id := created.Value.ID
	fmt.Fprintln(log, "Source volume", id)
	if _, err := client.WakeVolume(ctx, sdk.NewKey(), id); err != nil {
		return "", err
	}
	if _, err := client.UploadFile(ctx, sdk.NewKey(), id, filename, bytes.NewBufferString(draft)); err != nil {
		return "", fmt.Errorf("saving draft on %s: %w", id, err)
	}
	stopped, err := client.StopVolume(ctx, sdk.NewKey(), id)
	if err != nil {
		return "", err
	}
	if stopped.Value.State != "stopped" {
		return "", fmt.Errorf("volume %s did not stop", id)
	}
	snapshot, err := client.CreateSnapshot(ctx, sdk.NewKey(), id)
	if err != nil {
		return "", err
	}
	fmt.Fprintln(log, "Resume on another client with --snapshot", snapshot.Value.ID)
	return snapshot.Value.ID, nil
}

// This client needs only its own credential and the snapshot ID.
func restore(ctx context.Context, log io.Writer, snapshot string) error {
	client, err := sdk.NewFromEnv()
	if err != nil {
		return err
	}
	restored, err := client.RestoreSnapshot(ctx, sdk.NewKey(), snapshot, "ide-recovered")
	if err != nil {
		return err
	}
	id := restored.Value.ID
	fmt.Fprintln(log, "Recovered volume", id)
	if restored.Value.State != "stopped" {
		return fmt.Errorf("expected a stopped volume, got %s", restored.Value.State)
	}
	var data bytes.Buffer
	if err := client.DownloadFile(ctx, id, filename, &data); err != nil {
		return err
	}
	if data.String() != draft {
		return fmt.Errorf("draft on %s differs from the original", id)
	}
	fmt.Fprintf(log, "Verified %d bytes of %s  ·  continue with sandbox volume wake %s\n", data.Len(), filename, id)
	return nil
}

func main() {
	snapshot := flag.String("snapshot", "", "recover an existing example snapshot")
	saveOnly := flag.Bool("save-only", false, "stop after taking a snapshot")
	flag.Parse()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	var err error
	if *snapshot == "" {
		*snapshot, err = save(ctx, os.Stdout)
	}
	if err == nil && !*saveOnly {
		err = restore(ctx, os.Stdout, *snapshot)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
