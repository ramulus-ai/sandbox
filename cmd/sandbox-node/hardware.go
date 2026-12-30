// SPDX-License-Identifier: AGPL-3.0-only

//go:build sandbox_hardware

package main

import (
	"context"
	"errors"

	"github.com/ramulus-ai/sandbox/internal/hardware"
	"github.com/ramulus-ai/sandbox/internal/node"
)

func runHardware(ctx context.Context, c node.Config, path string) error {
	backend, err := hardware.Open(path)
	if err != nil || backend == nil {
		return errors.New("hardware backend unavailable")
	}
	return node.RunWithHardware(ctx, c, backend)
}
