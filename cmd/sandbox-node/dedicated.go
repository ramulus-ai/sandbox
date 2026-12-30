// SPDX-License-Identifier: AGPL-3.0-only

//go:build !sandbox_hardware

package main

import (
	"context"
	"errors"

	"github.com/ramulus-ai/sandbox/internal/node"
)

func runHardware(context.Context, node.Config, string) error {
	return errors.New("this node was built without hardware isolation support")
}
