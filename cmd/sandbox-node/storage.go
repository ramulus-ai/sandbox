// SPDX-License-Identifier: AGPL-3.0-only

//go:build sandbox_storage

package main

import (
	"context"
	"errors"
	"io"

	"github.com/ramulus-ai/sandbox/internal/node"
	"github.com/ramulus-ai/sandbox/internal/nodestore"
)

type volumeStore struct{ *nodestore.Store }

func scope(j node.Job) nodestore.Scope {
	return nodestore.Scope{NodeID: j.NodeID, ProjectID: j.ProjectID, VolumeID: j.VolumeID, Generation: j.VolumeGeneration, RunID: j.RunID, AttemptID: j.AttemptID, JobID: j.JobID}
}

func (s volumeStore) Checkout(ctx context.Context, j node.Job, head string, output io.Writer) error {
	return s.Store.Checkout(ctx, scope(j), head, output)
}

func (s volumeStore) Snapshot(ctx context.Context, j node.Job, input io.Reader) (string, error) {
	return s.Store.Snapshot(ctx, scope(j), input)
}

func runStorage(ctx context.Context, c node.Config, flags storeFlags) error {
	store, err := nodestore.Open(flags.root)
	if err != nil || store == nil {
		return errors.New("dedicated node store unavailable")
	}
	return node.RunWithStorage(ctx, c, volumeStore{store}, flags.project, flags.location)
}
