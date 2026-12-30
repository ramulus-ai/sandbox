// SPDX-License-Identifier: AGPL-3.0-only

package node

import "context"

// Backend is a single runtime for the lifetime of a node. Check verifies
// capabilities, image and host. Inventory includes stopped and inert jobs.
// Create must not start the command. Its immutable ID is fsynced before Start.
// Remove also handles an unknown ID after an interrupted Create, verifying
// ownership and absence. For hardware isolation it must return the matching
// independent verifier's destruction receipt. Empty proof cannot release a VM.
type Backend interface {
	Check(context.Context, Config) error
	Inventory(ctx context.Context, nodeID string) ([]string, error)
	Create(context.Context, Job, Grant) (string, error)
	Start(context.Context, Job) error
	State(context.Context, Job) (ProcessState, error)
	Remove(context.Context, Job) (destructionReceipt string, err error)
}
