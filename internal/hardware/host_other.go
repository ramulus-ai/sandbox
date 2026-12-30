// SPDX-License-Identifier: AGPL-3.0-only

//go:build !linux

package hardware

import (
	"context"
	"net"
)

func trustedFile(string, int64) ([]byte, error)                { return nil, errHost }
func dialLocal(context.Context, string) (net.Conn, error)      { return nil, errHost }
func (localHost) verify(context.Context, policy, string) error { return errHost }
func (localHost) bootID() (string, error)                      { return "", errHost }
