// SPDX-License-Identifier: AGPL-3.0-only

package guest

import (
	"context"
	"io"
	"os"
	"os/exec"
	"time"
)

const rejected = 125

// Run is the entire entry point of the trusted static guest executable.
// Waiting for the operator's decision does not start any tenant process.
func Run() int {
	if len(os.Args) != 2 || os.Args[1] != "receive" || os.Getpid() != 1 {
		return rejected
	}
	timer := time.AfterFunc(30*time.Second, func() { os.Exit(rejected) })
	defer timer.Stop()
	p, err := read(os.Stdin)
	if err != nil {
		return rejected
	}
	defer clear(p.Secret)
	if !isolated(p) || !timer.Stop() {
		return rejected
	}
	return execute(p, os.Stdout)
}

func execute(p Launch, ack io.Writer) int {
	// The Linux pipe holds at least one page. The non-rewindable read end
	// is inherited as fd 3. No persistent file, command argument or variable
	// contains the lease material, and the child never sees the gate stream.
	r, w, err := os.Pipe()
	if err != nil {
		return rejected
	}
	defer r.Close()
	n, err := w.Write(p.Secret)
	closeErr := w.Close()
	clear(p.Secret)
	if err != nil || closeErr != nil || n != len(p.Secret) || !time.Now().Before(p.AdmitUntil) {
		return rejected
	}
	ctx, cancel := context.WithDeadline(context.Background(), p.StopAt)
	defer cancel()
	child := exec.CommandContext(ctx, p.Command[0], p.Command[1:]...)
	child.ExtraFiles = []*os.File{r}
	child.Env = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/tmp"}
	if child.Start() != nil {
		return rejected
	}
	r.Close()
	if n, err := io.WriteString(ack, Started); err != nil || n != len(Started) {
		cancel()
		child.Wait()
		return rejected
	}
	if child.Wait() == nil {
		return 0
	}
	if ctx.Err() != nil {
		return 124
	}
	if child.ProcessState != nil && child.ProcessState.ExitCode() >= 0 {
		return child.ProcessState.ExitCode()
	}
	return rejected
}
