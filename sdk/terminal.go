// SPDX-License-Identifier: Apache-2.0

package sdk

import (
	"context"
	"errors"
	"net/url"
	"strconv"
	"unicode/utf8"
)

const MaxTerminalInput = 4096

type TerminalAck struct {
	Accepted bool `json:"accepted"`
}

// TerminalOutput contains decoded bytes since the requested cursor.
// Truncated means some earlier bytes have fallen out of the server buffer.
type TerminalOutput struct {
	Cursor    int64  `json:"cursor"`
	Data      []byte `json:"data"`
	Truncated bool   `json:"truncated"`
	Closed    bool   `json:"closed"`
}

// SendTerminal opens or reuses the job's shell and sends input verbatim.
// Use "" to open only, or include a newline to submit a line.
func (c *Client) SendTerminal(ctx context.Context, key, jobID, input string) (Result[TerminalAck], error) {
	if !utf8.ValidString(input) || len(input) > MaxTerminalInput {
		return Result[TerminalAck]{}, errors.New("terminal input must be valid UTF-8 up to 4096 bytes")
	}
	return post[TerminalAck](ctx, c, key, "jobs/"+url.PathEscape(jobID)+"/terminal", map[string]string{"input": input})
}

// ReadTerminal polls a running job without submitting input. Pass zero to
// read the retained log and the returned Cursor to resume.
func (c *Client) ReadTerminal(ctx context.Context, jobID string, cursor int64) (TerminalOutput, error) {
	if cursor < 0 {
		return TerminalOutput{}, errors.New("terminal cursor cannot be negative")
	}
	return get[TerminalOutput](ctx, c, "jobs/"+url.PathEscape(jobID)+"/terminal?cursor="+strconv.FormatInt(cursor, 10))
}
