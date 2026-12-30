// SPDX-License-Identifier: AGPL-3.0-only
//go:build !linux

package server

import "errors"

var errPlatform = errors.New("production verification requires Linux")

func inspectDisk(string) (disk, error)   { return disk{}, errPlatform }
func availableMemoryMB() (uint64, error) { return 0, errPlatform }
