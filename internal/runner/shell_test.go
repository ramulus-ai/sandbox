// SPDX-License-Identifier: AGPL-3.0-only

package runner

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestShellWaitsForVerifiedCreation(t *testing.T) {
	f := newFixture(t)
	target := NewShellTarget()
	if err := f.d.RunShell(t.Context(), target, nil, nil); err == nil {
		t.Fatal("accepted an unbounded wait")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if err := f.d.RunShell(ctx, target, nil, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("wait for unpublished target: %v", err)
	}
	f.notCalled("context", "ls", "exec")

	f.s.Shell = target
	f.replace("inspect", `"Memory":134217728`, `"Memory":0`)
	if _, err := f.d.Run(t.Context(), f.s); err == nil {
		t.Fatal("invalid container started")
	}
	select {
	case <-target.created:
		t.Fatal("published an unverified container")
	default:
	}
	f.notCalled("start", "exec")
}

func TestShellBindsToJobAttempt(t *testing.T) {
	for _, change := range []string{"none", "endpoint", "container", "attempt", "gone", "exited", "canceled"} {
		t.Run(change, func(t *testing.T) {
			f := newFixture(t)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			target := NewShellTarget()
			host, id, attempt := "unix:///test.sock", testCID, f.read("attempt")
			switch change {
			case "endpoint":
				host = "unix:///other.sock"
			case "container":
				id = strings.Repeat("b", 64)
			case "attempt":
				attempt = strings.Repeat("f", 32)
			case "gone":
				f.put("removed", "")
			case "exited":
				f.replace("listing", "running", "exited")
			case "canceled":
				cancel()
			}
			target.publish(host, testID, id, attempt)
			var output bytes.Buffer
			err := f.d.RunShell(ctx, target, strings.NewReader("line\n"), &output)
			if change == "none" {
				if err != nil || !strings.Contains(output.String(), "line\n") {
					t.Fatalf("shell stream failed: %v", err)
				}
				args := f.args("exec")
				if args[len(args)-2] != testCID || args[len(args)-1] != "sh" {
					t.Fatal("did not use the verified container and a fixed shell")
				}
				return
			}
			if err == nil || errors.Is(err, context.DeadlineExceeded) {
				t.Fatal("a changed or canceled job should fail immediately")
			}
			f.notCalled("exec")
			if change == "canceled" {
				f.notCalled("context")
			}
		})
	}
}
