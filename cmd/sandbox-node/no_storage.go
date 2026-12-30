// SPDX-License-Identifier: AGPL-3.0-only

//go:build !sandbox_storage

package main

import (
	"context"
	"errors"

	"github.com/ramulus-ai/sandbox/internal/node"
)

func runStorage(context.Context, node.Config, storeFlags) error {
	return errors.New("this node was built without dedicated storage support")
}
