// SPDX-License-Identifier: AGPL-3.0-only

//go:build !linux || (!amd64 && !arm64)

package guest

func isolated(Launch) bool { return false }
