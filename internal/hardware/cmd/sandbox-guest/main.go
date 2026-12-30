// SPDX-License-Identifier: AGPL-3.0-only

// Command sandbox-guest is built into the operator-reviewed workload image.
package main

import (
	"os"

	"github.com/ramulus-ai/sandbox/internal/hardware/guest"
)

func main() { os.Exit(guest.Run()) }
