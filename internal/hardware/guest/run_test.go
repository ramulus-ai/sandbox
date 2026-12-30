// SPDX-License-Identifier: AGPL-3.0-only

package guest

import (
	"bytes"
	"encoding/binary"
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

func example() Launch {
	now := time.Now()
	return Launch{Command: []string{"build", "a b"}, CPUs: 1, MemoryMB: 64,
		AdmitUntil: now.Add(4 * time.Second), StopAt: now.Add(8 * time.Second), Secret: []byte("synthetic")}
}

func TestLaunchFrame(t *testing.T) {
	var buf bytes.Buffer
	p := example()
	if Write(&buf, p) != nil {
		t.Fatal("write failed")
	}
	data := bytes.Clone(buf.Bytes())
	got, err := read(&buf)
	if err != nil || got.Command[1] != "a b" || !bytes.Equal(got.Secret, p.Secret) || !got.StopAt.Equal(p.StopAt) {
		t.Fatal("bad launch frame")
	}
	for _, bad := range [][]byte{nil, data[:len(data)-1], binary.BigEndian.AppendUint32(nil, maxFrame+1), {0, 0, 0, 2, '{', '}'}} {
		if _, err := read(bytes.NewReader(bad)); err == nil {
			t.Fatal("invalid frame accepted")
		}
	}
	for name, alter := range map[string]func(*Launch){
		"expired":    func(p *Launch) { p.AdmitUntil = time.Now().Add(-time.Second) },
		"deadline":   func(p *Launch) { p.StopAt = p.AdmitUntil.Add(-time.Second) },
		"oversized":  func(p *Launch) { p.Secret = make([]byte, 4097) },
		"unlimited":  func(p *Launch) { p.MemoryMB = 0 },
		"huge args":  func(p *Launch) { p.Command = []string{strings.Repeat("a", 65537)} },
		"no command": func(p *Launch) { p.Command = nil },
	} {
		t.Run(name, func(t *testing.T) {
			p := example()
			alter(&p)
			if Write(io.Discard, p) == nil {
				t.Fatal("invalid launch encoded")
			}
		})
	}
}

// Run as a child with exactly the same descriptor setup as a workload.
func TestChildProcess(t *testing.T) {
	mode := os.Args[len(os.Args)-1]
	switch mode {
	case "pipe":
		pipe := os.NewFile(3, "lease")
		if pipe == nil {
			os.Exit(8)
		}
		if _, err := pipe.Write([]byte("denied")); err == nil {
			os.Exit(9)
		}
		data, err := io.ReadAll(pipe)
		again, err2 := io.ReadAll(pipe)
		stdin, err3 := io.ReadAll(os.Stdin)
		if err != nil || err2 != nil || err3 != nil || len(again)+len(stdin) != 0 ||
			string(data) != "synthetic" || strings.Contains(strings.Join(os.Environ(), ","), "synthetic") ||
			strings.Contains(strings.Join(os.Args, ","), "synthetic") {
			os.Exit(10)
		}
		os.Exit(17)
	case "sleep":
		time.Sleep(5 * time.Second)
	}
}

func TestOneReadDescriptorAndDeadline(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	p := example()
	p.Command = []string{binary, "-test.run=^TestChildProcess$", "--", "pipe"}
	var ack bytes.Buffer
	if code := execute(p, &ack); code != 17 || ack.String() != Started || !bytes.Equal(p.Secret, make([]byte, len(p.Secret))) {
		t.Fatal("unsafe delivery or wrong child status", code)
	}
	p.Command[len(p.Command)-1] = "sleep"
	p.StopAt = time.Now().Add(200 * time.Millisecond)
	p.AdmitUntil = p.StopAt
	if code := execute(p, io.Discard); code != 124 {
		t.Fatal("absolute deadline not enforced", code)
	}
	p.AdmitUntil = time.Now().Add(-time.Second)
	if code := execute(p, io.Discard); code != rejected {
		t.Fatal("expired delivery accepted")
	}
	if Run() != rejected {
		t.Fatal("gate outside guest")
	}
}
