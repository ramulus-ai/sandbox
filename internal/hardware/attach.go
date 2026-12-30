// SPDX-License-Identifier: AGPL-3.0-only

package hardware

import (
	"context"
	"encoding/binary"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/ramulus-ai/sandbox/internal/hardware/guest"
)

// This is the sole delivery path. A failed write or missing confirmation is
// an unknown launch outcome, never a reason to send the frame a second time.
func (b *Backend) deliver(ctx context.Context, id string, p guest.Launch) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := request(ctx, "POST", api+"/containers/"+id+"/attach?stream=1&stdin=1&stdout=1", nil)
	if err != nil {
		return errEngine
	}
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "tcp")
	res, err := b.engine.RoundTrip(req)
	if err != nil {
		return errEngine
	}
	defer res.Body.Close()
	stream, ok := res.Body.(io.ReadWriteCloser)
	if !ok || res.StatusCode != http.StatusSwitchingProtocols || !strings.EqualFold(res.Header.Get("Upgrade"), "tcp") {
		return errEngine
	}
	// After a protocol upgrade the caller owns the connection and its timeout.
	stop := context.AfterFunc(ctx, func() { stream.Close() })
	defer stop()
	if ctx.Err() != nil || guest.Write(stream, p) != nil || !acknowledged(stream) || ctx.Err() != nil {
		return errEngine
	}
	return nil
}

// Docker multiplexes non-TTY output. Accept exactly the gate's fixed stdout
// acknowledgement, even when split across frames. Never propagate guest data.
func acknowledged(r io.Reader) bool {
	var header [8]byte
	var ack [len(guest.Started)]byte
	for pos := 0; pos < len(ack); {
		if _, err := io.ReadFull(r, header[:]); err != nil || binary.BigEndian.Uint32(header[:4]) != 1<<24 {
			return false
		}
		size := int(binary.BigEndian.Uint32(header[4:]))
		if size <= 0 || size > len(ack)-pos {
			return false
		}
		if _, err := io.ReadFull(r, ack[pos:pos+size]); err != nil {
			return false
		}
		pos += size
	}
	return string(ack[:]) == guest.Started
}
