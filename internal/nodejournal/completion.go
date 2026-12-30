// SPDX-License-Identifier: AGPL-3.0-only

// Package nodejournal defines the completion record shared by the execution
// node and the independent storage verifier. It has no scheduler dependencies.
package nodejournal

import (
	"encoding/json"
	"errors"
	"time"
)

// Fixed precision keeps whole seconds and sub-millisecond observations in
// the same UTC wire format. A missing field preserves the original receipt.
const ExecutionStartLayout = "2006-01-02T15:04:05.000Z"

type ExecutionStart string

func (s ExecutionStart) valid() bool {
	t, err := time.Parse(ExecutionStartLayout, string(s))
	return err == nil && !t.IsZero() && t.Format(ExecutionStartLayout) == string(s)
}

func (s *ExecutionStart) UnmarshalJSON(data []byte) error {
	// Explicit null and empty strings must not decode as an absent field.
	var value string
	if json.Unmarshal(data, &value) != nil || !ExecutionStart(value).valid() {
		return errors.New("invalid execution start")
	}
	*s = ExecutionStart(value)
	return nil
}

// Completion preserves the original field order for checksummed v1 journals.
type Completion struct {
	DestructionReceipt string         `json:"destructionReceipt,omitempty"`
	Outcome            string         `json:"outcome"`
	DurationMS         *int64         `json:"durationMs"`
	CleanupMS          int64          `json:"cleanupMs"`
	Receipt            string         `json:"cleanupReceipt"`
	ExecutionStartedAt ExecutionStart `json:"executionStartedAt,omitempty"`
}

// ValidTiming binds an observed start to a measured guest execution. Older
// records may omit the start. Zero milliseconds is a measured duration.
func (c Completion) ValidTiming(containerID string, stopAt time.Time) bool {
	if c.DurationMS != nil && (*c.DurationMS < 0 || *c.DurationMS > 86400000) {
		return false
	}
	return c.ExecutionStartedAt == "" ||
		(c.DurationMS != nil && containerID != "" && !stopAt.IsZero() && c.ExecutionStartedAt.valid())
}
