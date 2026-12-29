// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"fmt"
	"io"
	"os"

	"github.com/ramulus-ai/sandbox/sdk"
)

type reply struct {
	Key         string `json:"key,omitempty"`
	OperationID string `json:"operationId,omitempty"`
	Path        string `json:"path,omitempty"`
	Value       any    `json:"value"`
	jobID       string
	failed      bool
}

func value(v any, err error) (reply, error) { return reply{Value: v}, err }

func mutation[T any](r sdk.Result[T], err error) (reply, error) {
	return reply{Key: r.Key, OperationID: r.OperationID, Value: r.Value}, err
}

type items struct {
	Items []any `json:"items"`
}

func list[T any](values []T, err error) (reply, error) {
	rows := make([]any, len(values))
	for i, v := range values {
		rows[i] = v
	}
	return value(items{rows}, err)
}

func (a *app) dispatch(ctx context.Context) (reply, error) {
	if a.action == "logout" {
		return logout()
	}
	c, token, err := a.connect()
	if err != nil {
		return reply{}, err
	}
	a.client = c
	if a.key != "" && !a.json {
		fmt.Fprintln(a.errOut, "Key", a.key)
	}
	args, key := a.args, a.key
	switch a.action {
	case "health":
		return value("ok", c.Health(ctx))
	case "usage":
		return value(c.Usage(ctx))
	case "info":
		return value(c.Info(ctx))
	case "login":
		return a.login(ctx, token)
	case "demo", "run", "job wait":
		return a.run(ctx)
	case "job list":
		return list(c.ListJobs(ctx))
	case "job get":
		return value(c.GetJob(ctx, args[0]))
	case "job cancel":
		return mutation(c.CancelJob(ctx, key, args[0]))
	case "volume list":
		return list(c.ListVolumes(ctx))
	case "volume get":
		return value(c.GetVolume(ctx, args[0]))
	case "volume create":
		return mutation(c.CreateVolume(ctx, key, args[0]))
	case "volume wake":
		return mutation(c.WakeVolume(ctx, key, args[0]))
	case "volume stop":
		return mutation(c.StopVolume(ctx, key, args[0]))
	case "volume delete":
		if a.confirm != args[0] {
			return reply{}, fmt.Errorf("deletion is permanent. Review sandbox file list %s and repeat with --confirm %s. Snapshots survive", args[0], args[0])
		}
		return mutation(c.DeleteVolume(ctx, key, args[0], a.confirm))
	case "volume import":
		f, err := os.Open(args[1])
		if err != nil {
			return reply{}, err
		}
		defer f.Close()
		return mutation(c.ImportVolume(ctx, key, args[0], f))
	case "volume export", "file get":
		err := saveNew(a.path, func(w io.Writer) error {
			if a.action == "volume export" {
				return c.ExportVolume(ctx, args[0], w)
			}
			return c.DownloadFile(ctx, args[0], args[1], w)
		})
		return reply{Path: a.path}, err
	case "file list":
		return list(c.ListFiles(ctx, args[0]))
	case "file put":
		input := a.in
		if args[2] != "-" {
			f, err := os.Open(args[2])
			if err != nil {
				return reply{}, err
			}
			defer f.Close()
			input = f
		}
		return mutation(c.UploadFile(ctx, key, args[0], args[1], input))
	case "snapshot list":
		return list(c.ListSnapshots(ctx))
	case "snapshot create":
		return mutation(c.CreateSnapshot(ctx, key, args[0]))
	case "snapshot restore":
		return mutation(c.RestoreSnapshot(ctx, key, args[0], args[1]))
	case "snapshot delete":
		return mutation(c.DeleteSnapshot(ctx, key, args[0], a.confirm))
	case "operation list":
		return list(c.ListOperations(ctx))
	case "operation get":
		return value(c.GetOperation(ctx, args[0]))
	case "operation by-key":
		return value(c.GetOperationByKey(ctx, args[0]))
	case "credential list":
		return list(c.ListCredentials(ctx))
	case "credential create", "pair":
		return a.issue(ctx)
	case "shell":
		return reply{}, a.shell(ctx, args[0])
	case "credential revoke":
		return mutation(c.RevokeCredential(ctx, key, args[0]))
	default:
		return reply{}, fmt.Errorf("unsupported command %q", a.action)
	}
}
