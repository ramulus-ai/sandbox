// SPDX-License-Identifier: Apache-2.0

package main

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/ramulus-ai/sandbox/sdk"
)

func (a *app) print(r reply) error {
	if a.json {
		if r.Key == "" && r.Path == "" {
			return json.NewEncoder(a.out).Encode(r.Value)
		}
		return json.NewEncoder(a.out).Encode(r)
	}
	if r.OperationID != "" {
		fmt.Fprintln(a.errOut, "Operation", r.OperationID)
	}
	if r.Path != "" {
		fmt.Fprintln(a.out, "Saved", r.Path)
	}
	switch v := r.Value.(type) {
	case nil:
	case items:
		if len(v.Items) == 0 {
			fmt.Fprintln(a.out, "No items")
		}
		for _, item := range v.Items {
			summary(a.out, item)
		}
	case sdk.Usage:
		fmt.Fprintf(a.out, "Jobs  %d running  ·  %d completed  ·  %d succeeded  ·  %d interrupted  ·  %d pending cleanup\n", v.Running, v.Jobs.Completed, v.Jobs.Succeeded, v.Jobs.Interrupted, v.CleanupPending)
		fmt.Fprintf(a.out, "Allocation  %d wall ms  ·  %d vCPU ms\n", v.Jobs.WallMS, v.Jobs.AllocatedCPUms)
		fmt.Fprintf(a.out, "Storage  %d volumes  ·  %d changed  ·  %d snapshots\n", v.Volumes, v.ChangedVolumes, v.Snapshots)
		fmt.Fprintf(a.out, "Backup  configured %t  ·  online %t  ·  %d warnings  ·  %d errors  ·  admission paused %t\n", v.BackupConfigured, v.BackupOnline, v.BackupWarnings, v.BackupErrors, v.AdmissionPaused)
		if op := v.Operator; op != nil {
			if op.CheckpointPhase != "" {
				fmt.Fprintf(a.out, "Service checkpoint  %s\n", op.CheckpointPhase)
			}
			if op.LastCheckpointPoint != nil {
				fmt.Fprintf(a.out, "Last verified service point  %s\n", op.LastCheckpointPoint.UTC().Format(time.RFC3339))
			}
			if op.LastCheckpointFailed {
				fmt.Fprintln(a.out, "Last service checkpoint failed. Check the daemon log.")
			}
		}
	case sdk.Info:
		if a.action == "login" {
			fmt.Fprintln(a.out, "Logged in to", a.client)
		}
		role := "device"
		if v.Admin {
			role = "admin"
		}
		fmt.Fprintf(a.out, "Sandbox %s  ·  %s %s\nImage %s  ·  runner ready %t  ·  backup configured %t\n", v.Version, role, v.CredentialID, v.Image, v.RunnerReady, v.BackupConfigured)
		if v.VolumeID != "" {
			fmt.Fprintln(a.out, "Volume scope", v.VolumeID)
		}
		fmt.Fprintf(a.out, "Isolation %s  ·  network %s\nFeatures %s\n", v.Isolation, v.Network, strings.Join(v.Features, ", "))
		l := v.Limits
		fmt.Fprintf(a.out, "Limits  %d CPUs  ·  %d MB  ·  %ds  ·  %d concurrent\nOutput %d bytes  ·  %d volumes of %d bytes\nSource %s\n", l.CPUs, l.MemoryMB, l.TimeoutSeconds, l.Concurrent, l.OutputBytes, l.Volumes, l.VolumeBytes, v.SourceURL)
	case sdk.Job:
		if a.action == "job get" {
			fmt.Fprintf(a.errOut, "Image %s  ·  %d CPUs  ·  %d MB  ·  %ds  ·  network %s\n", v.Image, v.CPUs, v.MemoryMB, v.TimeoutSeconds, v.Network)
		}
		if a.detach {
			fmt.Fprintf(a.out, "Job %s  ·  %s\nsandbox job wait %s\n", v.ID, v.State, v.ID)
			break
		}
		if r.Path == "" && v.Stdout != "" {
			if _, err := io.WriteString(a.out, v.Stdout); err != nil {
				return err
			}
		}
		if v.Stderr != "" {
			fmt.Fprint(a.errOut, v.Stderr)
		}
		if v.Error != "" {
			fmt.Fprintln(a.errOut, v.Error)
		}
		if v.Truncated {
			fmt.Fprintln(a.errOut, "Output truncated")
		}
		w := a.errOut
		if a.action == "demo" {
			w = a.out
		}
		if v.State == "running" {
			summary(w, v)
			break
		}
		cleanup := "unconfirmed"
		if v.Cleanup {
			cleanup = "confirmed"
		}
		fmt.Fprintf(w, "Job %s  ·  %s  ·  exit %d  ·  cleanup %s\n", v.ID, v.State, v.ExitCode, cleanup)
	default:
		summary(a.out, v)
	}
	return nil
}

func summary(w io.Writer, data any) {
	switch v := data.(type) {
	case sdk.Job:
		fmt.Fprintf(w, "%s  %s  %s  volume %s  operation %s\n", v.ID, v.State, v.CreatedAt.Format(time.RFC3339), v.VolumeID, v.OperationID)
	case sdk.Volume:
		backup := "no recorded backup"
		if v.LastBackupAt != nil {
			backup = "backup " + v.LastBackupAt.Format(time.RFC3339)
		}
		if v.BackupError != "" {
			backup += "  error " + v.BackupError
		}
		fmt.Fprintf(w, "%s  %s  %q  %s\n", v.ID, v.State, v.Name, backup)
	case sdk.File:
		fmt.Fprintf(w, "%q  %d bytes\n", v.Path, v.Size)
	case sdk.Snapshot:
		fmt.Fprintf(w, "%s  volume %s  %s  automatic %t\n", v.ID, v.VolumeID, v.CreatedAt.Format(time.RFC3339), v.Automatic)
	case sdk.Operation:
		fmt.Fprintf(w, "%s  %s  %s  %s  %s\n", v.ID, v.Action, v.State, v.ResourceID, v.Error)
	case sdk.Credential:
		scope := "all volumes"
		if v.VolumeID != "" {
			scope = "volume " + v.VolumeID
		}
		fmt.Fprintf(w, "%s  %q  %s  expires %s  revoked %t\n", v.ID, v.Name, scope, v.ExpiresAt.Format(time.RFC3339), v.Revoked)
	case sdk.Deletion:
		fmt.Fprintf(w, "%s  deleted %t\n", v.ID, v.Deleted)
	default:
		fmt.Fprintln(w, v)
	}
}
