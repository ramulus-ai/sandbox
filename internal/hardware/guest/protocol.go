// SPDX-License-Identifier: AGPL-3.0-only

// Package guest defines the one-shot, length-prefixed input to the trusted
// PID 1 inside a measured Kata guest. No user I/O shares this stream.
package guest

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"
)

const (
	maxFrame = 512 << 10
	Started  = "started\n"
)

var errInput = errors.New("guest launch rejected")

type Launch struct {
	Command            []string
	CPUs, MemoryMB     int
	AdmitUntil, StopAt time.Time
	Secret             []byte
}

func (p Launch) valid(now time.Time) bool {
	if p.CPUs < 1 || p.CPUs > 256 || p.MemoryMB < 32 || p.MemoryMB > 1048576 || len(p.Secret) > 4096 ||
		len(p.Command) == 0 || len(p.Command) > 256 || p.Command[0] == "" || !now.Before(p.AdmitUntil) ||
		p.AdmitUntil.After(p.StopAt) || p.StopAt.After(now.Add(24*time.Hour+time.Second)) {
		return false
	}
	n := 0
	for _, s := range p.Command {
		n += len(s)
		if n > 65536 || strings.ContainsRune(s, 0) {
			return false
		}
	}
	return true
}

func Write(w io.Writer, p Launch) error {
	if !p.valid(time.Now()) {
		return errInput
	}
	data, err := json.Marshal(p)
	defer clear(data)
	if err != nil || len(data) > maxFrame || binary.Write(w, binary.BigEndian, uint32(len(data))) != nil {
		return errInput
	}
	if n, err := w.Write(data); err != nil || n != len(data) {
		return errInput
	}
	return nil
}

func read(r io.Reader) (Launch, error) {
	var size uint32
	if binary.Read(r, binary.BigEndian, &size) != nil || size == 0 || size > maxFrame {
		return Launch{}, errInput
	}
	data := make([]byte, size)
	defer clear(data)
	var p Launch
	if _, err := io.ReadFull(r, data); err != nil || json.Unmarshal(data, &p) != nil || !p.valid(time.Now()) {
		clear(p.Secret)
		return Launch{}, errInput
	}
	return p, nil
}
